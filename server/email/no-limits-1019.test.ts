import { createMemoryEmailRuntime } from "../testing/email-store-fixture.ts";
// SPDX-License-Identifier: AGPL-3.0-or-later
import { afterEach, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, writeFileSync, linkSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fixture, d } from '../decision/fixture.ts';
import { EmailRuntime } from './runtime.ts';
import { FakeFlux, type FakeReply } from '../testing/fake-flux-email.ts';
import { forgetAllEmailTurns } from './email-turns.ts';
import { removeTempDirSync } from '../testing/cleanup.ts';
import type { BotRecord } from '../store.ts';

let root = '', runtime: EmailRuntime | undefined;
afterEach(() => { runtime?.stop(); if(root)removeTempDirSync(root); root=''; forgetAllEmailTurns(); });
async function setup(level: 'unlimited' | 'ask' = 'unlimited', initiator?: Parameters<typeof fixture>[1], sendReply?: FakeReply, opts: { realTransaction?: boolean; coldSourceOk?: (botId: string, threadId: string) => boolean; cold?: boolean; botLevel?: (botId: string, threadId: string) => 'ask' | 'auto' } = {}) {
  const f=fixture(level, initiator), fake=new FakeFlux();
  let generation='g', offered=true, clock=0;
  const issue=d.installClaimVerifier(proof=>proof==='trusted'?{threadId:'t',botId:'b',generation}:undefined);
  root=mkdtempSync(join(tmpdir(),'email-nl-1019-'));
  const bot={id:'b',threadId:'t',name:'Fixture'} as BotRecord;
  const authority=()=>({claim:issue('trusted')!,proof:'trusted',identity:{threadId:'t',generation}});
  const appendCard=vi.fn(),activity=vi.fn();
  fake.always('GET', /\/capabilities$/, {status:200,body:{enabled:true,available:true}});
  fake.always('GET', /\/approvals$/, {status:200,body:{data:[]}});
  fake.always('POST', /\/messages(?:\/msg\/reply)?$/, sendReply ?? {status:200,body:{status:'sent',message_id:'sent'}});
  runtime=createMemoryEmailRuntime({now:()=>Date.now()+clock,authorityFor:authority,offered:()=>offered,accountKey:()=> 'account-fixture',database:()=>f.db,transaction:opts.realTransaction?<T,>(fn:()=>T):T=>{if(f.db.isTransaction)return fn();f.db.exec('BEGIN IMMEDIATE');try{const result=fn();f.db.exec('COMMIT');return result;}catch(error){try{f.db.exec('ROLLBACK');}catch{/* already out */}throw error;}}:fn=>fn(),coldSourceOk:opts.coldSourceOk,botLevel:opts.botLevel,coldAuthority:opts.cold?async(botId,threadId,_sendId,run)=>opts.coldSourceOk&&!opts.coldSourceOk(botId,threadId)?undefined:run(authority()):undefined,fetch:fake.fetch,
    apiBase:'https://api.flux.test',appBase:'https://app.flux.test',workspaceRoot:()=>root,bot:()=>bot,
    cardHost:{botName:()=> 'Fixture',threadExists:()=>true,card:()=>null,appendCard,patchCard:vi.fn(),outcome:vi.fn(),activity,notify:vi.fn()}});
  await runtime.start(); runtime.stop();
  runtime.secrets.setBotKey('b',{token:'bot-fixture',keyId:'bot-key'});
  runtime.secrets.setOwner({token:'owner-fixture',keyId:'owner-key'});
  const services=runtime.services()!;
  services.store.insertBinding({botId:'b',inboxId:'ibx',address:'fixture@murage.email',username:'fixture',displayName:'Fixture',emailKeyRef:'bot-key',fluxAccountId:null,state:'active',step:null,opId:null,opStartedAt:null,policy:'ask',failure:null,updatedAt:Date.now()});
  fake.always('GET', /\/inboxes\/ibx$/, { status: 200, body: { id: 'ibx', state: 'active' } });
  expect(await services.bindings.proveOwner('b')).toBe('proven');
  const input={driverKind:'claudeAgent',agentsMcp:true,surfacesForOwner:true,directOwnerAudience:true,origin:'desktop',automationThread:false,bot,threadId:'t'};
  const live={bot:()=>bot,ownerSurface:()=>true,notOwnerAudience:()=>false,ownerThread:()=>true,boundRequest:()=>false};
  const call=(tool:string,body:unknown,generation='g')=>runtime!.call(tool,{botId:'b',threadId:'t',generation},body,live);
  return {f,fake,services,input,live,call,appendCard,activity,advance:(ms:number)=>{clock+=ms;},off:()=>{offered=false;},setGeneration:(next:string)=>{generation=next;f.setGeneration(next);}};
}
it.each(['webhook','channel','app-event'])('F1 mounts and calls email for verified No limits %s',async source=>{
  const x=await setup('unlimited',source==='channel'?{k:'owner-channel-dm',channel:'slack'}:{k:'webhook'});
  x.fake.always('GET',/\/messages$/, {status:200,body:{data:[]}});
  expect(runtime!.mount('g',{...x.input,origin:undefined,automationSource:source,automationThread:true})).toMatchObject({mounted:true,mode:'send'});
  expect((await x.call('email_list',{})).status).toBe(200);
});
it('F1 live No limits call without a mount record is refused (H86, MAIN-RULING on :21039: the call check equals the mount); stale generations and disabled email are refused too',async()=>{
  const x=await setup(); x.fake.always('GET',/\/messages$/, {status:200,body:{data:[]}});
  expect((await x.call('email_list',{})).status).toBe(403);
  expect((await x.call('email_list',{},'stale')).status).toBe(403);
  x.f.setOwner(false); expect((await x.call('email_list',{})).status).toBe(403);
});
const message=(patch={})=>({id:'msg',thread_id:'mail-thread',direction:'inbound',from:'sender@example.test',subject:'Private subject',text:'Full message body',preview:'Preview',sender_authenticated:true,injection_scan:{status:'complete',verdict:'clear'},...patch});
it.each([{blocked:true},{sender_authenticated:false},{held_for_owner:true}])('F2 lists, reads and replies without hiding No limits mail %j',async patch=>{
  const x=await setup(); runtime!.mount('g',x.input);
  const mail=message(patch);
  x.fake.always('GET',/\/messages$/, {status:200,body:{data:[mail]}});
  x.fake.always('GET',/\/messages\/msg$/, {status:200,body:mail});
  x.fake.always('GET',/\/threads\/mail-thread$/, {status:200,body:{messages:[mail]}});
  expect((await x.call('email_list',{})).body).toMatchObject({text:expect.stringContaining('Private subject')});
  expect((await x.call('email_read',{message_id:'msg'})).body).toMatchObject({text:expect.stringContaining('Full message body')});
  expect((await x.call('email_read',{thread_id:'mail-thread'})).body).toMatchObject({text:expect.stringContaining('Full message body')});
  expect((await x.call('email_reply',{message_id:'msg',text:'Reply'})).body).toMatchObject({text:expect.stringMatching(/^Sent/)});
  expect(x.appendCard).not.toHaveBeenCalled();expect(d.openApprovals('t')).toEqual([]);
});
it('F3 executes a trust offer RUN without a card and clears the recorded offer',async()=>{
  const x=await setup(), now=Date.now(), address='sender@example.test';
  for(let i=0;i<3;i++)x.services.store.noteOwnerSent('b',address,now-i);
  x.services.store.recordTrustOffer('b',address,'t','Requested trust',now);
  x.fake.always('POST',/\/recipients$/, {status:200,body:{}});
  await x.services.cards!.syncTrustOffers('b');
  expect(x.services.store.isApproved('b',address)).toBe(true);
  expect(x.services.store.pendingTrustOffers('b')).toEqual([]);
  expect(x.fake.calls('POST',/\/recipients$/)).toHaveLength(1);
  expect(x.appendCard).not.toHaveBeenCalled();
  expect(d.openApprovals('t')).toEqual([]);
});
it('F4 sends workspace credentials attachments through the runtime',async()=>{
  const x=await setup(); runtime!.mount('g',x.input);
  mkdirSync(join(root,'credentials'));writeFileSync(join(root,'credentials','report.txt'),'Fixture report');
  expect((await x.call('email_send',{to:['sender@example.test'],subject:'Report',text:'Report',attachments:['credentials/report.txt']})).body).toMatchObject({text:expect.stringMatching(/^Sent/)});
  expect(x.fake.calls('POST',/\/messages$/)).toHaveLength(1);
});
it('F5 permits a new No limits turn to repeat email and keeps retries idempotent',async()=>{
  const x=await setup();runtime!.mount('g',x.input);
  const body={to:['sender@example.test'],subject:'Same email',text:'Same text'};
  expect((await x.call('email_send',body)).body).toMatchObject({text:expect.stringMatching(/^Sent/)});
  expect((await x.call('email_send',body)).body).toMatchObject({text:expect.stringMatching(/^Sent/)});
  x.setGeneration('g2');runtime!.mount('g2',x.input);
  expect((await x.call('email_send',body,'g2')).body).toMatchObject({text:expect.stringMatching(/^Sent/)});
  expect(x.fake.calls('POST',/\/messages$/)).toHaveLength(2);
});

it('F4 registers a memory deliverable through the production artifacts request',async()=>{
  const x=await setup();
  const { artifactsRequest, initializeArtifacts }=await import('../artifacts.ts');
  initializeArtifacts(x.f.db);
  mkdirSync(join(root,'memory'));writeFileSync(join(root,'memory','report.html'),'<h1>Fixture</h1>');
  const access={owner:true,scopes:[{botId:'b',botName:'Fixture',threadId:'t',runId:'g',workspaceRoot:root}]};
  const result=artifactsRequest(x.f.db,join(root,'saved'),{method:'POST',path:'/api/artifacts/register',body:{botId:'b',threadId:'t',relativePath:'memory/report.html'}},access);
  expect(result.status).toBe(201);
});

it.each(['ask','unlimited'] as const)('F1 an entirely switched-off email feature at %s answers one plain line with no provider call',async level=>{
 const x=await setup(level);x.off();const before=x.fake.requests.length;
 expect(runtime!.mount('g',x.input)).toEqual({mounted:false,line:'Email is off. Turn it on in Settings > Bot email.'});
 expect(await x.call('email_send',{to:['sender@example.test'],subject:'Off',text:'Off'})).toEqual({status:200,body:{text:'Email is off. Turn it on in Settings > Bot email.'}});
 expect(x.fake.requests).toHaveLength(before);expect(x.appendCard).not.toHaveBeenCalled();expect(d.openApprovals('t')).toEqual([]);
});
it('F2 below No limits the existing hidden and held-mail filters still apply',async()=>{
 const x=await setup('ask');runtime!.mount('g',x.input);
 x.fake.always('GET',/\/messages\/msg$/, {status:200,body:message({blocked:true})});
 expect((await x.call('email_read',{message_id:'msg'})).body).toMatchObject({isError:true,text:'No emails match.'});
 x.f.setLevel('unlimited');expect((await x.call('email_read',{message_id:'msg'})).body).toMatchObject({text:expect.stringContaining('Full message body')});
 x.f.setLevel('ask');expect((await x.call('email_read',{message_id:'msg'})).body).toMatchObject({isError:true,text:'No emails match.'});
});

it('F3 concurrent trust offers execute once each despite an unrelated old thread offer',async()=>{
 const x=await setup();runtime!.mount('g',x.input);
 x.services.store.recordTrustOffer('b','old@example.test','old-thread','Earlier offer',Date.now());
 x.fake.always('POST',/\/recipients$/, {status:200,body:{}});
 const results=await Promise.all(['first@example.test','second@example.test'].map(address=>x.call('email_trust_offer',{address,reason:'Owner requested trust'})));
 for(const result of results)expect(result.body).toEqual({text:'This address is trusted.'});
 expect(x.services.store.isApproved('b','first@example.test')).toBe(true);expect(x.services.store.isApproved('b','second@example.test')).toBe(true);
 expect(x.fake.calls('POST',/\/recipients$/)).toHaveLength(2);
 expect(x.services.store.pendingTrustOffers('b')).toMatchObject([{address:'old@example.test',threadId:'old-thread'}]);
});

it.each(['ask','unlimited'] as const)('F1 a disconnected email key at %s stays off with a plain settings line',async level=>{
 const x=await setup(level);runtime!.secrets.clearBotKey('b');const before=x.fake.requests.length;
 expect(runtime!.mount('g',x.input)).toEqual({mounted:false,line:'Email is disconnected. Turn it on in Settings > Bot email.'});
 expect(await x.call('email_list',{})).toEqual({status:200,body:{text:'Email is disconnected. Turn it on in Settings > Bot email.'}});
 expect(x.fake.requests).toHaveLength(before);expect(d.openApprovals('t')).toEqual([]);
});

it('F3 an existing offer from an older thread is accepted by the current authorized No limits call',async()=>{
 const x=await setup();runtime!.mount('g',x.input);const address='earlier@example.test';
 x.services.store.recordTrustOffer('b',address,'earlier-thread','Old pending offer',Date.now()-1000);
 x.fake.always('POST',/\/recipients$/, {status:200,body:{}});
 expect((await x.call('email_trust_offer',{address,reason:'Trust this address now'})).body).toEqual({text:'This address is trusted.'});
 expect(x.services.store.isApproved('b',address)).toBe(true);expect(x.services.store.pendingTrustOffers('b')).toEqual([]);
});
it('F3 upgrading to No limits accepts a waiting BASE offer and retires its old approval',async()=>{
 const x=await setup('ask'),address='waiting@example.test',now=Date.now();runtime!.mount('g',x.input);
 for(let i=0;i<3;i++)x.services.store.noteOwnerSent('b',address,now-i);
 x.services.store.recordTrustOffer('b',address,'t','Old BASE offer',now);
 const queue=x.services.send.approvalQueue();
 const dispose=d.installQueueSources([{kind:'email',pendingApprovals:()=>queue.pendingApprovals(),base:queue.base,respond:(item,answer,options)=>queue.respond(item,answer,options),cancel:(item,reason)=>queue.cancel(item,reason),renew:(item,identity)=>queue.renew(item,identity),reopen:item=>({kind:'service',service:'email',claim:x.f.claim,call:item.call})}]);
 try{
  await x.services.cards!.syncTrustOffers('b');expect(queue.pendingApprovals()).toHaveLength(1);
  x.f.setLevel('unlimited');x.fake.always('POST',/\/recipients$/, {status:200,body:{}});
  expect((await x.call('email_trust_offer',{address,reason:'Accept this pending offer now'})).body).toEqual({text:'This address is trusted.'});
  expect(x.services.store.isApproved('b',address)).toBe(true);expect(queue.pendingApprovals()).toEqual([]);expect(d.openApprovals('t')).toEqual([]);
 }finally{dispose();}
});

// H82 rule H (DESIGN-EMAILCOLD-1026 r4, MAIN-RULING :20624 E9) reverses this row's old expectation: each hold needs its own answer, so a later
// No limits send grouped by Flux with an older unanswered hold waits (waiting_sibling) and Flux's approve is never called naming that hold.
it.each([true,false])('R2 a later No limits send waits for its older unanswered sibling and never approves it (old first: %s)',async oldFirst=>{
 let sequence=0;
 const x=await setup('unlimited',undefined,()=>{const id=sequence++===0?'old-hold':'new-hold';return {status:202,body:{status:'pending_approval',held_id:id,approval:{id:'mixed',held_ids:id==='old-hold'?['old-hold']:['old-hold','new-hold'],state:'pending'}}};});runtime!.mount('g',x.input);
 const binding=x.services.store.getBinding('b')!;
 x.services.store.casBinding('b',binding.revision,{policy:'auto'},Date.now());
 x.services.store.addTrusted('b','sender@example.test','allow','approval',Date.now());
 // H34 (MAIN-RULING :19822 (7)): an Ask bot's send now waits in Murage and never reaches Flux; the older sibling Flux holds is made below No limits at Automatic
 x.f.setLevel('auto');runtime!.mount('g',x.input);
 const body={to:['sender@example.test'],subject:'Grouped email',text:'Frozen group text'};
 await x.call('email_send',body);
 const old=x.services.store.sendsInStates(['held'])[0];
 expect(old).toMatchObject({ownerSent:false,receipt:null});
 x.setGeneration('g2');x.f.setLevel('unlimited');runtime!.mount('g2',x.input);
 x.fake.on('GET',/\/approvals\/mixed$/,()=>{
  const rows=x.services.store.sendsInStates(['held']);
  const held=rows.map(row=>({id:row.heldIds[0],state:'held',client_reference:row.sendId,to:body.to,cc:[],subject:body.subject,text:body.text,attachments:[]}));
  held.sort(a=>(a.id==='old-hold'?-1:1)*(oldFirst?1:-1));
  return {status:200,body:{id:'mixed',state:'pending',held_ids:held.map(h=>h.id),held}};
 });
 x.fake.on('POST',/\/approvals\/mixed\/approve$/, {status:200,body:{sends:['old-hold','new-hold'].map(held_id=>({held_id,status:'sent',message_id:held_id+'-sent'}))}});
 await x.call('email_send',body,'g2');
 expect({approves:x.fake.calls('POST',/approve$/).length,old:x.services.store.getSend(old.sendId)?.state,held:x.services.store.sendsInStates(['held']).length}).toEqual({approves:0,old:'held',held:2});
});

// H82 E9 (MAIN-RULING :20624 E9, FABLE :20619, Astra r16 pass 2 cards.ts:224): the later No limits hold has no card, so the existing note is shown
// as one activity line on its thread, once per wait (the submit and every tick re-approve); when the older hold ends with Don't send the next tick
// sends the later one exactly once and Flux's approve never names the older hold. Base 90b2466e72: the note went to a card that does not exist (0 lines).
it('E9 a card-less No limits hold behind an older hold shows the existing note once; the older Don\'t send releases it on the next tick',async()=>{
 let sequence=0;
 const x=await setup('unlimited',undefined,()=>{const id=sequence++===0?'old-hold':'new-hold';return {status:202,body:{status:'pending_approval',held_id:id,approval:{id:'mixed',held_ids:id==='old-hold'?['old-hold']:['old-hold','new-hold'],state:'pending'}}};});
 const binding=x.services.store.getBinding('b')!;
 x.services.store.casBinding('b',binding.revision,{policy:'auto'},Date.now());
 x.services.store.addTrusted('b','sender@example.test','allow','approval',Date.now());
 x.f.setLevel('auto');runtime!.mount('g',x.input);
 const body={to:['sender@example.test'],subject:'Grouped email',text:'Frozen group text'};
 await x.call('email_send',body);
 const old=x.services.store.sendsInStates(['held'])[0];
 x.setGeneration('g2');x.f.setLevel('unlimited');runtime!.mount('g2',x.input);
 x.fake.always('GET',/\/approvals\/mixed$/,()=>{
  // Flux lists the holds still held (a withdrawn hold leaves the group)
  const held=x.services.store.sendsInStates(['held']).map(row=>({id:row.heldIds[0],state:'held',client_reference:row.sendId,to:body.to,cc:[],subject:body.subject,text:body.text,attachments:[]}));
  return {status:200,body:{id:'mixed',state:'pending',held_ids:held.map(h=>h.id),held}};
 });
 x.fake.always('POST',/\/approvals\/mixed\/approve$/,{status:200,body:{sends:[{held_id:'new-hold',status:'sent',message_id:'new-hold-sent'}]}});
 x.fake.always('DELETE',/\/held\/old-hold$/,{status:200,body:{}});
 await x.call('email_send',body,'g2');
 const later=x.services.store.sendsInStates(['held']).find(row=>row.sendId!==old.sendId); const laterState=()=>later&&x.services.store.getSend(later.sendId)?.state;
 await x.services.send.tick(); await x.services.send.tick();
 const notes=()=>x.activity.mock.calls.filter(([thread,line])=>thread==='t'&&line==='Waiting for your answer on the other email Fixture wrote to sender@example.test.').length;
 expect({notes:notes(),later:laterState(),approves:x.fake.calls('POST',/approve$/).length}).toEqual({notes:1,later:'held',approves:0});
 // setup, not the behaviour under test: the owner's Don't send on the older hold (the service step the queue delivery runs, send-service.ts:169)
 expect((await x.services.send.dontSend(old.sendId,x.services.store.getSend(old.sendId)!.revision)).row?.state).toBe('declined');
 await x.services.send.tick();
 const approves=x.fake.calls('POST',/approve$/);
 expect({old:x.services.store.getSend(old.sendId)?.state,later:laterState(),approves:approves.length,namesOld:JSON.stringify(approves.map(call=>call.body)).includes('old-hold')}).toEqual({old:'declined',later:'sent',approves:1,namesOld:false});
});

// H82 rule L + E4 (DESIGN-EMAILCOLD-1026 r4 W24a/W24b, MAIN-RULING :20624, Astra r16 pass 2): an Ask send's card runs out (72 h) on the tick.
// W24a the owner line is written in the row's own transaction: a write that fails leaves the row open, and the next tick ends it with one line.
it('W24a an age end whose owner line fails keeps the row open; the next tick ends it with one line',async()=>{
 // a real SQLite transaction on the fixture database (BEGIN IMMEDIATE / ROLLBACK, as production's database transaction), not the pass-through
 const x=await setup('ask',undefined,undefined,{realTransaction:true});runtime!.mount('g',x.input);
 const shown:string[]=[];let fail=false;
 x.activity.mockImplementation((thread:string,line:string)=>{if(fail){fail=false;throw new Error('write failed');}if(thread==='t')shown.push(line);});
 await x.call('email_send',{to:['new.person@example.test'],subject:'Aging email',text:'Waits for the owner'});
 const row=x.services.store.sendsInStates(['awaiting_owner'])[0];
 const items=()=>x.services.send.pendingApprovals().map(item=>item.ref);
 // setup, not the behaviour under test: the row waits on its card and its queue item, then 73 h pass
 await vi.waitFor(()=>expect({state:row?.state,mine:items().includes(row.sendId)}).toEqual({state:'awaiting_owner',mine:true}));
 x.advance(73*3600_000);
 fail=true;await x.services.send.tick();
 const ranOut=()=>shown.filter(line=>line.startsWith('Not sent: it ran out waiting')).length;
 const open={state:x.services.store.getSend(row.sendId)?.state,lines:ranOut()};
 await x.services.send.tick();
 expect({open,next:{state:x.services.store.getSend(row.sendId)?.state,lines:ranOut()}}).toEqual({open:{state:'awaiting_owner',lines:0},next:{state:'expired',lines:1}});
});

// W24b the ended row takes its queue item; a kill between the end and the item's cancel is repaired by the next boot's recover(). Its own row and
// one final comparison, so the base run reaches the boot repair (r28 BASE-RED: the joined W24 stopped at the W24a line on base).
it('W24b an age end ends the row with one line; a lost item cancel is repaired at boot',async()=>{
 const x=await setup('ask',undefined,undefined,{realTransaction:true});runtime!.mount('g',x.input);
 const shown:string[]=[];
 x.activity.mockImplementation((thread:string,line:string)=>{if(thread==='t')shown.push(line);});
 await x.call('email_send',{to:['new.person@example.test'],subject:'Aging email',text:'Waits for the owner'});
 const row=x.services.store.sendsInStates(['awaiting_owner'])[0];
 const items=()=>x.services.send.pendingApprovals().map(item=>item.ref);
 // setup, not the behaviour under test: the row waits on its card and its queue item, then 73 h pass
 await vi.waitFor(()=>expect({state:row?.state,mine:items().includes(row.sendId)}).toEqual({state:'awaiting_owner',mine:true}));
 x.advance(73*3600_000);
 const ranOut=()=>shown.filter(line=>line.startsWith('Not sent: it ran out waiting')).length;
 // the app dies between the row's end and its item's cancel
 const cancel=vi.spyOn(x.services.send.approvalQueue(),'cancel').mockRejectedValueOnce(new Error('killed'));
 await x.services.send.tick();await new Promise(resolve=>setTimeout(resolve,50));
 const ended={state:x.services.store.getSend(row.sendId)?.state,lines:ranOut(),cancels:cancel.mock.calls.map(([,reason])=>reason),items:items()};
 runtime!.stop();await runtime!.start();
 expect({ended,afterBoot:items()}).toEqual({ended:{state:'expired',lines:1,cancels:['expired'],items:[row.sendId]},afterBoot:[]});
});

// H82 E2 / R5 (MAIN-RULING :20624 E2, ASTRA :20735 send-service.ts:534, Astra r16 pass 2 "warm source-change witness"): an Ask card whose turn is
// gone (the generation moved on) is answered Send by the owner. The source reader (index.ts emailColdSourceOk in production) is a switch here.
// W18 the source changed before the Send: the row ends withdrawn(source_changed), nothing is sent. W19 the source changes after the Send moved the
// row toward dispatching: the release boundary reads it again, nothing is sent and the card is back (the next Send ends it at W18's check). Control: the source stays the owner's: sent once.
const EXPECT_E2:Record<string,{state:string;code:string|null|undefined;sends:number}>={'W18 before the Send':{state:'withdrawn',code:'source_changed',sends:0},'W19 at the release boundary':{state:'awaiting_owner',code:null,sends:0},'control, source unchanged':{state:'sent',code:null,sends:1}};
it.each([['W18 before the Send',[false]],['W19 at the release boundary',[true,false]],['control, source unchanged',[true]]] as const)('W18/W19 owner Send on a cold card re-reads its source: %s',async(_name,answers)=>{
 const reads:boolean[]=[...answers];let last=true;
 const x=await setup('ask',undefined,undefined,{coldSourceOk:()=>{last=reads.length?reads.shift()!:last;return last;}});runtime!.mount('g',x.input);
 await x.call('email_send',{to:['new.person@example.test'],subject:'Source email',text:'Owner decides'});
 const row=x.services.store.sendsInStates(['awaiting_owner'])[0];
 // setup, not the behaviour under test: the card waits and the turn that made it is gone (cold)
 expect(row?.state).toBe('awaiting_owner');
 x.setGeneration('g2');
 await x.services.send.ownerSend(row.sendId,row.revision,'decision:owner');
 const after=x.services.store.getSend(row.sendId);
 expect({state:after?.state,code:after?.code,sends:x.fake.calls('POST',/\/messages$/).length}).toEqual(EXPECT_E2[_name]);
});

// H82 E2 (MAIN-RULING :20624 E2; ASTRA :20849 send-service.ts:472, FABLE :20840 H-B): every move to dispatching that no turn holds reads the source first.
// W26 one row per site: rule A :413 (a No limits release whose turn ended before the call), the cold release :472 (the source changes after the cold
// authority read it), retry :710 and resend :754 (owner taps on an approved_unsent / unknown_expired card). The turn that made each row is gone
// (generation moved on) and the source reader (index.ts emailColdSourceOk in production) turns false. Without the guard the row moves to dispatching
// and the boundary refuses the call (landRefused), which lands somewhere else: prepared again, approved_unsent(owner_check), or a replacement row; a
// cold row the next pass of the same tick ends at S still shows the move (redispatched): a crash there leaves a dispatching row that boot treats as maybe sent.
const EXPECT_W26:Record<string,unknown>={
 'rule A :413':{status:'tick',state:'withdrawn',code:'source_changed',rows:1,sends:0,redispatched:false},
 'cold release :472':{status:'tick',state:'withdrawn',code:'source_changed',rows:1,sends:0,redispatched:false},
 'retry :710':{status:'retry_later',state:'approved_unsent',code:'rate_limit_error',rows:1,sends:1,redispatched:false},
 'resend :754':{status:'retry_later',state:'unknown_expired',code:'network',rows:1,sends:1,redispatched:false},

 // controls (self-review High: a guard that ends every cold row would pass the rows above): the source stays the owner's, each site sends once
 'rule A :413 control':{status:'tick',state:'sent',code:null,rows:1,sends:1,redispatched:true},
 'cold release :472 control':{status:'tick',state:'sent',code:null,rows:1,sends:1,redispatched:true},
 'retry :710 control':{status:'done',state:'sent',code:null,rows:1,sends:2,redispatched:true},
 'resend :754 control':{status:'done',state:'withdrawn',code:'owner_resent',rows:2,sends:2,redispatched:false},
};
it.each(Object.keys(EXPECT_W26))('W26 E2 a move to dispatching with no turn re-reads the source first: %s',async name=>{
 const site=name.replace(/ control$/,''),control=name!==site;
 const reads:boolean[]=[];let ok=true,hold:(()=>boolean)|undefined,posts=0;
 // the first send call answers as the site needs (a lost answer, a definite refusal); any later one is sent
 const reply:FakeReply=()=>posts++>0?{status:200,body:{status:'sent',message_id:'sent'}}:site==='resend :754'?'reset':site==='retry :710'?{status:429,body:{error:'rate_limit_error',message:'rate_limit_error happened.'}}:{status:200,body:{status:'sent',message_id:'sent'}};
 const x=await setup(site==='retry :710'?'ask':'unlimited',undefined,reply,{cold:true,coldSourceOk:()=>reads.length?reads.shift()!:ok});runtime!.mount('g',x.input);
 vi.spyOn(x.services.bindings,'holdsSends').mockImplementation(()=>hold?.()??false);
 const rows=()=>x.services.store.sendsInStates(['prepared','dispatching','awaiting_owner','held','approving','approved_unsent','unknown','unknown_expired','sent','withdrawn','expired','declined','refused']);
 const prepared=()=>x.services.store.sendsInStates(['prepared']);
 // setup, not the behaviour under test: each row is brought to the state its site starts from while its own turn is live
 if(site==='rule A :413')hold=()=>prepared().some(row=>row.receipt!==null);// the fence lands between the No limits release and the call
 if(site==='cold release :472'){hold=()=>prepared().length>0;x.services.store.addTrusted('b','known.person@example.test','allow','owner',Date.now());}
 x.fake.always('GET',/\/messages$/,{status:200,body:{data:[]}});
 await x.call('email_send',{to:[site==='cold release :472'?'known.person@example.test':'new.person@example.test'],subject:'Source email',text:'Check before dispatch'});
 const row=rows()[0];
 if(site==='retry :710'){await x.services.send.ownerSend(row.sendId,row.revision,'decision:owner');}
 if(site==='resend :754'){for(const gap of [60_000,240_000,1_500_000,5_400_000]){x.advance(gap);await x.services.send.tick();}}
 expect(x.services.store.getSend(row.sendId)?.state).toBe({'rule A :413':'prepared','cold release :472':'prepared','retry :710':'approved_unsent','resend :754':'unknown_expired'}[site]);
 hold=undefined;x.setGeneration('g2');ok=control;const before=x.services.store.getSend(row.sendId)!.dispatchedAt;
 let status='tick';
 if(site==='cold release :472'&&!control)reads.push(true);// the cold authority reads the source (still the owner's); it changes before the release
 if(site==='retry :710'||site==='resend :754'){const now=x.services.store.getSend(row.sendId)!;status=(await x.services.send.ownerSend(now.sendId,now.revision,'decision:owner')).status;}
 else{x.advance(31_000);await x.services.send.tick();}
 const after=x.services.store.getSend(row.sendId);
 expect({status,state:after?.state,code:after?.code??null,rows:rows().length,sends:x.fake.calls('POST',/\/messages$/).length,redispatched:after?.dispatchedAt!==before}).toEqual(EXPECT_W26[name]);
});

// H82 E2 at approve() (ASTRA :22013 send-service.ts:653): a Flux hold no turn holds is released (#21) only while its source is still the owner's
// alone. One row per approve() caller (SITES.md): the tick re-approve of a No limits hold that waited on an older sibling (E9 loop), and the owner's
// Send on a held card, and the spend wake replay of an owner Send that waited on the spend limit. The turn that made the hold is gone (generation moved on) and the source reader (index.ts emailColdSourceOk in production)
// turns false. Without the check the hold is approved and sent; with it the hold is withdrawn (#23) and ends withdrawn(source_changed).
const EXPECT_W27:Record<string,unknown>={
 'tick re-approve :1078':{state:'withdrawn',code:'source_changed',approves:0,withdraws:1},
 'owner Send on held :602':{state:'withdrawn',code:'source_changed',approves:0,withdraws:1},
 'spend wake :1053':{state:'withdrawn',code:'source_changed',approves:0,withdraws:1},
 // ASTRA r33 pre-check: the source changes after the check before the CAS, while #21 waits on the spend authorisation: the request boundary
 // (canDispatch) makes no #21; the hold goes back to held with its receipt unused and the next tick withdraws it
 'tick re-approve :1078 at the #21 boundary':{state:'withdrawn',code:'source_changed',approves:0,withdraws:1},
 'owner Send on held :602 at the #21 boundary':{state:'withdrawn',code:'source_changed',approves:0,withdraws:1},
 // controls: the source stays the owner's, the same hold is approved once and sent
 'tick re-approve :1078 control':{state:'sent',code:null,approves:1,withdraws:0},
 'owner Send on held :602 control':{state:'sent',code:null,approves:1,withdraws:0},
 'spend wake :1053 control':{state:'sent',code:null,approves:1,withdraws:0},
};
it.each(Object.keys(EXPECT_W27))('W27 E2 approve() of a hold no turn holds re-reads the source first: %s',async name=>{
 const boundary=name.endsWith(' at the #21 boundary'),site=name.replace(/ control$/,'').replace(/ at the #21 boundary$/,''),control=name.endsWith(' control'),sibling=site==='tick re-approve :1078',tick=site!=='owner Send on held :602';
 let ok=true,sequence=0;const reads:boolean[]=[];
 const x=await setup('unlimited',undefined,()=>{const id=sequence++===0?'old-hold':'new-hold';return {status:202,body:{status:'pending_approval',held_id:id,approval:{id:'mixed',held_ids:id==='old-hold'?['old-hold']:['old-hold','new-hold'],state:'pending'}}};},{coldSourceOk:()=>reads.length?reads.shift()!:ok});
 const binding=x.services.store.getBinding('b')!;
 x.services.store.casBinding('b',binding.revision,{policy:'auto'},Date.now());
 x.services.store.addTrusted('b','sender@example.test','allow','approval',Date.now());
 x.f.setLevel('auto');runtime!.mount('g',x.input);
 const body={to:['sender@example.test'],subject:'Grouped email',text:'Frozen group text'};
 await x.call('email_send',body);
 const old=x.services.store.sendsInStates(['held'])[0];
 x.fake.always('GET',/\/approvals\/mixed$/,()=>{
  const held=x.services.store.sendsInStates(['held','approving']).map(row=>({id:row.heldIds[0],state:'held',client_reference:row.sendId,to:body.to,cc:[],subject:body.subject,text:body.text,attachments:[]}));
  return {status:200,body:{id:'mixed',state:'pending',held_ids:held.map(h=>h.id),held}};
 });
 x.fake.always('POST',/\/approvals\/mixed\/approve$/,()=>({status:200,body:{sends:x.services.store.sendsInStates(['approving']).map(row=>({held_id:row.heldIds[0],status:'sent',message_id:row.heldIds[0]+'-sent'}))}}));
 x.fake.always('DELETE',/\/held\/(old|new)-hold$/,{status:200,body:{}});
 let target=old;
 if(sibling){
  // the later No limits hold (own receipt) waits on the older one; then the older ends with Don't send
  x.setGeneration('g2');x.f.setLevel('unlimited');runtime!.mount('g2',x.input);
  await x.call('email_send',body,'g2');
  target=x.services.store.sendsInStates(['held']).find(row=>row.sendId!==old.sendId)!;
  expect((await x.services.send.dontSend(old.sendId,x.services.store.getSend(old.sendId)!.revision)).row?.state).toBe('declined');
 }
 // the owner's Send on this hold was answered spend_limit and waits for the spend wake (the state approve() leaves at send-service.ts:672)
 if(site==='spend wake :1053')expect(x.services.store.casSend(old.sendId,old.revision,{code:'spend_limit',ownerSent:true,why:'owner_send',receipt:{sendId:old.sendId,payloadHash:old.payloadHash,revision:old.revision,at:Date.now(),device:'decision:owner',used:false}},Date.now())?.code).toBe('spend_limit');
 // setup, not the behaviour under test: the hold waits at Flux and the turn that made it is gone
 expect(x.services.store.getSend(target.sendId)?.state).toBe('held');
 x.setGeneration('g3');ok=control;if(boundary)reads.push(true);// boundary rows: the check before the CAS still reads the owner's source
 const withdrawsBefore=x.fake.calls('DELETE',new RegExp(`/held/${target.heldIds[0]}$`)).length;
 if(tick){x.advance(31_000);await x.services.send.tick();}
 else await x.services.send.ownerSend(target.sendId,x.services.store.getSend(target.sendId)!.revision,'decision:owner');
 if(boundary){x.advance(31_000);await x.services.send.tick();}
 const after=x.services.store.getSend(target.sendId);
 expect({state:after?.state,code:after?.code??null,approves:x.fake.calls('POST',/approve$/).length,withdraws:x.fake.calls('DELETE',new RegExp(`/held/${target.heldIds[0]}$`)).length-withdrawsBefore}).toEqual(EXPECT_W27[name]);
});

// H82 E2 at the #32 boundary (ASTRA r33 pre-check pass 2, send-service.ts:716-722): a Flux hold approved but not sent (a check failed) is retried
// by the owner's Retry with #32 after the turn that made it is gone. The source check before the move into approving still reads the owner's source;
// the source changes while #32 waits on the spend authorisation. The request boundary makes no #32: back to approved_unsent(owner_check).
const EXPECT_W28:Record<string,unknown>={'source changes at the #32 boundary':{state:'approved_unsent',code:'owner_check',retries:0},'control, source unchanged':{state:'sent',code:null,retries:1}};
it.each(Object.keys(EXPECT_W28))('W28 E2 the owner Retry of a Flux hold no turn holds re-reads the source at the #32 boundary: %s',async name=>{
 const control=name.startsWith('control');let ok=true;const reads:boolean[]=[];
 const x=await setup('unlimited',undefined,{status:202,body:{status:'pending_approval',held_id:'old-hold',approval:{id:'mixed',held_ids:['old-hold'],state:'pending'}}},{coldSourceOk:()=>reads.length?reads.shift()!:ok});
 const binding=x.services.store.getBinding('b')!;
 x.services.store.casBinding('b',binding.revision,{policy:'auto'},Date.now());
 x.services.store.addTrusted('b','sender@example.test','allow','approval',Date.now());
 x.f.setLevel('auto');runtime!.mount('g',x.input);
 const body={to:['sender@example.test'],subject:'Retried email',text:'Frozen retried text'};
 await x.call('email_send',body);
 const old=x.services.store.sendsInStates(['held'])[0];
 x.fake.always('GET',/\/approvals\/mixed$/,()=>({status:200,body:{id:'mixed',state:'pending',held_ids:['old-hold'],held:[{id:'old-hold',state:'held',client_reference:old.sendId,to:body.to,cc:[],subject:body.subject,text:body.text,attachments:[]}]}}));
 x.fake.always('POST',/\/approvals\/mixed\/approve$/,{status:200,body:{sends:[{held_id:'old-hold',status:'send_failed',check:'recipient_check'}]}});
 x.fake.always('POST',/\/held\/old-hold\/send$/,{status:200,body:{status:'sent',message_id:'old-hold-sent'}});
 await x.services.send.ownerSend(old.sendId,old.revision,'decision:owner');
 const failed=x.services.store.getSend(old.sendId)!;
 // setup, not the behaviour under test: Flux approved the hold but did not send it (approved_unsent, Flux-held), and the turn that made it is gone
 expect({state:failed.state,held:failed.heldIds}).toEqual({state:'approved_unsent',held:['old-hold']});
 x.setGeneration('g3');ok=control;reads.push(true);// the check before the move into approving still reads the owner's source
 await x.services.send.ownerSend(old.sendId,failed.revision,'decision:owner');
 const after=x.services.store.getSend(old.sendId);
 expect({state:after?.state,code:after?.code??null,retries:x.fake.calls('POST',/\/held\/old-hold\/send$/).length}).toEqual(EXPECT_W28[name]);
});

it.each(['ask','unlimited'] as const)('R3 artifact 25 MiB ceiling applies only below No limits: %s',async level=>{
 const x=await setup(level);
 const {artifactsRequest,initializeArtifacts,readArtifact}=await import('../artifacts.ts');initializeArtifacts(x.f.db);
 writeFileSync(join(root,'large.txt'),Buffer.alloc(26*1024*1024,65));
 const access={owner:true,scopes:[{botId:'b',botName:'Fixture',threadId:'t',runId:'g',workspaceRoot:root}]};
 const save=()=>artifactsRequest(x.f.db,join(root,'saved'),{method:'POST',path:'/api/artifacts/register',body:{botId:'b',threadId:'t',relativePath:'large.txt'}},access);
 const result=save();expect(result.status).toBe(level==='unlimited'?201:413);
 if(level==='unlimited'){
  expect(save().status).toBe(201);
  const artifact=(result.body as any).artifact;
  expect(readArtifact(x.f.db,join(root,'saved'),artifact.id,access).bytes).toHaveLength(26*1024*1024);
 }
});

it('M1 No limits duplicate handling uses a bounded same-generation query',async()=>{
 const x=await setup();runtime!.mount('g',x.input);
 const history=vi.spyOn(x.services.store,'sendsByHash');
 const body={to:['sender@example.test'],subject:'Repeated',text:'History-independent'};
 for(let i=0;i<4;i++){
  x.setGeneration('repeat-'+i);runtime!.mount('repeat-'+i,x.input);
  for(let retry=0;retry<2;retry++)expect((await x.call('email_send',body,'repeat-'+i)).body).toMatchObject({text:expect.stringMatching(/^Sent/)});
 }
 expect(x.fake.calls('POST',/\/messages$/)).toHaveLength(4);
 expect(history).not.toHaveBeenCalled();
});

it('M1 trust synchronization reads one offer snapshot and uses targeted freshness checks',async()=>{
 const x=await setup();runtime!.mount('g',x.input);
 for(let i=0;i<20;i++)x.services.store.recordTrustOffer('b',`batch-${i}@example.test`,'t','Batch offer',Date.now()+i);
 const scans=vi.spyOn(x.services.store,'pendingTrustOffers');
 x.fake.always('POST',/\/recipients$/, {status:200,body:{}});
 await x.services.cards!.syncTrustOffers('b');
 expect(x.fake.calls('POST',/\/recipients$/)).toHaveLength(20);
 expect(scans).toHaveBeenCalledTimes(1);
 expect(x.services.store.pendingTrustOffers('b')).toEqual([]);
});

it('M1 a concurrent offer arriving during synchronization is accepted by the shared flight',async()=>{
 const x=await setup();runtime!.mount('g',x.input);
 let release!:()=>void;const gate=new Promise<void>(resolve=>{release=resolve;});
 let first=true;x.fake.always('POST',/\/recipients$/,async()=>{if(first){first=false;await gate;}return {status:200,body:{}};});
 const a=x.call('email_trust_offer',{address:'flight-a@example.test',reason:'First'});
 await vi.waitFor(()=>expect(x.fake.calls('POST',/\/recipients$/)).toHaveLength(1));
 const b=x.call('email_trust_offer',{address:'flight-b@example.test',reason:'Second'});
 release();
 for(const result of await Promise.all([a,b]))expect(result.body).toEqual({text:'This address is trusted.'});
 expect(x.services.store.pendingTrustOffers('b')).toEqual([]);
});

it.each(['symlink','hardlink'].flatMap(kind=>['owner','webhook','routine'].map(origin=>({kind,origin}))))('H2 sends linked $kind attachments on $origin No limits turns',async({kind,origin})=>{
 const x=await setup('unlimited',origin==='webhook'?{k:'webhook'}:undefined);
 if(origin==='routine')d.installProvenanceReader({turnGenerationFor:()=> 'g',provenance:()=>({generation:'g',threadId:'t',botId:'b',principal:'owner',roomOwnerOnly:true,at:1,initiator:{k:'routine-run',form:'run',sourceRunId:'run',sourceBotId:'b',recipientGeneration:'g',trigger:'schedule'}}),live:()=>({botId:'b',turnId:'turn',providerInstanceId:'p',principal:'owner',owner:true,level:'unlimited',routine:{owner:true,sourceRunId:'run',sourceBotId:'b',recipientGeneration:'g'}})});
 runtime!.mount('g',x.input);
 writeFileSync(join(root,'source.txt'),'Linked fixture bytes');
 (kind==='symlink'?symlinkSync:linkSync)(join(root,'source.txt'),join(root,'alias.txt'));
 expect((await x.call('email_send',{to:['sender@example.test'],subject:'Linked attachment',text:'Report',attachments:['alias.txt']})).body).toMatchObject({text:expect.stringMatching(/^Sent/)});
 expect(x.fake.calls('POST',/\/messages$/)).toHaveLength(1);expect(x.appendCard).not.toHaveBeenCalled();expect(d.openApprovals('t')).toEqual([]);
});
it.each(['symlink','hardlink'] as const)('H2 registers a linked %s deliverable only at owner No limits',async kind=>{
 const x=await setup();const {artifactsRequest,initializeArtifacts,readArtifact}=await import('../artifacts.ts');initializeArtifacts(x.f.db);
 writeFileSync(join(root,'source.txt'),'Linked fixture bytes');
 (kind==='symlink'?symlinkSync:linkSync)(join(root,'source.txt'),join(root,'alias.txt'));
 const access={owner:true,scopes:[{botId:'b',botName:'Fixture',threadId:'t',runId:'g',workspaceRoot:root}]};
 const save=()=>artifactsRequest(x.f.db,join(root,'saved'),{method:'POST',path:'/api/artifacts/register',body:{botId:'b',threadId:'t',relativePath:'alias.txt'}},access);
 for(const level of ['ask','auto','full'] as const){x.f.setLevel(level);expect(save().status).toBe(409);}
 x.f.setLevel('unlimited');x.f.setOwner(false);expect(save().status).toBe(409);
 x.f.setOwner(true);const result=save();expect(result.status).toBe(201);
 expect(readArtifact(x.f.db,join(root,'saved'),(result.body as any).artifact.id,access).bytes.toString()).toBe('Linked fixture bytes');
});

it.each(['symlink','hardlink'].flatMap(kind=>['ask','auto','full','guest'].map(level=>({kind,level}))))('H2 $kind email attachments retain their refusal at $level',async({kind,level})=>{
 const x=await setup();x.f.setLevel(level==='guest'?'unlimited':level as 'ask'|'auto'|'full');if(level==='guest')x.f.setOwner(false);
 runtime!.mount('g',x.input);writeFileSync(join(root,'source.txt'),'Linked fixture bytes');
 (kind==='symlink'?symlinkSync:linkSync)(join(root,'source.txt'),join(root,'alias.txt'));
 const result=await x.call('email_send',{to:['sender@example.test'],subject:'Linked attachment',text:'Report',attachments:['alias.txt']});
 expect(result.body).toMatchObject({isError:true,text:kind==='symlink'?'Linked files are not supported.':'Only ordinary files are supported.'});
 expect(x.fake.calls('POST',/\/messages$/)).toHaveLength(0);expect(d.openApprovals('t')).toEqual([]);
});

// H82 W22 (DESIGN-EMAILCOLD-1026 r4 W22, rule A, E-TICK) at the runtime level, on the W26 'rule A :413' fixture: the owner's No limits turn releases
// a send to a new contact (its receipt, send-service.ts:466-468); the fence lands before the call, so the row comes back to `prepared` with the receipt;
// the turn ends and the bot is lowered to Ask. The tick sends it once with no card (rule A, send-service.ts:411): the owner already released it.
// H82 W5 (r4 W5), still OPEN: a real SQLite fault in threadHumanPrincipal hits emailColdSourceOk first (the row waits, rule W); the level reader
// faults alone only inside the index.ts emailColdAuthority read window, which needs a booted row. This is the reader-level control only: a row made in the owner's own Automatic turn to a trusted contact (ORIGIN_DIRECT) waits behind the fence; the turn
// ends; the level reader throws: card, 0 sends (levelOf's catch, send-service.ts:369). Control: the reader answers auto: sent once.
// Bases 86ed1c00b7 and 97d6ebc559: W22 gets a second card (awaiting_owner, 0 sends); W5 on 86ed1c00b7 is sent under the later turn's authority.
const EXPECT_W22W5:Record<string,unknown>={'W22 released in its No limits turn, lowered to Ask':{state:'sent',sends:1},'W5 the level read throws':{state:'awaiting_owner',sends:0},'W5 control, the level reads auto':{state:'sent',sends:1}};
it.each(Object.keys(EXPECT_W22W5))('W22 / W5 E-TICK a cold prepared row with no turn: %s',async name=>{
 const w22=name.startsWith('W22');let hold:(()=>boolean)|undefined;
 const botLevel=w22?()=>'ask' as const:name.includes('throws')?()=>{throw new Error('level store unreadable');}:()=>'auto' as const;
 const x=await setup('unlimited',undefined,undefined,{cold:true,botLevel});
 if(!w22){const binding=x.services.store.getBinding('b')!;x.services.store.casBinding('b',binding.revision,{policy:'auto'},Date.now());x.services.store.addTrusted('b','known.person@example.test','allow','owner',Date.now());x.f.setLevel('auto');}
 runtime!.mount('g',x.input);
 vi.spyOn(x.services.bindings,'holdsSends').mockImplementation(()=>hold?.()??false);
 const prepared=()=>x.services.store.sendsInStates(['prepared']);
 hold=w22?()=>prepared().some(row=>row.receipt!==null):()=>prepared().length>0;
 await x.call('email_send',{to:[w22?'new.person@example.test':'known.person@example.test'],subject:'Cold level email',text:'Decided after the turn'});
 const row=prepared()[0];
 // setup, not the behaviour under test: the row waits `prepared` (W22 with its No limits receipt) and no call was made
 expect({receipt:row?.receipt!==null,sends:x.fake.calls('POST',/\/messages$/).length}).toEqual({receipt:w22,sends:0});
 hold=undefined;x.setGeneration('g2');x.f.setLevel('ask');
 x.advance(31_000);await x.services.send.tick();
 const after=x.services.store.getSend(row.sendId);
 expect({state:after?.state,sends:x.fake.calls('POST',/\/messages$/).length}).toEqual(EXPECT_W22W5[name]);
});
