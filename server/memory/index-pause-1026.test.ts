// SPDX-License-Identifier: AGPL-3.0-or-later
// Witness owner: q1026-batchfix (1.0.26, BLOCKAUDIT-1216 row 4: q1025-batch 60e8a21b72 H1). Scheduler owner: worker-controller.ts
// (schedule, wake, indexParked). Rulings: MAIN (DELETE PACING :19285(1)).
//
// The background pause (bgRetryAt) is the refusal time of ONE background step. On 8a2a1c3b98 schedule() floored every timer at it and wake()
// waited for it, so an owed index batch sat behind another family's refusal (here the checkpoint refresh the budget refuses), and a
// refusal renewed at each try kept it there. The fixture is capture-through-pause-1024's: the refusal is the only scripted part; the pause,
// the timers, the ticks and the index batch are the controller's own, entered through wake() as an arrival enters them.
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
const fault=vi.hoisted(()=>({deferred:false,calls:[] as string[]}));
vi.mock('./consolidate.ts',async original=>{
  const actual=await original<typeof import('./consolidate.ts')>();
  const {BgDeferred}=await import('../bg-admission.ts');
  return {...actual,refreshMemoryCheckpoint:(id:string)=>{
    fault.calls.push(id);
    if(fault.deferred)throw new BgDeferred(20_000);
    return actual.refreshMemoryCheckpoint(id);
  }};
});
type State={owner:string;child:{kill():void;on():void;send:ReturnType<typeof vi.fn>;connected:boolean}|null;ready:boolean;started:boolean;work:NonNullable<ReturnType<typeof claimMemoryJob>>|null;bgRetryAt:number;tick(requested?:boolean):void;pendingProjection():boolean;maintain(dispatched:boolean):void;later?:(step:()=>void,delay?:number)=>void;onWorkerMessage(child:unknown,event:unknown):void};
let controller:MemoryWorkerController,state:State;
beforeEach(()=>{
  freshDataDir('active');new WritetimeFixture(database()).cert(true).ready(THREAD,true).ready(DEBT,true).ready(OTHER,true);
  database().exec("UPDATE memory_scopes SET audience='[]' WHERE id IN ('s-room','s-bot','s-other','s-project')");
  fault.deferred=false;fault.calls=[];ioBudget.setIsIdle(()=>false);
  controller=new MemoryWorkerController();state=controller as unknown as State;
  state.child={kill(){},on(){},send:vi.fn(()=>true),connected:true};state.ready=true;
  vi.spyOn(state,'pendingProjection').mockReturnValue(false);vi.spyOn(state,'maintain').mockImplementation(()=>{});
  vi.spyOn(controller,'requestCheckpoint').mockReturnValue(new Promise<boolean>(()=>{}));
});
afterEach(async()=>{state.child=null;state.work=null;await controller.stop();vi.restoreAllMocks();ioBudget.setIsIdle(()=>false);});

const settle=(ms:number)=>new Promise(resolve=>setTimeout(resolve,ms));
const owed=()=>Number(database().prepare("SELECT count(*) n FROM memory_scope_bindings WHERE subject_type='system' AND subject_id='checkpoint-pending'").get()!.n);
const pauseLeft=()=>state.bgRetryAt-performance.now();
/** One published capture on each of two threads: two checkpoint refreshes are owed (the refused refresh's debt; two, so a tick that walked the
 *  debt again inside the pause would reach the second one and be seen). */
function publishOwed(){
  const pending:Array<()=>void>=[];state.later=step=>{pending.push(step);};
  transaction(()=>{for(let i=0;i<2;i++){
    const text='Fixture evidence is recorded.';
    const thread=i?DEBT:THREAD;
    storeAnchorMessage(database(),thread,`message-${i}`,text);
    captureSource(database(),{id:`source-${i}`,threadId:thread,messageId:`message-${i}`,kind:'text',speaker:'owner',outcome:'recorded',text});
    const work=claimMemoryJob(state.owner)!;expect(work,'fixture claim').toBeTruthy();state.work=work;
    state.onWorkerMessage(state.child,{type:'result',result:captureWork(work)});
    // the publication step runs here; what a refused completion queues to try again is left to the controller's own debt walk
    const steps=pending.splice(0);expect(steps.length,'fixture publication step').toBeGreaterThan(0);steps[0]();pending.length=0;
  }});
  delete state.later;state.work=null;
  expect(owed(),'fixture: two checkpoint refreshes are owed').toBe(2);
}
/** The refused checkpoint refresh sets the pause, on the controller's own tick. */
async function pause(){
  // (refused from the publication on, so the refresh stays owed; the pause itself is set only by the controller's tick below)
  fault.deferred=true;publishOwed();state.started=true;
  expect(state.bgRetryAt,'fixture: no pause before the first tick').toBe(0);
  controller.wake();
  await vi.waitFor(()=>expect(pauseLeft(),'fixture: the refused refresh set the background pause').toBeGreaterThan(PAUSE_MS/2),{timeout:5_000,interval:20});
}

const indexSends=()=>state.child!.send.mock.calls.filter(call=>(call[0] as {type?:string}).type==='index').length;

it('an index batch owed inside another family\'s background pause is sent at once, not at the pause\'s end',async()=>{
  await pause();
  // the published captures owe their records to the index; the fixture held projection back until the pause was set
  vi.mocked(state.pendingProjection).mockRestore();
  expect(hasPendingProjection(database()),'fixture: index work is owed').toBe(true);
  expect(indexSends(),'fixture: no index batch was sent before the pause').toBe(0);
  controller.wake();
  await settle(1_500);
  expect(pauseLeft(),'the pause is still set').toBeGreaterThan(PAUSE_MS/2);
  expect(indexSends(),'the owed index batch is not parked behind the refused checkpoint refresh').toBeGreaterThan(0);
});
