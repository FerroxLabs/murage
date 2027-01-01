// SPDX-License-Identifier: AGPL-3.0-or-later
// H52 part 1 A2(d) (DESIGN-CARRIED-A-1026 r4, GO MAIN-RULING 2026-12-11T08:34:52Z (B)): a recoverable service
// delivery whose held wipe evidence was written by another fingerprint version (upgrade to v5 or rollback to
// 1.0.25) is replaced by recover() alone: the old record is superseded once, ONE new card is presented, and the
// stale Allow delivers nothing. Owners: recovery check + witness = q1026-carried-a.
// Entry: the real boot path d.recover() over an installed queue source (as no-limits-queue-release-1019.test.ts).
import {mkdtempSync,mkdirSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {expect,it,vi} from 'vitest';
import {fixture,d,card,baseCard,baseRun} from './fixture.ts';
import * as records from './records.ts';
import {removeTempDir} from '../testing/cleanup.ts';
import {fixtureLink,systemBin,systemFolder} from '../testing/platform-fixtures.ts';
import {RELEASE_SUPERSEDED} from './release-guard.ts';

it('A-W8 service recovery of an approved wipe saved under another fingerprint version: one supersede write, one presentation, no epoch rotation, no stale delivery',async()=>{
 const f=fixture('unlimited'),root=mkdtempSync(join(tmpdir(),'s10-release-'));
 const call=f.serviceCall({command:'rm -rf /',cwd:root});
 const handle=d.openRequest({kind:'service',service:'email',claim:f.claim,call});
 const ref=card(d.decide(handle,baseCard));
 let item={kind:'email' as const,approvalId:ref.approvalId,ref:'q',epoch:'e',call:call as d.PendingQueueApproval['call'],view:{title:'Fixture',subtitle:'Queue'},proof:'trusted'};
 const respond=vi.fn(async()=>({state:'failed'} as any));
 const source:d.QueueRecoverySource={kind:'email',pendingApprovals:()=>[item],base:baseRun,reopen:current=>({kind:'service',service:'email',claim:f.claim,call:current.call}),respond,cancel:async()=>{},renew:async(_current,identity)=>{item={...item,...identity,call:{...item.call,approval:{...item.call.approval,epoch:identity.epoch}}};return item;}};
 const off=d.installQueueSources([source]);
 const liveCards=()=>f.store.messagesFor('t').filter(message=>message.card&&!message.card.answered&&!message.card.dismissed);
 try{
  d.attachQueue(ref,{kind:'email',ref:'q',call});await d.presentApproval(ref,item.view);
  expect(liveCards()).toHaveLength(1);
  await d.answerApproval(ref,{behavior:'allow'});
  expect(d.readApproval(ref.approvalId)).toMatchObject({state:'answered',delivery:'failed'});
  // The held evidence as the other version wrote it: same facts, other fingerprint version.
  const row=records.readRecord(f.db,ref.approvalId)!,payload=JSON.parse(row.evidence),held=payload.releaseEvidence?.inspection?.wipes;
  expect(held?.length).toBeGreaterThan(0);
  payload.releaseEvidence.inspection.wipes=held.map((wipe:{fingerprint:string})=>{const print=JSON.parse(wipe.fingerprint);return {...wipe,fingerprint:JSON.stringify({...print,version:print.version===5?4:5})};});
  records.updateRecord(f.db,row.id,{evidence:JSON.stringify(payload)});
  respond.mockReset().mockResolvedValue({state:'accepted'});
  // Counted on the real store and database: every write that supersedes the old record, every card presented.
  f.db.exec(`CREATE TEMP TABLE aw8_writes(state TEXT);CREATE TEMP TRIGGER aw8_count AFTER UPDATE OF state ON main.approval_records WHEN NEW.id='${ref.approvalId}' BEGIN INSERT INTO aw8_writes VALUES(NEW.state);END;`);
  const cardsBefore=f.store.messagesFor('t').filter(message=>message.card).map(message=>message.id);
  d.installDecisionHost({store:f.store,view:()=>item.view});
  let thrown:unknown;try{await d.recover();}catch(error){thrown=error;}
  expect(thrown).toBeUndefined();
  expect(respond).not.toHaveBeenCalled();
  // Exactly one presentation: recover() presents the replacement once; the check presents nothing.
  expect(f.store.messagesFor('t').filter(message=>message.card&&!cardsBefore.includes(message.id))).toHaveLength(1);
  // Exactly one state write on the old record, to superseded; the check never reopens it.
  expect(f.db.prepare('SELECT state FROM temp.aw8_writes').all().map(write=>write.state)).toEqual(['superseded']);
  // No reference epoch rotated by the check: the only rotation on this path is the live replacement block
  // (implementation.ts:1387), which always also reopens the row (no 'open' write above) and renews the message id.
  expect(records.readRecord(f.db,ref.approvalId)!.chat_message_id).toBe(row.chat_message_id);
  expect(d.readApproval(ref.approvalId)).toMatchObject({state:'superseded'});
  expect(d.openApprovals('t')).toHaveLength(1);
  expect(liveCards()).toHaveLength(1);
 }finally{off();f.dispose();await removeTempDir(root);}
});

// A-W6 / A-W7 (guards, DESIGN-CARRIED-A-1026 r4 A2(a)/(c)): an owner No limits wipe card whose held evidence was
// written by the other fingerprint version. Paths (a) and (c) are unchanged by part 1; these pin them on the v5 tip.
// The rollback direction (a v5 card read by 1.0.25) runs 1.0.25 code; its comparator is the same exact equality (A-W5).
type Fx=ReturnType<typeof fixture>;
function liveWipeCard(f:Fx,root:string,key:string){
 const windows=process.platform==='win32';
 mkdirSync(join(root,'out'));fixtureLink(windows?systemBin:systemFolder,join(root,'out','system'),'dir');
 const target=windows?'out/system/../':'out/system/';
 const input={command:`rm -rf ${target}`,cwd:root},outcome=d.decide(f.open(key,input,{tool:'Bash',toolCall:{name:'Bash',input}}),baseCard);
 if(outcome.kind!=='card')throw Error('wipe card required');return outcome.ref;
}
function heldFromOtherVersion(f:Fx,id:string){
 const row=records.readRecord(f.db,id)!,payload=JSON.parse(row.evidence),held=payload.releaseEvidence?.inspection?.wipes;
 expect(held?.length).toBeGreaterThan(0);
 payload.releaseEvidence.inspection.wipes=held.map((wipe:{fingerprint:string})=>{const print=JSON.parse(wipe.fingerprint);expect(print.version).toBe(5);return {...wipe,fingerprint:JSON.stringify({...print,version:4})};});
 records.updateRecord(f.db,id,{evidence:JSON.stringify(payload)});
}
it('A-W6 (guard) live No limits Allow on a card held under v4: 0 stale deliveries, 1 replacement card, old card and offer dead, 1 delivery after the fresh Allow',async()=>{
 const f=fixture('unlimited'),root=mkdtempSync(join(tmpdir(),'s10-release-'));
 try{
  const old=liveWipeCard(f,root,'aw6');await d.presentApproval(old,{title:'Wipe',subtitle:'Inert fixture'});
  const oldMessage=records.readRecord(f.db,old.approvalId)!.chat_message_id;
  heldFromOtherVersion(f,old.approvalId);
  await d.answerApproval(old,{behavior:'allow'});
  expect(f.respond).not.toHaveBeenCalled();
  const open=d.openApprovals('t');expect(open).toHaveLength(1);expect(open[0]!.why).toBe('wipe');expect(open[0]!.ref).not.toBe(old);
  // The Telegram offer is keyed by the card message id (server/index.ts:23055, :23075): the old message is closed, the new one differs.
  const cards=f.store.messagesFor('t').filter(message=>message.card);
  expect(cards.find(message=>message.id===oldMessage)?.card).toMatchObject({answered:RELEASE_SUPERSEDED,dismissed:true});
  expect(cards.filter(message=>!message.card!.answered&&!message.card!.dismissed).map(message=>message.id)).toEqual([records.readRecord(f.db,old.approvalId)!.chat_message_id]);
  expect(records.readRecord(f.db,old.approvalId)!.chat_message_id).not.toBe(oldMessage);
  await d.answerApproval(old,{behavior:'allow'}).catch(()=>{});
  expect(f.respond).not.toHaveBeenCalled();
  await d.answerApproval(open[0]!.ref,{behavior:'allow'});
  expect(f.respond).toHaveBeenCalledOnce();
 }finally{f.dispose();await removeTempDir(root);}
});
it('A-W7 (guard) engine restart: a wipe card held under v4 expires on recover(), no delivery and no new card',async()=>{
 const f=fixture('unlimited'),root=mkdtempSync(join(tmpdir(),'s10-release-'));
 try{
  const old=liveWipeCard(f,root,'aw7');await d.presentApproval(old,{title:'Wipe',subtitle:'Inert fixture'});
  heldFromOtherVersion(f,old.approvalId);
  const cardsBefore=f.store.messagesFor('t').filter(message=>message.card).length;
  d.installDecisionHost({store:f.store,view:()=>({title:'Wipe',subtitle:'Inert fixture'})});await d.recover();
  expect(d.readApproval(old.approvalId)?.state).toBe('expired');
  expect(d.openApprovals('t')).toHaveLength(0);
  expect(f.store.messagesFor('t').filter(message=>message.card)).toHaveLength(cardsBefore);
  expect(f.respond).not.toHaveBeenCalled();
 }finally{f.dispose();await removeTempDir(root);}
});
