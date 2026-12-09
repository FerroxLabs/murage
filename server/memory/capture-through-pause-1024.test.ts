// SPDX-License-Identifier: AGPL-3.0-or-later
// Witness owner: q1024-suitefix-c-fable (1.0.24). Scheduler owner: worker-controller.ts (capturePauseOpen, schedule, tick).
// Capture priority owner: q1024-memcapture (io-budget.ts CAPTURE_FOREGROUND_SLICE_BYTES). Rulings: MAIN.
//
// The controller-level twin of server/group-member-checkpoint-roll-api.test.ts (box-independent): a checkpoint refresh the budget
// refuses sets the worker's background pause; a capture of ANOTHER thread that is due inside that pause is still claimed (row 1), and
// while an owner's turn is held the timer for it comes back at most once per 250 ms, never as a 0 ms loop (row 2).
// The refusal is the only scripted part (the checkpoint refresh throws the budget's BgDeferred); the pause, the timers, the ticks
// and the claim are the controller's own, entered through wake() and holdForTurn() as an arrival and a turn's start enter them.
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { database, transaction } from '../database.ts';
import { ioBudget } from '../io-budget.ts';
import { captureSource } from './capture.ts';
import { captureWork } from './chunks.ts';
import { claimMemoryJob } from './jobs.ts';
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
type Sent={id?:string};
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
/** A reply on another thread arrives: its capture job is open and due. Returns the job id. */
function arrive():string{
  const text='The other thread reply is recorded.';
  storeAnchorMessage(database(),OTHER,'message-other',text);
  captureSource(database(),{id:'source-other',threadId:OTHER,messageId:'message-other',kind:'text',speaker:'owner',outcome:'recorded',text});
  return String(database().prepare("SELECT id FROM memory_jobs WHERE source_id='source-other'").get()!.id);
}
const job=(id:string)=>database().prepare('SELECT status,lease_owner FROM memory_jobs WHERE id=?').get(id) as {status:string;lease_owner:string|null};
const sentIds=()=>state.child!.send.mock.calls.map(call=>(call[0] as Sent).id);
/** The refused checkpoint refresh sets the pause, on the controller's own tick. */
async function pause(){
  // (refused from the publication on, so the refresh stays owed; the pause itself is set only by the controller's tick below)
  fault.deferred=true;publishOwed();state.started=true;
  expect(state.bgRetryAt,'fixture: no pause before the first tick').toBe(0);
  controller.wake();
  await vi.waitFor(()=>expect(pauseLeft(),'fixture: the refused refresh set the background pause').toBeGreaterThan(PAUSE_MS/2),{timeout:5_000,interval:20});
}

it('a capture of another thread that is due inside the background pause is claimed through it; checkpoint recovery stays paused',async()=>{
  await pause();
  const refusals=fault.calls.length;
  const id=arrive();
  expect(job(id),'fixture: the capture is open').toMatchObject({status:'pending',lease_owner:null});
  controller.wake();
  await settle(1_500);
  expect(pauseLeft(),'the pause is still set').toBeGreaterThan(PAUSE_MS/2);
  expect(job(id),'the due capture is claimed inside the pause').toMatchObject({status:'leased',lease_owner:state.owner});
  expect(sentIds(),'and handed to the helper').toContain(id);
  expect(fault.calls.length,'the tick that claimed it did not retry the refused checkpoint refresh').toBe(refusals);
});

it('while a turn is held inside the pause the timer for the due capture fires at most once per 250 ms; the capture is claimed at the release',async()=>{
  await pause();
  const release=controller.holdForTurn();
  try{
    const id=arrive();
    const ticks=vi.spyOn(state,'tick');
    controller.wake();
    await settle(1_000);
    const fired=ticks.mock.calls.length;
    expect(job(id),'a held turn: nothing is claimed').toMatchObject({status:'pending',lease_owner:null});
    expect(fired,'timer fires in 1 s of a held turn inside the pause (one per 250 ms, never a 0 ms loop)').toBeLessThanOrEqual(6);
    release();
    await settle(1_500);
    expect(pauseLeft(),'the pause is still set').toBeGreaterThan(PAUSE_MS/2);
    expect(job(id),'the due capture is claimed at the release, inside the pause').toMatchObject({status:'leased',lease_owner:state.owner});
    expect(sentIds()).toContain(id);
  }finally{release();}
});

// q1025-logsweep (MAIN-RULING 2026-12-09T06:27:38Z (L)): the owner's 12-05..12-09 log carries 8 '(node) TimeoutNegativeWarning: -0.00N is
// a negative number', each beside a capture or a typing beat. schedule() took the capture's time from one clock read and its delay from a
// second one, so a capture due now (the first read wins the max) armed its timer a few microseconds below zero. The clock here only moves
// forward between reads, as the real one does; the timers are the controller's own, entered through wake().
it('the timer for a capture due inside the pause is never armed with a negative delay (no TimeoutNegativeWarning)',async()=>{
  await pause();
  const realNow=performance.now.bind(performance),realSetTimeout=globalThis.setTimeout;let step=0;
  vi.spyOn(performance,'now').mockImplementation(()=>realNow()+(step+=0.001));
  const negative:number[]=[];
  vi.spyOn(globalThis,'setTimeout').mockImplementation(((fn:(...args:unknown[])=>void,ms?:number,...args:unknown[])=>{
    if(typeof ms==='number'&&ms<0)negative.push(ms);
    return realSetTimeout(fn,ms,...args);
  }) as typeof setTimeout);
  const id=arrive();
  controller.wake();
  await settle(1_500);
  expect(job(id),'fixture: the due capture is claimed inside the pause').toMatchObject({status:'leased',lease_owner:state.owner});
  expect(negative,'no timer of the capture path is armed below 0 ms').toEqual([]);
});
