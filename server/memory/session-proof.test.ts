// Owners: recall-s1s2g owns proof production and these consumers; warm-keep owns the warm contract.
import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, afterEach, expect, it, vi } from 'vitest';
import { removeTempDirSync } from '../testing/cleanup.ts';
import { DATA_DIR } from '../config.ts';
import { closeDatabase, database } from '../database.ts';
import * as policy from './policy.ts';
import * as lineage from './replay-lineage.ts';
import { LineageAllowance } from './lineage-allowance.ts';
import { stampFreshSession, WritetimeFixture } from './testing/writetime-fixture.ts';
import { DatabaseSync } from '../testing/sqlite-metered.ts';
import { collectSessionChecksSlice, deleteSessionChecks, ensureSessionProofSchema } from './session-proof-schema.ts';

import { proofModule, setupProofFixture, receipts } from './session-proof-fixture.ts';
beforeEach(()=>{closeDatabase();removeTempDirSync(DATA_DIR);mkdirSync(DATA_DIR,{recursive:true});});
afterEach(async()=>{const p=await proofModule();p.setSessionProofCommitFaultForTest?.(undefined);vi.restoreAllMocks();closeDatabase();});

it('an unchanged retained proof avoids another durable write but new receipts and withdrawal are still checked',async()=>{
 const f=setupProofFixture('direct'),p=await proofModule();await receipts(f,1);
 expect(p.proveRetainedSession(LineageAllowance.tool(),f.key,{access:f.access,disclosed:true})).toEqual({kind:'resume'});
 const db=database();
 new WritetimeFixture(db).source('unrelated-proof-source',policy.ensureScope('bot','reader'));
 db.prepare("UPDATE memory_sources SET revision=revision+1 WHERE id='unrelated-proof-source'").run();
 lineage.prepareLineageCache();
 const before=db.prepare('SELECT total_changes() AS n').get()!.n;
 const old=db.prepare('SELECT up_to FROM memory_session_checks').get()!.up_to;
 for(let n=0;n<3;n++)expect(p.proveRetainedSession(LineageAllowance.tool(),f.key,{access:f.access,disclosed:true})).toEqual({kind:'resume'});
 expect(db.prepare('SELECT total_changes() AS n').get()!.n).toBe(before);
 await receipts(f,1);
 expect(p.proveRetainedSession(LineageAllowance.tool(),f.key,{access:f.access,disclosed:true})).toEqual({kind:'resume'});
 expect(Number(db.prepare('SELECT up_to FROM memory_session_checks').get()!.up_to)).toBeGreaterThan(Number(old));
 const checked=Number(db.prepare('SELECT checked FROM memory_session_checks').get()!.checked);
 const clock=vi.spyOn(Date,'now').mockReturnValue(checked+60_001);
 try {
  expect(p.proveRetainedSession(LineageAllowance.tool(),f.key,{access:f.access,disclosed:true})).toEqual({kind:'resume'});
  expect(db.prepare('SELECT checked FROM memory_session_checks').get()!.checked).toBe(checked+60_001);
 } finally {clock.mockRestore();}
 db.prepare("UPDATE memory_disclosures SET state='revoked'").run();
 expect(p.proveRetainedSession(LineageAllowance.tool(),f.key,{access:f.access,disclosed:true})).toMatchObject({kind:'fresh',cause:'denied'});
});

// thrust-recall M1 (the session-proof.ts merge keeps 03911768b9's guard): a deny generation that cannot be read proves nothing
// about denies. The retained session resets as still checking. The stored check alone never resumes it, the check row is not
// re-certified meanwhile, and the same session resumes once the generation is readable again.
it('an unreadable deny generation resets a retained session as still checking, never on the stored check alone',async()=>{
 const f=setupProofFixture('direct'),p=await proofModule();await receipts(f,1);
 const prove=()=>p.proveRetainedSession(LineageAllowance.tool(),f.key,{access:f.access,disclosed:true});
 expect(prove()).toEqual({kind:'resume'});
 const db=database(),stored=Number(db.prepare("SELECT value FROM memory_lineage_lsn_meta WHERE key='deny_generation'").get()!.value);
 // the generation the check was certified at is its footprint envelope's dg (the 1.0.19 table has no column for it)
 const certified=()=>Number(JSON.parse(String(db.prepare('SELECT footprint FROM memory_session_checks').get()!.footprint)).dg);
 expect(stored).toBeGreaterThanOrEqual(0);
 expect(certified()).toBe(stored);
 db.prepare("DELETE FROM memory_lineage_lsn_meta WHERE key='deny_generation'").run();
 expect(prove()).toEqual({kind:'fresh',reason:'changed:deny',cause:'checking'});
 expect(certified()).toBe(stored);
 db.prepare("INSERT INTO memory_lineage_lsn_meta(key,value) VALUES('deny_generation',?)").run(stored);
 expect(prove()).toEqual({kind:'resume'});
});

it('a tombstoned source in an unfolded receipt decides the refusal before its dependent record is hydrated',async()=>{
 const f=setupProofFixture('direct'),p=await proofModule(),db=database();
 const [bundle]=await receipts(f,1),scope=policy.ensureScope('bot','reader');
 new WritetimeFixture(db).source('receipt-source',scope).record('receipt-record',1,scope,['receipt-source']);
 db.prepare('UPDATE memory_disclosures SET record_versions=?,source_versions=? WHERE bundle_id=?').run(JSON.stringify([{id:'receipt-record',version:1}]),JSON.stringify([{id:'receipt-source',revision:1}]),bundle);
 expect(db.prepare('SELECT up_to FROM memory_session_checks').get()!.up_to).toBe(0);
 db.prepare("INSERT INTO memory_tombstones VALUES('receipt-tombstone','source','receipt-source',1,NULL,?,'owner-forget',1)").run(f.access.deletionEpoch);
 expect(p.proveRetainedSession(LineageAllowance.tool(),f.key,{access:f.access,disclosed:true})).toEqual({kind:'fresh',reason:'changed:source',cause:'denied'});
 expect(db.prepare('SELECT state FROM memory_disclosures WHERE bundle_id=?').get(bundle)!.state).toBe('revoked');
});

// recallleak1h: memory_evidence keeps a row per source, revision and byte range, and an owner correction copies or drops its parent's rows.
// A cited correction is judged on its own sources and on its parent's: the parent's line is held even when the correction has none of it and
// its own 1025 rows rest on one other source. One resting on more than 1024 distinct sources is refused, not cut.
const ranges=(db:ReturnType<typeof database>,record:string,version:number,source:string,n:number)=>db.prepare(`WITH RECURSIVE r(n) AS (SELECT 0 UNION ALL SELECT n+1 FROM r WHERE n<?)
 INSERT INTO memory_evidence(record_id,record_version,source_id,source_revision,start_byte,end_byte) SELECT ?,?,?,1,n,n+1 FROM r`).run(n-1,record,version,source);
const correction=async()=>{
 const f=setupProofFixture('direct'),p=await proofModule(),db=database(),scope=policy.ensureScope('bot','reader');
 new WritetimeFixture(db).owner('older','ancestor-line',2).source('range-source',scope).source('z-ancestor-source',scope,{thread:'older',message:'ancestor-line'})
  .record('correction',1,scope,['z-ancestor-source'],{state:'superseded'}).record('correction',2,scope,[],{assertion:'owner-statement'}).derive('correction',1,'correction',2);
 db.prepare("UPDATE memory_source_versions SET payload=? WHERE source_id='range-source'").run(JSON.stringify({text:'x'.repeat(1030)}));
 ranges(db,'correction',2,'range-source',1025);
 // the ancestor's line is on v1 only: v2's rows are all of one other source
 expect(db.prepare("SELECT count(*) AS n FROM memory_evidence WHERE record_id='correction' AND record_version=2 AND source_id='z-ancestor-source'").get()!.n).toBe(0);
 const [bundle]=await receipts(f,1);
 db.prepare('UPDATE memory_disclosures SET record_versions=? WHERE bundle_id=?').run(JSON.stringify([{id:'correction',version:2}]),bundle);
 const prove=()=>p.proveRetainedSession(LineageAllowance.tool(),f.key,{access:f.access,disclosed:true});
 const withhold=()=>db.exec("UPDATE messages SET json=json_set(json,'$.withheldFromBots',json('true')) WHERE id='ancestor-line'");
 return {f,p,db,prove,withhold};
};
it('a cited correction is judged on the line of the version it was derived from, so a withheld ancestor line never reaches a warm resume',async()=>{
 const {db,prove,withhold}=await correction();
 expect(prove()).toEqual({kind:'resume'});
 expect(db.prepare("SELECT count(*) AS n FROM memory_session_check_messages WHERE message_id='ancestor-line'").get()!.n).toBe(1);
 withhold();
 expect(prove()).toEqual({kind:'fresh',reason:'changed:line',cause:'denied'});
});
it('a checkpoint written before ancestor lines were held (v2) is absent after upgrade: its receipt watermark cannot skip the withheld line',async()=>{
 const {f,p,db,prove,withhold}=await correction();
 expect(prove()).toEqual({kind:'resume'});
 // the durable state an older build left: a v2 envelope over the same receipts, without the ancestor's line
 db.exec("UPDATE memory_session_checks SET footprint=json_set(footprint,'$.v',2)");db.exec("DELETE FROM memory_session_check_messages WHERE message_id='ancestor-line'");
 expect(db.prepare('SELECT up_to FROM memory_session_checks').get()!.up_to).toBeGreaterThan(0);
 withhold();
 // the idle seeder does not count a v2 checkpoint as done, and the turn's proof does not resume on it
 expect(p.seedSessionChecksSlice(f.access)).toMatchObject({kind:'fresh'});
 expect(prove().kind).toBe('fresh');
});
it('a checkpoint over 1024 distinct sources of its own, derived from a record with a line, is refused as an overflow before its shown-lines filter',async()=>{
 const f=setupProofFixture('direct'),p=await proofModule(),db=database(),scope=policy.ensureScope('bot','reader');
 const w=new WritetimeFixture(db).owner('older','ancestor-line',2).source('z-line-source',scope,{thread:'older',message:'ancestor-line'});
 const own=Array.from({length:1025},(_,n)=>`a-own-${String(n).padStart(4,'0')}`);
 for(const id of own)w.source(id,scope);
 w.record('parent',1,scope,['z-line-source']).record('thread-checkpoint',1,scope,own).derive('parent',1,'thread-checkpoint',1);
 db.prepare("UPDATE memory_records SET kind='checkpoint' WHERE id='thread-checkpoint'").run();
 const [bundle]=await receipts(f,1);
 db.prepare("UPDATE memory_disclosures SET record_versions=?,source_versions='[]' WHERE bundle_id=?").run(JSON.stringify([{id:'thread-checkpoint',version:1}]),bundle);
 const prove=()=>p.proveRetainedSession(LineageAllowance.tool(),f.key,{access:f.access,disclosed:true});
 expect(prove()).toEqual({kind:'fresh',reason:'receipt-cite-overflow',cause:'overflow'});
 db.exec("UPDATE messages SET json=json_set(json,'$.withheldFromBots',json('true')) WHERE id='ancestor-line'");
 expect(prove().kind).toBe('fresh');
});

it('a cited record resting on more than 1024 distinct sources is refused as an overflow',async()=>{
 const f=setupProofFixture('direct'),p=await proofModule(),db=database(),scope=policy.ensureScope('bot','reader');
 const w=new WritetimeFixture(db).record('wide-record',1,scope),evidence=db.prepare("INSERT INTO memory_evidence VALUES('wide-record',1,?,1,0,3)");
 for(let n=0;n<1025;n++){const id=`range-source-${n}`;w.source(id,scope);evidence.run(id);}
 const [bundle]=await receipts(f,1);
 db.prepare('UPDATE memory_disclosures SET record_versions=? WHERE bundle_id=?').run(JSON.stringify([{id:'wide-record',version:1}]),bundle);
 expect(p.proveRetainedSession(LineageAllowance.tool(),f.key,{access:f.access,disclosed:true})).toEqual({kind:'fresh',reason:'receipt-cite-overflow',cause:'overflow'});
});

it.each([0,10_000,100_000])('recovery invalidates a checkpoint with flat writes across %i dependent proofs',count=>{
 const db=new DatabaseSync(':memory:');
 try {
  db.exec('CREATE TABLE memory_sources(id,state,revision,scope_id);CREATE TABLE memory_records(id,state,version,scope_id);CREATE TABLE memory_tombstones(target_type,target_id);CREATE TABLE memory_disclosures(bundle_id,state);CREATE TABLE memory_session_lineage(thread_id,driver_instance,native_session)');
  ensureSessionProofSchema(db);
  db.exec(`INSERT INTO memory_session_checks(thread_id,driver_instance,native_session,reader_key,up_to,log_seq,recall_epoch,view_id,view_generation,view_digest,policy_revision,deletion_epoch,footprint,cites,seeding,checked) VALUES('thread','engine','session','reader',1,0,0,NULL,NULL,NULL,1,0,'[]',${count},0,${Date.now()});
   WITH RECURSIVE n(i) AS (SELECT 1 WHERE ${count}>0 UNION ALL SELECT i+1 FROM n WHERE i<${count})
   INSERT INTO memory_session_check_cites SELECT 'thread','engine','session','record',printf('%06d',i),1,'bundle' FROM n;
   WITH RECURSIVE n(i) AS (SELECT 1 WHERE ${count}>0 UNION ALL SELECT i+1 FROM n WHERE i<${count})
   INSERT INTO memory_session_check_messages SELECT 'thread','engine','session','source',printf('%06d',i) FROM n;`);
  const writes=()=>Number(db.prepare('SELECT total_changes() AS n').get()!.n);
  const before=writes();deleteSessionChecks(db,{threadId:'thread',driverInstance:'engine',nativeSession:'session'});
  expect(writes()-before).toBe(1);
  expect(db.prepare('SELECT 1 FROM memory_session_checks').get()).toBeUndefined();
  expect(db.prepare('SELECT count(*) AS n FROM memory_session_check_cites').get()?.n).toBe(count);
  const beforeMaintenance=writes();collectSessionChecksSlice(db);
  expect(writes()-beforeMaintenance).toBe(Math.min(count,128)*2);
  expect(db.prepare('SELECT count(*) AS n FROM memory_session_check_messages').get()?.n).toBe(Math.max(count-128,0));
 }finally{db.close();}
});

it('reproof waits for bounded orphan cleanup and maintenance preserves a live checkpoint',async()=>{
 const f=setupProofFixture(),p=await proofModule(),db=database(),scope=policy.ensureScope('bot','reader');
 new WritetimeFixture(db).source('cleanup-source',scope).record('cleanup-record',1,scope,['cleanup-source']);
 f.access=f.issue();await receipts(f,1);
 db.prepare('UPDATE memory_disclosures SET record_versions=?,source_versions=?').run(JSON.stringify([{id:'cleanup-record',version:1}]),JSON.stringify([{id:'cleanup-source',revision:1}]));
 expect(p.proveRetainedSession(LineageAllowance.tool(),f.key,{access:f.access,disclosed:true})).toEqual({kind:'resume'});
 const cites=db.prepare('SELECT * FROM memory_session_check_cites').all();expect(cites.length).toBeGreaterThan(0);
 collectSessionChecksSlice(db);
 expect(db.prepare('SELECT * FROM memory_session_check_cites').all()).toEqual(cites);
 deleteSessionChecks(db,f.key);
 expect(p.proveRetainedSession(LineageAllowance.tool(),f.key,{access:f.access,disclosed:true})).toMatchObject({kind:'fresh',cause:'checking',reason:'session-proof-cleanup'});
 collectSessionChecksSlice(db);
 expect(db.prepare('SELECT 1 FROM memory_session_check_cites').get()).toBeUndefined();
 expect(p.proveRetainedSession(LineageAllowance.tool(),f.key,{access:f.access,disclosed:true})).toEqual({kind:'resume'});
 expect(db.prepare('SELECT cites FROM memory_session_checks').get()?.cites).toBe(cites.length);
});

it('T-G1c: disclosed without any receipt is never resumed',async()=>{
  const f=setupProofFixture(),p=await proofModule();
  expect(p.proveRetainedSession(LineageAllowance.tool(),f.key,{access:f.access,disclosed:true})).toMatchObject({kind:'fresh',reason:'no-receipts'});
});
it('T-G1d: each cited scope is checked with live access and room lineage has a non-null audience',async()=>{
  const f=setupProofFixture('room-thread',true),db=database(),scope=policy.ensureScope('room','room');
  new WritetimeFixture(db).source('fixture-source',scope).record('fixture-record',1,scope,['fixture-source']);
  await receipts(f,1);
  db.prepare("UPDATE memory_disclosures SET record_versions=?,source_versions=? WHERE rowid=(SELECT min(rowid) FROM memory_disclosures)").run(JSON.stringify([{id:'fixture-record',version:1}]),JSON.stringify([{id:'fixture-source',revision:1}]));
  const check=vi.spyOn(policy,'assertMemoryAccess'),judge=vi.spyOn(lineage,'sessionLineageBad'),p=await proofModule();
  expect(p.proveRetainedSession(LineageAllowance.tool(),f.key,{access:f.access,disclosed:true})).toEqual({kind:'resume'});
  expect(check.mock.calls.some(c=>c[0]===f.access&&c[1]===scope)).toBe(true);
  expect(judge.mock.calls.length).toBeGreaterThan(0);
  expect(judge.mock.calls.every(c=>c[4]!==null&&c[4]!==undefined)).toBe(true);
  // MAIN RULING 1115-RECALL-DESIGN-GROK: pin the P4 scope check as well as observing the real live-access calls.
  expect(readFileSync(new URL('./session-proof.ts',import.meta.url),'utf8')).toMatch(/scopes\.set\(citeKey,scope\)[\s\S]*?assertMemoryAccess\(access,scope\)/);
});
for(const kind of ['receipt','receipt-line','roots','disclosed'] as const) it(`T-G2a: held mode rejects recall carried by ${kind}`,async()=>{
  const f=setupProofFixture(),db=database(),p=await proofModule();
  if(kind==='receipt')await receipts(f,1);
  if(kind==='receipt-line') {
    db.prepare('INSERT INTO memory_session_no VALUES(?,?,?,1)').run(f.key.threadId,f.key.driverInstance,f.key.nativeSession);
    const no=new WritetimeFixture(db);no.owner(f.key.threadId,'line',2);
    db.prepare("INSERT INTO memory_receipt_lines VALUES('unbound',(SELECT no FROM memory_thread_no WHERE thread_id=?),2,1)").run(f.key.threadId);
  }
  if(kind==='roots')db.prepare("INSERT INTO memory_session_roots VALUES(?,?,?,'fixture-root')").run(f.key.threadId,f.key.driverInstance,f.key.nativeSession);
  expect(p.proveRetainedSession(LineageAllowance.tool(),f.key,{access:undefined,reader:{audience:null},disclosed:kind==='disclosed'})).toMatchObject({kind:'fresh',reason:'held-session-holds-recall'});
});
it('T-CTRL-G2b: held ordinary transcript without recall keeps its warm session',async()=>{
  const f=setupProofFixture(),p=await proofModule();
  // MAIN RULING 1115-RECALL-GROK-Q1Q2: the control models a positively fresh, undisclosed provider session.
  if(database().prepare("SELECT 1 FROM sqlite_schema WHERE name='memory_session_state'").get())database().prepare('INSERT OR REPLACE INTO memory_session_state VALUES(?,?,?,0)').run(f.key.threadId,f.key.driverInstance,f.key.nativeSession);
  expect(p.proveRetainedSession(LineageAllowance.tool(),f.key,{access:undefined,reader:{audience:null},disclosed:false})).toEqual({kind:'resume'});
});
for(const thread of ['room-thread','direct'])it(`T-G3: missing lineage refuses ${thread} even before lineage is live`,async()=>{
  const f=setupProofFixture(thread),p=await proofModule();database().exec('DELETE FROM memory_session_lineage');
  expect(p.proveRetainedSession(LineageAllowance.tool(),f.key,{access:undefined,reader:{audience:null},disclosed:false})).toMatchObject({kind:'fresh',reason:'no-session-lineage'});
});
it('T-LONG: durable steady-state cost does not grow with 300 versus 3000 receipts',async()=>{
  const p=await proofModule(),costs:number[]=[];
  for(const count of [300,3000]) {
    const f=setupProofFixture();f.key.nativeSession=`session-${count}`;
    stampFreshSession(database(),f.key.threadId,f.key.driverInstance,f.key.nativeSession);await receipts(f,count);
    expect(typeof p.seedSessionChecksSlice).toBe('function');
    for(let n=0;n<4;n++)p.seedSessionChecksSlice(f.access);
    for(let turn=0;turn<50;turn++) {
      expect(p.proveRetainedSession(LineageAllowance.tool(),f.key,{access:f.access,disclosed:true})).toEqual({kind:'resume'});
      const meter=p.sessionProofMeter();expect(meter.rows+meter.seeks).toBeLessThanOrEqual(200);
      if(turn===49)costs.push(meter.rows+meter.seeks);
    }
  }
  expect(Math.abs(costs[0]-costs[1])).toBeLessThanOrEqual(8);
});
// L07 (MAIN-RULING :19652): room-session-proof T-LONG claude/acp 3000 read 206 > 200 when one new receipt cited about 22 fixture
// references and their captured lines: the incremental proof read each cited memory_sources and memory_records row twice (once for its
// line or checkpoint kind, once more for its scope). One new receipt citing 28 records and their 28 line sources stays within the bound.
it('T-LONG-CITES: one new receipt citing 28 records and their line sources is proven incrementally within 200',async()=>{
  const f=setupProofFixture(),db=database(),p=await proofModule(),scope=policy.ensureScope('room','room'),w=new WritetimeFixture(db);
  const records:Array<{id:string;version:number}>=[],sources:Array<{id:string;revision:number}>=[];
  for(let n=0;n<28;n++){
    w.owner(f.key.threadId,`cite-line-${n}`,n+1).source(`cite-source-${n}`,scope,{thread:f.key.threadId,message:`cite-line-${n}`}).record(`cite-record-${n}`,1,scope,[`cite-source-${n}`]);
    records.push({id:`cite-record-${n}`,version:1});sources.push({id:`cite-source-${n}`,revision:1});
  }
  await receipts(f,1);
  expect(p.proveRetainedSession(LineageAllowance.tool(),f.key,{access:f.access,disclosed:true})).toEqual({kind:'resume'});
  await receipts(f,1);
  db.prepare('UPDATE memory_disclosures SET record_versions=?,source_versions=? WHERE rowid=(SELECT max(rowid) FROM memory_disclosures)').run(JSON.stringify(records),JSON.stringify(sources));
  expect(p.proveRetainedSession(LineageAllowance.tool(),f.key,{access:f.access,disclosed:true})).toEqual({kind:'resume'});
  const meter=p.sessionProofMeter();expect(meter.path).toBe('incremental');
  expect(Number(db.prepare('SELECT cites FROM memory_session_checks').get()!.cites)).toBeGreaterThanOrEqual(56);
  expect(meter.rows+meter.seeks).toBeLessThanOrEqual(200);
});
for(const change of ['forget','source','record','receipt','scope','roster','withheld','policy'] as const)it(`T-OLD-${change}: an old receipt or held line invalidates the next proof`,async()=>{
  const f=setupProofFixture(),db=database(),p=await proofModule(),scope=policy.ensureScope('room','room');
  new WritetimeFixture(db).source('old-source',scope).record('old-record',1,scope,['old-source']);
  await receipts(f,3000);
  db.prepare("UPDATE memory_disclosures SET source_versions=?,record_versions=? WHERE bundle_id=(SELECT bundle_id FROM memory_disclosures ORDER BY rowid LIMIT 1 OFFSET 5)").run(JSON.stringify([{id:'old-source',revision:1}]),JSON.stringify([{id:'old-record',version:1}]));
  expect(typeof p.seedSessionChecksSlice).toBe('function');for(let n=0;n<4;n++)p.seedSessionChecksSlice(f.access);
  expect(p.proveRetainedSession(LineageAllowance.tool(),f.key,{access:f.access,disclosed:true})).toEqual({kind:'resume'});
  if(change==='source')db.exec("UPDATE memory_sources SET state='retired' WHERE id='old-source'");
  if(change==='record')db.exec("UPDATE memory_records SET state='archived' WHERE id='old-record'");
  if(change==='receipt')db.exec("UPDATE memory_disclosures SET state='revoked' WHERE bundle_id=(SELECT bundle_id FROM memory_disclosures ORDER BY rowid LIMIT 1 OFFSET 5)");
  if(change==='forget') {new WritetimeFixture(db).denySession(f.key.threadId,'engine','session');db.exec("UPDATE memory_lineage_lsn_meta SET value=value+1 WHERE key='deny_generation'");}
  if(change==='policy')db.exec('UPDATE memory_meta SET policy_revision=policy_revision+1');
  if(change==='withheld') {
    new WritetimeFixture(db).owner(f.key.threadId,'held-line',1);
    db.exec(`UPDATE messages SET json=json_set(json,'$.withheldFromBots',json('true')) WHERE id='held-line'`);
  }
  if(change==='scope'||change==='roster') {
    db.prepare("UPDATE memory_session_checks SET footprint=json_set(footprint,'$.s',json(?)),view_id='prior-reader',view_digest='old-view'").run(JSON.stringify(['removed-scope']));
    db.exec('UPDATE memory_recall_epoch SET epoch=epoch+1');f.issue();
  }
  const result=p.proveRetainedSession(LineageAllowance.tool(),f.key,{access:change==='scope'||change==='roster'?f.issue():f.access,disclosed:true});
  expect(result.kind).toBe('fresh');expect(p.sessionProofMeter().rows+p.sessionProofMeter().seeks).toBeLessThanOrEqual(8400);
});
for(const overflow of ['new','log','footprint','allowance'] as const)it(`T-OVF-${overflow}: bounded work fails closed`,async()=>{
  const f=setupProofFixture(),p=await proofModule(),db=database();await receipts(f,1);
  expect(p.proveRetainedSession(LineageAllowance.tool(),f.key,{access:f.access,disclosed:true})).toEqual({kind:'resume'});
  if(overflow==='new')await receipts(f,65,1);
  if(overflow==='log') {expect(typeof p.seedSessionChecksSlice).toBe('function');db.exec('UPDATE memory_session_checks SET cites=1025');for(let i=0;i<5000;i++)db.prepare("INSERT INTO memory_session_change_log(id) VALUES('source:unrelated')").run();}
  if(overflow==='footprint') {db.exec(`UPDATE memory_session_checks SET footprint=json_set(footprint,'$.s','wide'),view_id='prior-reader',view_digest='old-view'`);db.exec('UPDATE memory_recall_epoch SET epoch=epoch+1');f.issue();}
  expect(p.proveRetainedSession(overflow==='allowance'?LineageAllowance.turn(0):LineageAllowance.tool(),f.key,{access:overflow==='footprint'?f.issue():f.access,disclosed:true})).toMatchObject({kind:'fresh',reason:({new:'new-receipts-overflow',log:'cite-overflow',footprint:'footprint-wide',allowance:'lineage-warming'})[overflow]});
});
// Fable rv-5c0896e1e6 M4 (house rule DATA_VERSION READS): the checkpoint write is fenced by a writer mark read before and again under the
// writer lock. A commit by another connection in between must stop the write even when a TEMP view named pragma_data_version shadows the
// table form on this connection; the mark reads PRAGMA data_version on the same connection. Control: without the foreign commit it advances.
it('T-WRITER-MARK: a foreign commit before the checkpoint write is seen through PRAGMA data_version beside a shadowing TEMP view',async()=>{
  const f=setupProofFixture('direct'),db=database(),p=await proofModule();await receipts(f,1);
  expect(p.proveRetainedSession(LineageAllowance.tool(),f.key,{access:f.access,disclosed:true})).toEqual({kind:'resume'});
  const old=db.prepare('SELECT up_to FROM memory_session_checks').get();
  await receipts(f,1);
  db.exec('CREATE TEMP VIEW pragma_data_version AS SELECT 1 AS data_version');
  const foreign=new DatabaseSync(join(DATA_DIR,'messages.db'));
  try {
    p.setSessionProofCommitFaultForTest(()=>{foreign.exec('CREATE TABLE IF NOT EXISTS fixture_foreign_commit(x);INSERT INTO fixture_foreign_commit VALUES(1)');});
    p.proveRetainedSession(LineageAllowance.tool(),f.key,{access:f.access,disclosed:true});
    p.setSessionProofCommitFaultForTest(undefined);
    expect(db.prepare('SELECT up_to FROM memory_session_checks').get()).toEqual(old);
  } finally {foreign.close();}
  expect(p.proveRetainedSession(LineageAllowance.tool(),f.key,{access:f.access,disclosed:true})).toEqual({kind:'resume'});
  expect(Number(db.prepare('SELECT up_to FROM memory_session_checks').get()!.up_to)).toBeGreaterThan(Number(old!.up_to));
});
it('T-RESTART: durable checkpoint survives connection loss and a precommit fault re-proves the old prefix',async()=>{
  const f=setupProofFixture('direct'),p=await proofModule();await receipts(f,100);
  expect(typeof p.setSessionProofCommitFaultForTest).toBe('function');
  p.seedSessionChecksSlice(f.access);
  const old=database().prepare('SELECT up_to FROM memory_session_checks').get();
  await receipts(f,1);
  p.setSessionProofCommitFaultForTest(()=>{throw new Error('fixture-proof-crash');});
  expect(()=>p.proveRetainedSession(LineageAllowance.tool(),f.key,{access:f.access,disclosed:true})).toThrow('fixture-proof-crash');
  p.setSessionProofCommitFaultForTest(undefined);
  // MAIN RULING 1115-RECALL-DESIGN-GROK: crash preserves the previously established durable prefix.
  expect(database().prepare('SELECT up_to FROM memory_session_checks').get()).toEqual(old);
  expect(p.proveRetainedSession(LineageAllowance.tool(),f.key,{access:f.access,disclosed:true})).toEqual({kind:'resume'});
  closeDatabase();const next=f.issue();
  expect(p.proveRetainedSession(LineageAllowance.tool(),f.key,{access:next,disclosed:true})).toEqual({kind:'resume'});
  expect(p.sessionProofMeter().rows+p.sessionProofMeter().seeks).toBeLessThanOrEqual(200);
});
it('T-SCAN: continuation paths use the unified proof and never invent held watermarks',()=>{
  const index=readFileSync(new URL('../index.ts',import.meta.url),'utf8'),dispatch=readFileSync(new URL('./dispatch.ts',import.meta.url),'utf8');
  expect(index).not.toMatch(/retainedSessionInvalid\(/);
  expect(dispatch.slice(dispatch.indexOf('export class MemoryDispatchReceipt'),dispatch.indexOf('const checkingReasons'))).not.toMatch(/retainedSessionInvalid\(/);
  // MAIN RULING 1115-RECALL-HELD-REPLACE: pin the retained watermark, excluding unrelated prompt-head ternaries.
  expect(index).not.toMatch(/(?:roomSessionLastLsn|sessionLastLsn)\s*=[^;]*:\s*(roomTurnLineage|turnLineage)\.turnLsn/);
  expect(index).not.toContain('AUDIENCE_SESSION_READER');
});
it('T-LONG adapter writes use the bounded proof rather than the old whole-session reader',async()=>{
 const f=setupProofFixture(),p=await proofModule();await receipts(f,3000);
 expect(typeof p.seedSessionChecksSlice).toBe('function');for(let n=0;n<4;n++)p.seedSessionChecksSlice(f.access);
 const {buildMemoryBundle}=await import('./bundle.ts');
 const {MemoryDispatchReceipt}=await import('./dispatch.ts');
 const bundle=await buildMemoryBundle('',f.access,{async search(){return {hits:[],vectorRows:0};}},{allowance:LineageAllowance.tool()});
 const receipt=new MemoryDispatchReceipt(bundle,f.access,f.key.driverInstance);
 receipt.retains(f.key.nativeSession,{access:f.access,disclosed:true});
 for(let write=0;write<3;write++) {
  expect(p.proveRetainedSession(LineageAllowance.tool(),f.key,{access:undefined,reader:{audience:null},disclosed:true}).kind).toBe('fresh');
  expect(p.sessionProofMeter().path).toBe('recall-free');
  expect(()=>receipt.assertCurrent()).not.toThrow();
  expect(p.sessionProofMeter().path).toBe('incremental');
  expect(p.sessionProofMeter().rows+p.sessionProofMeter().seeks).toBeLessThanOrEqual(200);
 }
});
it('T-CTRL-S1: a room key without any send-replay certificate is current on a legacy-empty replay file',()=>{
 const f=setupProofFixture();
 expect(lineage.sendReplaySessionCurrent(f.key.threadId,f.key.driverInstance,f.key.nativeSession)).toBe(true);
});

for (const path of ['citation', 'change log']) it.each(['array', 'empty', 'wrong id', 'wrong role', 'wrong kind', 'wrong time', 'invalid flag'])(
 `H219 ${path} refuses a malformed source (%s)`, async damage => {
  const { continuationMemoryRevoked } = await import('./disclosures.ts');
  const f = setupProofFixture('direct'), db = database(), scope = policy.ensureScope('bot', 'reader');
  new WritetimeFixture(db).owner('direct','window-line',1).source('window-source',scope,{thread:'direct',message:'window-line'});
  db.exec("UPDATE messages SET json=json_set(json,'$.kind',kind,'$.at',at) WHERE id='window-line'");
  const [bundle] = await receipts(f,1);
  db.prepare('UPDATE memory_disclosures SET source_versions=? WHERE bundle_id=?').run(JSON.stringify([{id:'window-source',revision:1}]),bundle);
  const check = () => {
    const why: { reason?: string } = {};
    const revoked = continuationMemoryRevoked(LineageAllowance.tool(), 'direct', 'engine', 'session', f.access, why);
    return [revoked, why.reason];
  };
  if (path === 'change log') {
    expect(check()).toEqual([false, undefined]);
    db.exec("UPDATE messages SET json=json_set(json,'$.withheldFromBots','checking') WHERE id='window-line'");
  }
  const damaged = db.prepare(`SELECT CASE ?
    WHEN 'array' THEN '[]' WHEN 'empty' THEN '{}'
    WHEN 'wrong id' THEN json_set(json,'$.id','other')
    WHEN 'wrong role' THEN json_set(json,'$.role','bot')
    WHEN 'wrong kind' THEN json_set(json,'$.kind','activity')
    WHEN 'wrong time' THEN json_set(json,'$.at',at+1)
    WHEN 'invalid flag' THEN json_set(json,'$.withheldFromBots',0) END AS body
    FROM messages WHERE id='window-line'`).get(damage)!.body;
  db.prepare("UPDATE messages SET json=? WHERE id='window-line'").run(damaged!);
  expect(check(), path + ' ' + damage).toEqual([true, 'cold-withhold-unproven']);
});
