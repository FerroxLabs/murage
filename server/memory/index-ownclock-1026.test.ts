// SPDX-License-Identifier: AGPL-3.0-or-later
// Witness owner: q1026-batchfix (1.0.26, round 2: Mediums 2 and 3 of 5d3557ad76). Scheduler owner: worker-controller.ts (schedule,
// pauseFloorMs, tick, bgRetryMs). Rulings: MAIN (ROUND 2 q1026-batchfix: each family gets its own retry clock).
//
// On 5d3557ad76 an owed index batch went through the background pause (bgRetryAt) whatever had set it: (row 1) the tick it ran in
// walked the checkpoint debt again, so the refused checkpoint refresh was retried at its own 500 ms back-off inside its own refusal,
// and (row 2) the index's own refusal (its receipt write) was retried at the busy step, about 4 times a second, not at its own time.
// The fixture is index-pause-1026's (capture-through-pause-1024's): the refusals are the only scripted part; the pause, the timers,
// the ticks and the batches are the controller's own, entered through wake() and the helper's answer as they are in production.
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { database, transaction } from '../database.ts';
import { ioBudget } from '../io-budget.ts';
import { captureSource } from './capture.ts';
import { captureWork } from './chunks.ts';
import { claimMemoryJob } from './jobs.ts';
import { hasPendingProjection } from './projection.ts';
import { MemoryWorkerController } from './worker-controller.ts';
import { freshDataDir, THREAD } from './testing/recall-fixture.ts';
import { storeAnchorMessage } from './testing/anchor-message.ts';
import { WritetimeFixture } from './testing/writetime-fixture.ts';

const PAUSE_MS=20_000,OTHER='thread-other',DEBT='thread-debt';
const fault=vi.hoisted(()=>({deferred:false,calls:[] as string[],receipts:false,receiptCalls:0}));
vi.mock('./consolidate.ts',async original=>{
  const actual=await original<typeof import('./consolidate.ts')>();
  const {BgDeferred}=await import('../bg-admission.ts');
  return {...actual,refreshMemoryCheckpoint:(id:string)=>{
    fault.calls.push(id);
    if(fault.deferred)throw new BgDeferred(20_000);
    return actual.refreshMemoryCheckpoint(id);
  }};
});
// the index's own refusal: the budget refuses the receipt write of the batch the helper answered
vi.mock('./recall-view-schema.ts',async original=>{
  const actual=await original<typeof import('./recall-view-schema.ts')>();
  const {BgDeferred}=await import('../bg-admission.ts');
  return {...actual,coverReceiptChanges:(...args:Parameters<typeof actual.coverReceiptChanges>)=>{
    // (the receipt write of an answered batch only: the recall applier covers receipts through the same helper)
    if(fault.receipts&&new Error().stack?.includes('worker-controller')){fault.receiptCalls++;throw new BgDeferred(20_000);}
    return actual.coverReceiptChanges(...args);
  }};
});
type Child={kill():void;on():void;send:ReturnType<typeof vi.fn>;connected:boolean};
type State={owner:string;child:Child|null;ready:boolean;started:boolean;work:NonNullable<ReturnType<typeof claimMemoryJob>>|null;bgRetryAt:number;indexing:boolean;tick(requested?:boolean):void;pendingProjection():boolean;maintain(dispatched:boolean):void;later?:(step:()=>void,delay?:number)=>void;onWorkerMessage(child:unknown,event:unknown):void};
let controller:MemoryWorkerController,state:State;
beforeEach(()=>{
  freshDataDir('active');new WritetimeFixture(database()).cert(true).ready(THREAD,true).ready(DEBT,true).ready(OTHER,true);
  database().exec("UPDATE memory_scopes SET audience='[]' WHERE id IN ('s-room','s-bot','s-other','s-project')");
  fault.deferred=false;fault.calls=[];fault.receipts=false;fault.receiptCalls=0;ioBudget.setIsIdle(()=>false);
  controller=new MemoryWorkerController();state=controller as unknown as State;
  state.child={kill(){},on(){},send:vi.fn(()=>true),connected:true};state.ready=true;
  vi.spyOn(state,'pendingProjection').mockReturnValue(false);vi.spyOn(state,'maintain').mockImplementation(()=>{});
  vi.spyOn(controller,'requestCheckpoint').mockReturnValue(new Promise<boolean>(()=>{}));
});
afterEach(async()=>{state.child=null;state.work=null;await controller.stop();vi.restoreAllMocks();ioBudget.setIsIdle(()=>false);});

const settle=(ms:number)=>new Promise(resolve=>setTimeout(resolve,ms));
const owed=()=>Number(database().prepare("SELECT count(*) n FROM memory_scope_bindings WHERE subject_type='system' AND subject_id='checkpoint-pending'").get()!.n);
const pauseLeft=()=>state.bgRetryAt-performance.now();
/** One published capture on each of two threads: two checkpoint refreshes are owed and their records owe the index. */
function publishOwed(){
  const pending:Array<()=>void>=[];state.later=step=>{pending.push(step);};
  transaction(()=>{for(let i=0;i<2;i++){
    const text='Fixture evidence is recorded.';
    const thread=i?DEBT:THREAD;
    storeAnchorMessage(database(),thread,`message-${i}`,text);
    captureSource(database(),{id:`source-${i}`,threadId:thread,messageId:`message-${i}`,kind:'text',speaker:'owner',outcome:'recorded',text});
    const work=claimMemoryJob(state.owner)!;expect(work,'fixture claim').toBeTruthy();state.work=work;
    state.onWorkerMessage(state.child,{type:'result',result:captureWork(work)});
    const steps=pending.splice(0);expect(steps.length,'fixture publication step').toBeGreaterThan(0);steps[0]();pending.length=0;
  }});
  delete state.later;state.work=null;
  expect(owed(),'fixture: two checkpoint refreshes are owed').toBe(2);
}
type IndexSend={type:'index';requestId:string;records:Array<{id:string;version:number;deleted:boolean}>};
const indexBatches=()=>state.child!.send.mock.calls.map(call=>call[0] as IndexSend).filter(message=>message.type==='index');

it('row 1 (:1322): the tick an owed index batch runs in inside a refused checkpoint refresh\'s pause does not retry that refresh',async()=>{
  // the refused checkpoint refresh sets the pause on the controller's own tick
  fault.deferred=true;publishOwed();state.started=true;
  expect(state.bgRetryAt,'fixture: no pause before the first tick').toBe(0);
  controller.wake();
  await vi.waitFor(()=>expect(pauseLeft(),'fixture: the refused refresh set the background pause').toBeGreaterThan(PAUSE_MS/2),{timeout:5_000,interval:20});
  await settle(700);
  const refusals=fault.calls.length;
  expect(refusals,'fixture: the refresh was refused').toBeGreaterThan(0);
  vi.mocked(state.pendingProjection).mockRestore();
  expect(hasPendingProjection(database()),'fixture: index work is owed').toBe(true);
  controller.wake();
  await settle(1_500);
  expect(indexBatches().length,'fixture: the owed index batch went through the pause (H1)').toBeGreaterThan(0);
  expect(fault.calls.length,'the refused checkpoint refresh is not retried before its own refusal time').toBe(refusals);
});

it('row 2 (:1007, :2369): a refused index receipt write is tried again at its own refusal time, not at the busy step',async()=>{
  fault.deferred=true;publishOwed();fault.deferred=false;
  vi.mocked(state.pendingProjection).mockRestore();
  expect(hasPendingProjection(database()),'fixture: index work is owed').toBe(true);
  state.started=true;controller.wake();
  await vi.waitFor(()=>expect(indexBatches().length,'fixture: the first batch is sent').toBe(1),{timeout:5_000,interval:20});
  // the helper answers; the budget refuses the receipt write for 20 s
  fault.receipts=true;
  const batch=indexBatches()[0]!;
  state.onWorkerMessage(state.child,{type:'index-result',requestId:batch.requestId,embeddingStatus:'indexed',records:batch.records.map(r=>({id:r.id,version:r.version,deleted:r.deleted}))});
  await vi.waitFor(()=>expect(fault.receiptCalls,'fixture: the receipt write was refused').toBeGreaterThan(0),{timeout:5_000,interval:20});
  controller.wake();
  await settle(1_500);
  expect(state.indexing,'the refused batch is still out (its receipts are owed)').toBe(true);
  expect(indexBatches().length,'no second batch goes meanwhile').toBe(1);
  expect(fault.receiptCalls,'the refused receipt write is not asked again before its own refusal time').toBe(1);
});
