// SPDX-License-Identifier: AGPL-3.0-or-later
// Durable publication owner: recall-fix-j; retry/scheduling consumer owner: recall-prod-x3.
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { closeDatabase, database, holdSearchIndexUntil, transaction } from '../database.ts';
import { ioBudget } from '../io-budget.ts';
import { ownerFirst } from '../owner-first.ts';
import { checkpointCeiling } from '../io-meter.ts';
import { walIndexReader } from '../io-written.ts';
import * as walMaintenance from '../wal-maintenance.ts';
import { captureSource } from './capture.ts';
import { captureWork } from './chunks.ts';
import { claimMemoryJob, publishMemoryWork } from './jobs.ts';
import { MemoryWorkerController } from './worker-controller.ts';
import { freshDataDir, THREAD } from './testing/recall-fixture.ts';
import { storeAnchorMessage } from './testing/anchor-message.ts';
import { WritetimeFixture } from './testing/writetime-fixture.ts';

const fault=vi.hoisted(()=>({checking:false,checkingJobs:new Set<string>(),deferred:false,calls:[] as string[]}));
vi.mock('./consolidate.ts',async original=>{
  const actual=await original<typeof import('./consolidate.ts')>();
  const {BgDeferred}=await import('../bg-admission.ts');
  return {...actual,refreshMemoryCheckpoint:(id:string)=>{
    fault.calls.push(id);
    if(fault.deferred)throw new BgDeferred(3000);
    if(fault.checking||fault.checkingJobs.has(id))return {status:'deferred' as const,reason:'evidence-checking'};
    return actual.refreshMemoryCheckpoint(id);
  }};
});
type State={owner:string;child:unknown;ready:boolean;started:boolean;work:NonNullable<ReturnType<typeof claimMemoryJob>>|null;nextEligibleWorkAt:number;bgRetryAt:number;heldCompletions:Set<string>;tick():void;recoverCheckpoints():void;pendingProjection():boolean;maintain(dispatched:boolean):void;later(step:()=>void,delay?:number):void;onWorkerMessage(child:unknown,event:unknown):void};
let controller:MemoryWorkerController,state:State,pending:Array<{step:()=>void;delay:number}>;
function setupController(){
  controller=new MemoryWorkerController();state=controller as unknown as State;
  state.child={kill(){},on(){},send(){}};state.ready=true;
  vi.spyOn(state,'pendingProjection').mockReturnValue(false);vi.spyOn(state,'maintain').mockImplementation(()=>{});
  pending=[];state.later=(step,delay=0)=>{pending.push({step,delay});};
}
beforeEach(()=>{
  freshDataDir('active');new WritetimeFixture(database()).cert(true).ready(THREAD,true);
  database().exec("UPDATE memory_scopes SET audience='[]' WHERE id IN ('s-room','s-bot','s-other','s-project')");
  fault.checking=false;fault.checkingJobs.clear();fault.deferred=false;fault.calls=[];
  setupController();
  vi.useFakeTimers({toFake:['setTimeout','clearTimeout','setInterval','clearInterval']});
});
afterEach(async()=>{state.child=null;state.work=null;await controller.stop();vi.useRealTimers();vi.restoreAllMocks();});
function publish(n:number,threadFor:(i:number)=>string=()=>THREAD,throughController=false){
  const ids:string[]=[];
  transaction(()=>{for(let i=0;i<n;i++){
    const id=`source-${i}`,message=`message-${i}`,text='Fixture evidence is recorded.',thread=threadFor(i);
    if(thread!==THREAD)new WritetimeFixture(database()).ready(thread,true);
    storeAnchorMessage(database(),thread,message,text);
    captureSource(database(),{id,threadId:thread,messageId:message,kind:'text',speaker:'owner',outcome:'recorded',text});
    const work=claimMemoryJob(state.owner)!;expect(work).toBeTruthy();
    const result=captureWork(work);
    if(throughController){
      state.work=work;
      state.onWorkerMessage(state.child,{type:'result',result});
      expect(pending).toHaveLength(1);pending.shift()!.step();
    }else publishMemoryWork(work,state.owner,result);
    ids.push(work.id);
  }});
  return ids;
}
function tick(){state.nextEligibleWorkAt=0;ioBudget.withSource('memory-worker',()=>state.tick());}
const owed=()=>Number(database().prepare("SELECT count(*) n FROM memory_scope_bindings WHERE subject_type='system' AND subject_id='checkpoint-pending'").get()!.n);

it.each([1,16,256])('%i capture completions under persistent checking retain one continuation and refresh at most two jobs per tick',n=>{
  fault.checking=true;state.started=true;
  const wake=vi.spyOn(controller,'wake');
  const [first]=publish(n,()=>THREAD,true);expect(wake).toHaveBeenCalledTimes(n);
  // dbb1c1ef56, memv2 E3: one thread's captures share their first durable debt marker.
  expect(owed()).toBe(1);expect(pending).toHaveLength(0);
  expect(fault.calls).toEqual(Array(n).fill(first));
  const continuation=Reflect.get(controller,'captureOwedTimer');
  expect(continuation).toBeTruthy();
  expect(Reflect.get(controller,'captureOwedCheckpoints').size).toBe(Math.min(n,16));
  for(let i=0;i<3;i++){
    const before=fault.calls.length;tick();
    expect(fault.calls.length-before).toBeLessThanOrEqual(2);
    expect(Reflect.get(controller,'captureOwedTimer')).toBe(continuation);
    expect(owed()).toBe(1);
  }
});
it.each([1,16,256])('restart with %i owed captures drains only through bounded durable driver pages',async n=>{
  let clock=Math.floor(Date.now()/60_000)*60_000+1000;
  vi.spyOn(Date,'now').mockImplementation(()=>clock);
  vi.spyOn(performance,'now').mockImplementation(()=>clock);
  const ids=publish(n);expect(pending).toHaveLength(0);expect(fault.calls).toHaveLength(0);
  state.child=null;closeDatabase();
  vi.useRealTimers();
  expect(await walMaintenance.stopWalMaintenance()).toBe(true);
  setupController();
  const completed=vi.spyOn(controller,'completedSource').mockImplementation(()=>{});
  // This fixture supplies the admitted copy itself. An unrelated SQLite reader can make PASSIVE copy only a prefix.
  holdSearchIndexUntil(new Promise<void>(()=>{}));
  const copyWorker=vi.spyOn(walMaintenance,'startWalMaintenance').mockImplementationOnce(()=>{});
  let db:ReturnType<typeof database>;
  try{db=database();}
  finally{copyWorker.mockRestore();holdSearchIndexUntil(null);}
  expect(walMaintenance.walMaintenanceCounters(), 'the paging fixture owns its admitted copies').toBeNull();
  const file=String(db.prepare('PRAGMA database_list').get()!.file),read=walIndexReader(file);
  try{
    for(let i=0;owed()&&i<=Math.ceil(n/2)+2;i++){
      // Each page gets a later real-size admission window; neither the budget nor checkpoint construction is mocked.
      clock+=60_000;
      const before=fault.calls.length;tick();expect(fault.calls.length-before).toBeLessThanOrEqual(2);
      // A real admitted copy clears this page's WAL debt before the fixture advances its clock again.
      const mark=read()!;
      const copied=ioBudget.foregroundCopy(checkpointCeiling(mark.mxFrame-mark.nBackfill),()=>db.prepare('PRAGMA wal_checkpoint(PASSIVE)').get())!;
      expect(copied).toBeTruthy();expect(copied.checkpointed).toBe(copied.log);
      ioBudget.backfilled({salt:mark.salt,frame:Number(copied.checkpointed),complete:true});
    }
    expect(owed()).toBe(0);
    expect(fault.calls[0]).toBe(ids[0]);
    expect(fault.calls.length).toBeLessThanOrEqual(n+2);
    expect(completed.mock.calls.map(([id])=>id).sort()).toEqual([...ids].sort());
    expect(db.prepare("SELECT count(*) n FROM memory_scope_bindings WHERE subject_id='checkpoint-disposition'").get()!.n).toBe(0);
    expect(db.prepare("SELECT count(*) n FROM memory_checkpoint_heads h JOIN memory_records r ON r.id=h.record_id AND r.version=h.record_version WHERE r.state='active' AND r.kind='checkpoint'").get()!.n).toBe(1);
    expect(db.prepare('SELECT count(*) n FROM memory_checkpoint_publications').get()!.n).toBe(n);
    expect(db.prepare("SELECT count(*) n FROM memory_sources WHERE kind='text' AND state='active'").get()!.n).toBe(n);
    expect(pending).toHaveLength(0);
  }finally{closeDatabase();read.close();}
},120_000);
// The minute-ledger checkpoint request retired with b15fd9d34f. A refused refresh now keeps the durable marker for the next recovery page.
it.each([1,16,256])('a refused recovery grant keeps %i capture debts for the next bounded page',n=>{
  // q1026-batchfix e8cb876c34 design (worker-controller.ts bgRetryAt doc: "the checkpoint debt walk on checkpointRetryAt"): the walk waits for its
  // own refusal's time, then the next page retries the kept debts.
  let clock=performance.now();
  vi.spyOn(performance,'now').mockImplementation(()=>clock);
  publish(n,i=>i===n-1?'debt-other':THREAD);fault.deferred=true;
  state.started=true;
  const markers=n===1?1:2;
  tick();
  expect(fault.calls).toHaveLength(1);
  expect(owed()).toBe(markers);
  expect(database().prepare('SELECT count(*) n FROM memory_checkpoint_publications').get()!.n).toBe(0);
  expect(pending).toHaveLength(0);
  fault.deferred=false;
  // Before the refusal's time the walk is not tried again (not on the pages that drain it below either), and the debts stay.
  for(let page=0;page<2;page++){tick();expect(fault.calls).toHaveLength(1);}
  expect(owed()).toBe(markers);
  clock+=60_000;
  // With the only marker already visited, the next page reaches the end and rewinds before retrying it.
  for(let page=0;page<2&&owed()===markers;page++){
    const before=fault.calls.length;
    tick();
    expect(fault.calls.length-before).toBeLessThanOrEqual(2);
  }
  expect(owed()).toBeLessThan(markers);
});
it('held completions coalesce by job and drain only one two-job page on each tick',()=>{
  const completed=vi.spyOn(controller,'completedSource').mockImplementation(()=>{});
  expect(state.heldCompletions).toBeInstanceOf(Set);
  for(let i=0;i<16;i++){state.heldCompletions.add(`job-${i}`);state.heldCompletions.add(`job-${i}`);}
  state.started=true;
  for(let i=0;i<8;i++){tick();expect(completed).toHaveBeenCalledTimes((i+1)*2);}
  expect(state.heldCompletions.size).toBe(0);
});

it.each([1,16,256])('a starting prompt bypasses %i older debts only through one bounded driver page',n=>{
  const ids=publish(n,i=>i===n-1?THREAD:'older-debt'),latest=ids.at(-1)!;
  const release=ownerFirst.beginStart(THREAD);
  try{
    state.started=true;tick();
    expect(fault.calls).toEqual([latest]);
    expect(database().prepare('SELECT job_id FROM memory_checkpoint_publications').all()).toEqual([{job_id:latest}]);
    expect(owed()).toBe(n===1?0:1);
    expect(state.heldCompletions.has(latest)).toBe(true);
    expect(pending).toHaveLength(0);
    expect(vi.getTimerCount()).toBeLessThanOrEqual(1);
  }finally{release();}
});

it('three simultaneous starting prompts each publish through bounded point pages',()=>{
  const threads=['starting-0','starting-1','starting-2'],ids=publish(3,i=>threads[i]!);
  const releases=threads.map(thread=>ownerFirst.beginStart(thread));
  try{
    state.started=true;tick();
    expect(fault.calls).toEqual(ids.slice(0,2));expect(owed()).toBe(1);
    tick();
    expect(fault.calls).toEqual(ids);expect(owed()).toBe(0);
    expect(database().prepare('SELECT count(*) n FROM memory_checkpoint_publications').get()!.n).toBe(3);
  }finally{for(const release of releases)release();}
});
it('checking starting prompts cannot starve a third admitted starting checkpoint',()=>{
  const threads=['checking-0','checking-1','checking-2'],ids=publish(3,i=>threads[i]!);
  const releases=threads.map(thread=>ownerFirst.beginStart(thread));
  fault.checkingJobs=new Set(ids.slice(0,2));
  try{
    state.started=true;tick();expect(fault.calls).toEqual(ids.slice(0,2));expect(owed()).toBe(3);
    const before=fault.calls.length;tick();
    expect(fault.calls.length-before).toBeLessThanOrEqual(2);
    expect(fault.calls.slice(before)).toContain(ids[2]);expect(owed()).toBe(2);
    expect(database().prepare('SELECT job_id FROM memory_checkpoint_publications').all()).toEqual([{job_id:ids[2]}]);
  }finally{for(const release of releases)release();}
});
