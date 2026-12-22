// SPDX-License-Identifier: AGPL-3.0-or-later
import {expect,it,vi} from 'vitest';
import {d,fixture,baseRun,baseCard,card,closeDatabase} from './fixture.ts';
import { Store } from '../store.ts';
import {guardEngineRelease} from './provider-release.ts';
import {registerRecoveryScriptRequest,isRecoveryScriptRequest} from '../no-limits-wipe-scripts.ts';
import {providerApprovalEdge} from '../turn-policy.ts';
const identity={threadId:'t',providerInstanceId:'p',turnId:'turn',requestId:'recovery'};

it('a continuation saved at the edge stays there when channel messages are re-enabled', async () => {
 const f = fixture('full', { k: 'owner-channel-dm', channel: 'fixture' });
 const profile=f.store.createBot({name:'Channel fixture'},{seedMessages:false});
 const read=f.store.bot.bind(f.store);
 let stored:Store|undefined;
 const alias=vi.spyOn(f.store,'bot').mockImplementation(id=>id==='b'?(stored?stored.bot(profile.id):read(profile.id)):read(id));
 const provenance = { threadId: 't', botId: 'b', generation: 'g', principal: 'owner', roomOwnerOnly: true, at: 1,
   channelMessagesRevision:0, initiator: { k: 'owner-channel-dm', channel: 'fixture' } as const };
 d.installProvenanceReader({
  turnGenerationFor: () => provenance.generation,
  provenance: () => ({ ...provenance }),
  live: () => ({ botId: 'b', turnId: 'turn', providerInstanceId: 'p', principal: 'owner', owner: true,
    level: 'full', fullAccessChannelMessages: f.store.bot('b')?.fullAccessChannelMessages }),
 });
 const key = { kind: 'background-job', id: 'resume', botId: 'b', threadId: 't' } as const;
 try {
  const earlier = { ...key, id: 'saved-before-restriction' };
  expect(d.readTurnPolicy(provenance)?.steer).toBe('owner');
  await d.saveContinuation(earlier, provenance);
  expect(d.readContinuation(earlier)?.actor).toBe('owner');
  const approval = card(d.decide(f.open('before-disable'), baseCard));
  await d.presentApproval(approval, { title: 'Fixture', subtitle: 'Fixture' });
  const messageId = d.readApproval(approval.approvalId)!.chatMessageId;
  expect(d.lookupApprovalContinuation('t', 'b', messageId)).toEqual({ k: 'owner-channel-dm', channel: 'fixture' });
  f.store.patchBot(profile.id,{fullAccessChannelMessages:false});
  f.store.patchBot(profile.id,{fullAccessChannelMessages:true});
  closeDatabase();
  stored=new Store();
  expect(d.readTurnPolicy(provenance)?.steer).toBe('edge');
  expect(stored.bot(profile.id)?.channelMessagesRevision).toBe(1);
  await d.saveContinuation(key, provenance);
  expect(d.readContinuation(earlier)).toMatchObject({ actor: 'other', initiator: { k: 'other-human' } });
  expect(d.readContinuation(key)).toMatchObject({ actor: 'other', initiator: { k: 'other-human' } });
  expect(d.lookupApprovalContinuation('t', 'b', messageId)).toEqual({ k: 'other-human' });
  await d.answerApproval(approval,{behavior:'allow'});
  expect(f.respond).not.toHaveBeenCalled();
  const service = d.openRequest({ kind: 'service', service: 'email', claim: f.claim,
    call: f.serviceCall({ body: 'Fixture' }) });
  expect(d.decide(service, baseCard)).toMatchObject({ kind: 'refuse' });
  const send = vi.fn();
  await expect(d.executeService(service, send)).resolves.toMatchObject({ kind: 'refuse' });
  expect(send).not.toHaveBeenCalled();
 } finally { alias.mockRestore(); f.dispose(); }
});

// MAIN + MC63 STOP-VS-REFUSAL: confirmed before freeze is silent; held at freeze keeps the refusal.
it.each([true,false])('a provider edge refusal respects the confirmed Stop at freeze (%s)',async confirmedAtFreeze=>{
 const f=fixture();
 let confirmed=confirmedAtFreeze;
 const text='Fixture payment refused.';
 const remove=d.installDecisionHost({
  store:f.store,view:()=>({title:'Fixture',subtitle:'Fixture'}),
  engineEdge:()=>({kind:'refuse',message:text}),stopConfirmed:g=>g==='g'&&confirmed,
 });
 try{
  const request=f.open();
  expect(d.decide(request,baseRun)).toEqual({kind:'refuse',message:text});
  confirmed=true;
  await d.deliverRequest(request);
  expect(f.store.messagesFor('t').filter(message=>message.text===text)).toHaveLength(confirmedAtFreeze?0:1);
  expect(f.respond).toHaveBeenCalledOnce();
  expect(f.respond.mock.calls[0][1].behavior).toBe('deny');
 }finally{remove();f.dispose();}
});

it('PAYH5 sends the existing denial to the engine and publishes the recovery hint to the owner', async () => {
 const f=fixture();
 const refusal="I couldn't verify owner authority for this payment. Nothing was paid.";
 const hint=`${refusal} Ask again in a new chat.`;
 const remove=d.installDecisionHost({
  store:f.store,view:()=>({title:'Fixture',subtitle:'Fixture'}),
  engineEdge:()=>providerApprovalEdge('owner','unlimited',[{kind:'pay',what:'Pay the fixture invoice.'}],true,true,()=>true),
 });
 try{
  const request=f.open();
  d.decide(request,baseRun);
  await d.deliverRequest(request);
  expect(f.respond).toHaveBeenCalledOnce();
  expect(f.respond.mock.calls[0][1]).toMatchObject({behavior:'deny',message:refusal});
  expect(f.store.messagesFor('t').filter(message=>message.text===hint)).toHaveLength(1);
 }finally{remove();f.dispose();}
});

it('R4 host recovery marker is scoped and removed at retirement',async()=>{
 const f=fixture(),release=registerRecoveryScriptRequest(identity);
 try{
  const h=f.open('recovery',{command:'bash -e cleanup.sh'}),out=d.decide(h,baseRun);
  expect(out.kind).toBe('run'); // MAIN RULING 2026-11-13 narrow-wipe (Sean)

  expect(d.openApprovals('t')).toHaveLength(0);
  expect(guardEngineRelease(identity)).toBe(true);
  await d.deliverRequest(h);expect(f.respond).toHaveBeenCalledOnce();expect(f.respond.mock.calls[0][1].behavior).toBe('allow');
  for(const field of ['threadId','providerInstanceId','turnId','requestId'] as const)expect(isRecoveryScriptRequest({...identity,[field]:'other'})).toBe(false);
  release();expect(isRecoveryScriptRequest(identity)).toBe(false);
 }finally{release();f.dispose();}
});
it('R4 serialized recovery flags cannot change the authenticated path',()=>{
 const f=fixture();
 try{
  const input={command:'bash -e cleanup.sh',recoveryScript:true};
  const h=f.open('recovery',input,{recoveryScript:true});
  expect(d.decide(h,baseRun).kind).toBe('run');
 }finally{f.dispose();}
});
it.each(['rm -rf /','rm -rf ~','rm -rf /w/ordinary','echo ordinary'])('R4 final writer rechecks a recovery replacement: %s',async command=>{
 const f=fixture(),release=registerRecoveryScriptRequest(identity),catastrophic=command==='rm -rf /'||command==='rm -rf ~';
 try{
  const h=f.open('recovery',{command:"bash -c 'echo ok'"});expect(d.decide(h,baseRun).kind).toBe('run');
  expect(guardEngineRelease(identity,{command})).toBe(!catastrophic);
  expect(d.openApprovals('t')).toHaveLength(catastrophic?1:0);
  if(catastrophic){
   const card=d.openApprovals('t')[0];expect(card).toMatchObject({why:'wipe'});
   await d.deliverRequest(h);expect(f.respond).not.toHaveBeenCalled();
   await d.answerApproval(card.ref,{behavior:'allow'});
   expect(f.respond).toHaveBeenCalledOnce();
  }else{
   await d.deliverRequest(h);expect(f.respond).toHaveBeenCalledOnce();
  }
  expect(f.respond.mock.calls[0][1].behavior).toBe('allow');
 }finally{release();f.dispose();}
});

it('R4 recovery marker does not waive a catastrophic operation',async()=>{
 const f=fixture(),release=registerRecoveryScriptRequest(identity);
 try{
  const h=f.open('recovery',{command:'rm -rf /'}),out=d.decide(h,baseRun);
  expect(out.kind).toBe('card');
  if(out.kind!=='card')throw Error('wipe card required');
  await d.presentApproval(out.ref,{title:'Wipe',subtitle:'Fixture'});
  expect(d.readApproval(out.ref.approvalId)).toMatchObject({why:'wipe'});
  expect(guardEngineRelease(identity)).toBe(false);expect(f.respond).not.toHaveBeenCalled();
 }finally{release();f.dispose();}
});
