// Owners: q1026-memperf3 owns these witnesses; recall-s1s2g owns proof production (session-proof.ts).
// DESIGN-SESSPROOF-1026: the retained-session proof reads a cited record's derivation chain and the distinct sources of the
// chain's evidence (session-proof.ts, the CITE_CHAIN statement). Each call must SEEK memory_evidence by its primary key from the
// chain, never walk the whole memory_evidence index once per cited record (2.2 to 2.7 s per resumed turn at 496k rows).
// node:sqlite has no per-statement step counter, so the work witness is the executed statement's own EXPLAIN QUERY PLAN on the
// same connection. Every decision row asserts the same answer and reason as before the change.
import { mkdirSync } from 'node:fs';
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { removeTempDirSync } from '../testing/cleanup.ts';
import { DATA_DIR } from '../config.ts';
import { closeDatabase, database } from '../database.ts';
import * as policy from './policy.ts';
import { LineageAllowance } from './lineage-allowance.ts';
import { WritetimeFixture } from './testing/writetime-fixture.ts';
import { EVIDENCE_VERSION } from './schema.ts';
import { proofModule, setupProofFixture, receipts } from './session-proof-fixture.ts';
import { forgetMemory } from './forget.ts';
import { ownerMemoryTicket } from './authority.ts';
import { commitRevoke } from './revoke-commit.ts';
import { downgradeMemorySchema, migrateMemorySchema } from './schema.ts';
import { resetSessionHolds } from './disclosures.ts';
import { stampFreshSession } from './testing/writetime-fixture.ts';

beforeEach(()=>{closeDatabase();removeTempDirSync(DATA_DIR);mkdirSync(DATA_DIR,{recursive:true});});
afterEach(async()=>{const p=await proofModule();p.setSessionProofCommitFaultForTest?.(undefined);vi.restoreAllMocks();closeDatabase();});

type Db=ReturnType<typeof database>;
const OK={seek:true,scan:[] as string[]};
// the executed chain statements (recorded from the proof's own prepare calls) and the plan of one of them
function recorder(db:Db) {
 const seen:string[]=[];const prepare=db.prepare.bind(db);
 vi.spyOn(db,'prepare').mockImplementation(((sql:string)=>{seen.push(sql);return prepare(sql);}) as typeof db.prepare);
 return {chain:()=>seen.filter(sql=>/AS own FROM (chain c|memory_evidence e)/.test(sql)),clear:()=>{seen.length=0;}};
}
function work(db:Db,sql:string) {
 const detail=(db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as Array<{detail:unknown}>).map(row=>String(row.detail));
 return {seek:detail.some(line=>/^SEARCH e USING .*\(record_id=\? AND record_version=\?\)/.test(line)),scan:detail.filter(line=>/^SCAN e\b/.test(line))};
}
// one bot, one retained session, a receipt citing k=3 records: 'child' derived from 'parent' (each resting on a line of its own),
// 'r2' and 'r3' on a non-message source; plus n unrelated records with evidence rows
async function setup(n:number) {
 const f=setupProofFixture('direct'),p=await proofModule(),db=database(),scope=policy.ensureScope('bot','reader');
 db.exec(EVIDENCE_VERSION.sql);
 const w=new WritetimeFixture(db).owner('older','parent-line',2).owner('older','child-line',3)
  .source('parent-src',scope,{thread:'older',message:'parent-line'}).source('child-src',scope,{thread:'older',message:'child-line'}).source('plain-src',scope)
  .record('parent',1,scope,['parent-src']).record('child',1,scope,['child-src']).derive('parent',1,'child',1)
  .record('r2',1,scope,['plain-src']).record('r3',1,scope,['plain-src']);
 for(let i=0;i<n;i++)w.source(`u-src-${i}`,scope).record(`u-rec-${i}`,1,scope,[`u-src-${i}`]);
 const cite=async(records:Array<{id:string;version:number}>)=>{const [bundle]=await receipts(f,1);db.prepare("UPDATE memory_disclosures SET record_versions=?,source_versions='[]' WHERE bundle_id=?").run(JSON.stringify(records),bundle);return bundle;};
 const prove=()=>p.proveRetainedSession(LineageAllowance.tool(),f.key,{access:f.access,disclosed:true});
 const withhold=(id:string)=>db.exec(`UPDATE messages SET json=json_set(json,'$.withheldFromBots',json('true')) WHERE id='${id}'`);
 const K3=[{id:'child',version:1},{id:'r2',version:1},{id:'r3',version:1}];
 return {f,p,db,scope,w,cite,prove,withhold,K3};
}
// every Forget row: the owner's own Forget (forget.ts, the call POST /api/memory/action makes), then the next proof is FRESH
const forget=(target:{kind:'record'|'source';id:string})=>forgetMemory(ownerMemoryTicket(),target);
// a store 1.0.25 could have written: every record carries an assertion kind its validator accepts (the fixture default does not)
const realAssertions=(db:Db)=>db.exec("UPDATE memory_records SET assertion='owner-statement'");
function seeks(db:Db,calls:string[],max:number) {
 expect(calls.length).toBeLessThanOrEqual(max);
 for(const sql of calls)expect(work(db,sql),sql).toEqual(OK);
}

describe.each([10,1000])('retained-session proof at N=%i unrelated records',n=>{
 it('W1 warm hit: a current checkpoint with no receipt since runs no chain read',async()=>{
  const s=await setup(n);await s.cite(s.K3);
  expect(s.prove()).toEqual({kind:'resume'});
  const rec=recorder(s.db);
  expect(s.prove()).toEqual({kind:'resume'});
  expect(rec.chain()).toHaveLength(0);
 });
 it('W2 miss: a new receipt citing 3 records resumes after 3 chain reads, each a primary-key seek',async()=>{
  const s=await setup(n);await s.cite(s.K3);
  const rec=recorder(s.db);
  expect(s.prove()).toEqual({kind:'resume'});
  const calls=rec.chain();
  expect(calls).toHaveLength(3);
  for(const sql of calls)expect(work(s.db,sql),sql).toEqual(OK);
 });
 it('W3 cold: with no checkpoint row the proof answers as before and every chain read seeks',async()=>{
  const s=await setup(n);await s.cite(s.K3);
  s.db.exec('DELETE FROM memory_session_checks');
  const rec=recorder(s.db);
  const cold=s.prove();
  expect(cold.kind).toBe('fresh');
  const calls=rec.chain();
  expect(new Set(calls).size).toBeGreaterThan(0);
  for(const sql of calls)expect(work(s.db,sql),sql).toEqual(OK);
 });
 it('W4 a proof that dies before its checkpoint write is repeated on the next turn, again as seeks',async()=>{
  const s=await setup(n);await s.cite(s.K3);
  s.p.setSessionProofCommitFaultForTest(()=>{throw new Error('fixture-crash-before-checkpoint');});
  expect(()=>s.prove()).toThrow('fixture-crash-before-checkpoint');
  s.p.setSessionProofCommitFaultForTest(undefined);
  expect(Number(s.db.prepare('SELECT up_to FROM memory_session_checks').get()!.up_to)).toBe(0);
  const rec=recorder(s.db);
  expect(s.prove()).toEqual({kind:'resume'});
  const calls=rec.chain();
  expect(calls).toHaveLength(3);
  for(const sql of calls)expect(work(s.db,sql),sql).toEqual(OK);
 });
 it('W5e the line only the parent record rests on is withheld (no Forget, no epoch move): the session starts fresh',async()=>{
  const s=await setup(n);await s.cite(s.K3);
  expect(s.prove()).toEqual({kind:'resume'});
  s.withhold('parent-line');
  expect(s.prove()).toEqual({kind:'fresh',reason:'changed:line',cause:'denied'});
 });
 it('W5f a cited checkpoint derived from a parent that shares its withheld source is judged on that line (own is min(own))',async()=>{
  const s=await setup(n);
  s.w.owner('older','shared-line',4).source('shared-src',s.scope,{thread:'older',message:'shared-line'})
   .record('cp-parent',1,s.scope,['shared-src']).record('cp',1,s.scope,['shared-src']).derive('cp-parent',1,'cp',1);
  s.db.prepare("UPDATE memory_records SET kind='checkpoint' WHERE id='cp'").run();
  await s.cite([{id:'cp',version:1}]);
  expect(s.prove()).toEqual({kind:'resume'});
  s.withhold('shared-line');
  expect(s.prove()).toEqual({kind:'fresh',reason:'changed:line',cause:'denied'});
 });
 it('W5a the owner forgets a cited record between turns: the session starts fresh',async()=>{
  const s=await setup(n);await s.cite(s.K3);
  expect(s.prove()).toEqual({kind:'resume'});
  forget({kind:'record',id:'child'});
  const rec=recorder(s.db);
  expect(s.prove()).toMatchObject({kind:'fresh'});
  seeks(s.db,rec.chain(),3);
 });
 it('W5b the owner forgets the line a cited record rests on: the session starts fresh',async()=>{
  const s=await setup(n);await s.cite(s.K3);
  expect(s.prove()).toEqual({kind:'resume'});
  forget({kind:'source',id:'child-src'});
  const rec=recorder(s.db);
  expect(s.prove()).toMatchObject({kind:'fresh'});
  seeks(s.db,rec.chain(),3);
 });
 it('W5c the owner forgets the line only the parent of a cited record rests on: the session starts fresh',async()=>{
  const s=await setup(n);await s.cite(s.K3);
  expect(s.prove()).toEqual({kind:'resume'});
  forget({kind:'source',id:'parent-src'});
  const rec=recorder(s.db);
  expect(s.prove()).toMatchObject({kind:'fresh'});
  seeks(s.db,rec.chain(),3);
 });
 it('W5d the owner forgets while the session holds a receipt newer than its checkpoint: the session starts fresh',async()=>{
  const s=await setup(n);await s.cite(s.K3);
  forget({kind:'source',id:'parent-src'});
  const rec=recorder(s.db);
  expect(s.prove()).toMatchObject({kind:'fresh'});
  seeks(s.db,rec.chain(),3);
 });
 it.each(['child-line','parent-line'])('W6 the owner edits %s (a cited record or its parent rests on it): the answer is the same as before the change',async line=>{
  const s=await setup(n);await s.cite(s.K3);
  expect(s.prove()).toEqual({kind:'resume'});
  commitRevoke(s.db,{kind:'line',threadId:'older',messageIds:[line],cause:'edit'},{inline:false});
  const rec=recorder(s.db);
  // an edit retires the line through the revocation job, not as a withhold the proof reads: the session resumes, as before the change
  expect(s.prove()).toEqual({kind:'resume'});
  seeks(s.db,rec.chain(),3);
 });
 it('W7 after a restart a receipt newer than the checkpoint is proved by seeks; a Forget after the restart still starts fresh',async()=>{
  const s=await setup(n);await s.cite(s.K3);
  // the server stops: the connection closes and in-memory holds go; it starts again on the same store
  closeDatabase();resetSessionHolds();
  // on boot the server applies the roster again and the reader's access is issued again (policy.reconcileMemoryRoster)
  const db=database();policy.reconcileMemoryRoster(s.f.roster);s.f.access=s.f.issue();
  const rec=recorder(db);
  expect(s.prove()).toEqual({kind:'resume'});
  const calls=rec.chain();
  expect(calls).toHaveLength(3);
  for(const sql of calls)expect(work(db,sql),sql).toEqual(OK);
  forget({kind:'source',id:'parent-src'});
  expect(s.prove()).toMatchObject({kind:'fresh'});
 });
 it('W8a a session retained on a store stepped back to 1.0.25 (v15) and upgraded again answers as before the change',async()=>{
  const s=await setup(n);await s.cite(s.K3);
  expect(s.prove()).toEqual({kind:'resume'});
  realAssertions(s.db);downgradeMemorySchema(s.db,15);migrateMemorySchema(s.db,'active');
  expect(s.prove()).toEqual({kind:'resume'});
 });
 it('W8b on a store upgraded from 1.0.25 (v15), a new session\'s second turn is proved by seeks',async()=>{
  const s=await setup(n);
  realAssertions(s.db);downgradeMemorySchema(s.db,15);migrateMemorySchema(s.db,'active');
  s.f.key.nativeSession+='-tip';stampFreshSession(s.db,s.f.key.threadId,s.f.key.driverInstance,s.f.key.nativeSession);
  await s.cite(s.K3);
  const rec=recorder(s.db);
  expect(s.prove()).toEqual({kind:'resume'});
  const calls=rec.chain();
  expect(calls).toHaveLength(3);
  for(const sql of calls)expect(work(s.db,sql),sql).toEqual(OK);
 });
 it('W8 the change adds no schema object on memory_evidence',async()=>{
  const s=await setup(n);
  const schema=()=>s.db.prepare("SELECT type,name,sql FROM sqlite_schema WHERE tbl_name='memory_evidence' ORDER BY name").all();
  const before=schema();await s.cite(s.K3);
  expect(s.prove()).toEqual({kind:'resume'});
  expect(schema()).toEqual(before);
 });
 it('W9 with planner statistics present (ANALYZE) the chain read still seeks',async()=>{
  const s=await setup(n);await s.cite(s.K3);
  s.db.exec('ANALYZE');
  const rec=recorder(s.db);
  expect(s.prove()).toEqual({kind:'resume'});
  const calls=rec.chain();
  expect(calls).toHaveLength(3);
  for(const sql of calls)expect(work(s.db,sql),sql).toEqual(OK);
 });
 it('W10 the chain read returns its sources in ascending source id, and the first failing one decides',async()=>{
  const s=await setup(n);
  // evidence of the parent of the cited record, written out of id order; a-src names a thread but no line (unprovable). On a new
  // receipt the receipt's record check already refuses withheld or checking lines, so a line-level fault this read alone decides is
  // the unprovable source; the order rule itself is asserted on the executed statement's rows.
  s.w.owner('older','m-line',5).source('z-src',s.scope).source('m-src',s.scope,{thread:'older',message:'m-line'}).source('a-src',s.scope,{thread:'older'})
   .record('two-parent',1,s.scope,['z-src','m-src','a-src']).record('two',1,s.scope,['plain-src']).derive('two-parent',1,'two',1);
  await s.cite([{id:'two',version:1}]);
  const rec=recorder(s.db);
  expect(s.prove()).toEqual({kind:'fresh',reason:'cold-withhold-unproven',cause:'no-proof'});
  const [sql]=rec.chain();
  const rows=(s.db.prepare(sql).all('two',1) as Array<{source_id:unknown}>).map(row=>String(row.source_id));
  expect(rows).toEqual(['a-src','m-src','plain-src','z-src']);
 });
 it('W11a a record on 1025 distinct sources is refused as overflow',async()=>{
  const s=await setup(n);
  s.w.record('wide',1,s.scope);const evidence=s.db.prepare("INSERT INTO memory_evidence VALUES('wide',1,?,1,0,3)");
  for(let i=0;i<1025;i++){s.w.source(`wide-src-${i}`,s.scope);evidence.run(`wide-src-${i}`);}
  await s.cite([{id:'wide',version:1}]);
  expect(s.prove()).toEqual({kind:'fresh',reason:'receipt-cite-overflow',cause:'overflow'});
 });
 it('W11b a chain of 65 records is never resumed',async()=>{
  const t=await setup(n);
  for(let i=0;i<65;i++){t.w.record(`link-${i}`,1,t.scope,['plain-src']);if(i)t.w.derive(`link-${i-1}`,1,`link-${i}`,1);}
  await t.cite([{id:'link-64',version:1}]);
  // an earlier record check already refuses a chain this deep (MEMORY_EVIDENCE_UNAVAILABLE), before the chain read: fresh either way
  expect(t.prove()).toMatchObject({kind:'fresh'});
 });
});
