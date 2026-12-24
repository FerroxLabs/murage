// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Owners: cl-recallleak1d owns the Desktop replacement witness and recall-s1s2g owns the retained proof.
import {mkdirSync} from 'node:fs';
import {beforeEach,afterEach,it,expect} from 'vitest';
import {DATA_DIR} from '../config.ts';
import {database,closeDatabase} from '../database.ts';
import {removeTempDirSync} from '../testing/cleanup.ts';
import {insertMessage} from '../message-db.ts';
import {rowToMessage} from '../transcript-seq.ts';
import type {Message} from '../store.ts';
import {LineageAllowance} from './lineage-allowance.ts';
import {WritetimeFixture} from './testing/writetime-fixture.ts';
import {ensureScope} from './policy.ts';
import {setupProofFixture,proofModule,receipts} from './session-proof-fixture.ts';
beforeEach(()=>{closeDatabase();removeTempDirSync(DATA_DIR);mkdirSync(DATA_DIR,{recursive:true});});
afterEach(()=>{closeDatabase();});
/** The G-D1 session: one receipt quoting a reply in another room, checkpointed by a first proof that resumes. */
async function checkpointed(record?: "promoted" | "shared") {
 const f=setupProofFixture(),db=database(),scope=ensureScope('room','room');
 new WritetimeFixture(db).owner('other-room','quoted-reply',2).source('quoted-source',scope,{thread:'other-room',message:'quoted-reply'});
 const ids=await receipts(f,1);
 if (record) {
  // a promoted record holds no evidence rows of its own (an owner statement, as session-proof.test.ts correction); it rests on its parent's line
  new WritetimeFixture(db).record('parent',1,scope,['quoted-source']).record('carried',1,scope,record==='shared'?['quoted-source']:[],record==='shared'?{}:{assertion:'owner-statement'}).derive('parent',1,'carried',1);
  if (record==='shared') db.prepare("UPDATE memory_records SET kind='checkpoint' WHERE id='carried'").run();
  db.prepare("UPDATE memory_disclosures SET record_versions=?,source_versions='[]' WHERE bundle_id=?").run(JSON.stringify([{id:'carried',version:1}]),ids[0]);
 } else {
  db.prepare('UPDATE memory_disclosures SET source_versions=? WHERE bundle_id=?').run(JSON.stringify([{id:'quoted-source',revision:1}]),ids[0]);
 }
 const p=await proofModule();
 expect(p.proveRetainedSession(LineageAllowance.tool(),f.key,{access:f.access,disclosed:true})).toEqual({kind:'resume'});
 return {f,p};
}
const line=()=>rowToMessage(database().prepare("SELECT seq,json FROM messages WHERE thread_id='other-room' AND id='quoted-reply'").get() as {json:string});
/** The line written again through the store's own replace (message-db.ts insertMessage, writeMessage, replaceRow). */
const rewrite=(patch:Partial<Message>)=>insertMessage('other-room',{...line(),...patch} as Message);
const logged=()=>Number(database().prepare("SELECT count(*) AS n FROM memory_session_change_log WHERE id=?").get('line:other-room\u0000quoted-reply')?.n);

// a stored mark the proof cannot read as one rule ("held") refuses as unproven: also a fresh session
for(const [value,reason] of [[true,'changed:line'],['forgotten','changed:line'],['held','cold-withhold-unproven']] as const)it(`R-1: a resumed session does not hold a line flagged withheldFromBots=${JSON.stringify(value)} by a replace`,async()=>{
 const {f,p}=await checkpointed();
 expect(logged()).toBe(0);
 rewrite({withheldFromBots:value as Message['withheldFromBots']});
 expect(line().withheldFromBots).toBe(value);
 expect(p.proveRetainedSession(LineageAllowance.tool(),f.key,{access:f.access,disclosed:true})).toMatchObject({kind:'fresh',reason});
 expect(logged()).toBe(1);
});
it('R-2: a replace that notes "checking" starts the session fresh as checking',async()=>{
 const {f,p}=await checkpointed();
 rewrite({withheldFromBots:'checking'});
 expect(p.proveRetainedSession(LineageAllowance.tool(),f.key,{access:f.access,disclosed:true})).toMatchObject({kind:'fresh',reason:'checking'});
});
it('R-3: a replace that changes neither the copy link nor the mark logs nothing, and the session still resumes',async()=>{
 const {f,p}=await checkpointed();
 rewrite({});
 rewrite({withheldFromBots:false});
 expect(logged()).toBe(0);
 expect(p.proveRetainedSession(LineageAllowance.tool(),f.key,{access:f.access,disclosed:true})).toEqual({kind:'resume'});
});
it('R-4: the log entry and the row commit together: a rolled-back replace logs nothing and the line keeps its old mark',async()=>{
 const {f,p}=await checkpointed(),db=database();
 // the writer's transaction: the log entry and the row go together, or neither does
 db.exec('BEGIN');
 try {
  rewrite({withheldFromBots:true});
  expect(logged()).toBe(1);
 } finally { db.exec('ROLLBACK'); }
 expect(logged()).toBe(0);
 expect(line().withheldFromBots).toBeUndefined();
 expect(p.proveRetainedSession(LineageAllowance.tool(),f.key,{access:f.access,disclosed:true})).toEqual({kind:'resume'});
});


it('R-5: reopening a v3 proof never resumes a session after an unlogged replacement', async () => {
 const {f,p}=await checkpointed(),db=database();
 // The old writer used this replacement without recording it in the session change log.
 db.prepare(`INSERT OR REPLACE INTO messages(thread_id,id,at,role,kind,text,json,seq)
  SELECT thread_id,id,at,role,kind,text,json_set(json,'$.withheldFromBots',json('true')),seq
  FROM messages WHERE thread_id='other-room' AND id='quoted-reply'`).run();
 db.prepare("UPDATE memory_session_checks SET footprint=json_set(footprint,'$.v',3)").run();
 closeDatabase();
 expect(p.proveRetainedSession(LineageAllowance.tool(),f.key,{access:f.issue(),disclosed:true})).toMatchObject({kind:'fresh',cause:'denied'});
});


it.each(['promoted','shared'] as const)('R-6: a %s record keeps its parent line in the retained proof', async record => {
 const {f,p}=await checkpointed(record);
 rewrite({withheldFromBots:true});
 expect(p.proveRetainedSession(LineageAllowance.tool(),f.key,{access:f.access,disclosed:true})).toMatchObject({kind:'fresh',cause:'denied'});
});
