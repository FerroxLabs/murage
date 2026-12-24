// SPDX-License-Identifier: AGPL-3.0-or-later
// Witness owner: q1026-batchfix (1.0.26, round 3: Opus Medium of f83d11dfba). Scheduler owner: worker-controller.ts (pauseFloorMs, schedule,
// tick, idleTurn). Fixture owner: capture-reset-owed-1026 (q1026-capturewait), whose restart this file repeats. Rulings: MAIN (ROUND 3
// q1026-batchfix: the learning clause of pauseFloorMs lacks !resetPending).
//
// On f83d11dfba an owed learning pass let the tick under the background pause (pauseFloorMs :1016) whatever else was owed. With an
// index reset still owed after its one try (capture-reset-owed row 5) and the learning pass blocked by a running extraction (idleTurn,
// for up to IDLE_FAIR_AFTER_MS), every tick tried the unfinished reset again on the busy step: one more slice every 250 ms, inside the
// pause, for up to 15 s. The refusal that sets the pause is the only scripted part (the checkpoint refresh throws the budget's
// BgDeferred); the extraction is the controller's own completedSource run, held open until the controller stops.
//
// Round 5 (Opus/Fable Medium of 00e744b84f): the second case checks the other half: nothing waits for good. Once the pause lifts by
// itself (its own timer; the test wakes nothing after the extraction ends), the learning pass that waited with the reset runs and the
// reset finishes.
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

const PAUSE_MS=20_000,RESUME_PAUSE_MS=3_000,OTHER='thread-other',DEBT='thread-debt';
const fault=vi.hoisted(()=>({deferred:false,retryMs:20_000}));
vi.mock('./consolidate.ts',async original=>{
  const actual=await original<typeof import('./consolidate.ts')>();
  const {BgDeferred}=await import('../bg-admission.ts');
  return {...actual,refreshMemoryCheckpoint:(id:string)=>{
    if(fault.deferred)throw new BgDeferred(fault.retryMs);
    return actual.refreshMemoryCheckpoint(id);
  }};
});
type Sent={type?:string;id?:string;requestId?:string};
type Child={kill():void;on():void;off():void;send:ReturnType<typeof vi.fn>;connected:boolean};
type Batch=Sent&{records:Array<{id:string;version:number;deleted:boolean}>};
type State={owner:string;child:Child|null;ready:boolean;started:boolean;indexing:boolean;indexRequestId:string|null;work:NonNullable<ReturnType<typeof claimMemoryJob>>|null;bgRetryAt:number;resetPending:boolean;
  consolidationDue:boolean;consolidationTasks:Set<Promise<void>>;maintain(dispatched:boolean):void;later?:(step:()=>void,delay?:number)=>void;onWorkerMessage(child:unknown,event:unknown):void};
let controller:MemoryWorkerController,state:State,extracting=false,passes=0,passPauseLeft=NaN,finishExtraction:(()=>void)|null=null;
beforeEach(()=>{
  freshDataDir('active');new WritetimeFixture(database()).cert(true).ready(THREAD,true).ready(DEBT,true).ready(OTHER,true);
  database().exec("UPDATE memory_scopes SET audience='[]' WHERE id IN ('s-room','s-bot','s-other','s-project')");
  fault.deferred=false;fault.retryMs=PAUSE_MS;extracting=false;passes=0;finishExtraction=null;ioBudget.setIsIdle(()=>false);
  controller=new MemoryWorkerController({startHoldMs:0,
    onIdleConsolidation:async()=>{passes++;passPauseLeft=pauseLeft();return false;},
    // an extraction runs until the test ends it or the controller stops (its abort), once the test starts one
    onCompletedSource:(_jobId,signal)=>extracting?new Promise<void>(resolve=>{finishExtraction=resolve;signal.addEventListener('abort',()=>resolve(),{once:true});}):Promise.resolve()});
  state=controller as unknown as State;
  state.child={kill(){},on(){},off(){},send:vi.fn(()=>true),connected:true};state.ready=true;
  vi.spyOn(state,'maintain').mockImplementation(()=>{});
  vi.spyOn(controller,'requestCheckpoint').mockReturnValue(new Promise<boolean>(()=>{}));
});
afterEach(async()=>{state.child=null;state.work=null;await controller.stop();vi.restoreAllMocks();ioBudget.setIsIdle(()=>false);});

const settle=(ms:number)=>new Promise(resolve=>setTimeout(resolve,ms));
const pauseLeft=()=>state.bgRetryAt-performance.now();
function indexed(n:number){
  const scope=String(database().prepare("SELECT id FROM memory_scopes WHERE id='s-room'").get()!.id);
  transaction(db=>{for(let i=0;i<n;i++){
    db.prepare("INSERT INTO memory_records VALUES(?,1,?,'fact',?,'owner-statement','active',0,?,NULL,NULL,?)").run(`indexed-${i}`,scope,`Indexed fixture fact ${i}.`,i+1,i+1);
    db.prepare("INSERT INTO memory_projection_receipts VALUES(?,1,1,'indexed','unavailable',NULL)").run(`indexed-${i}`);
  }});
}
const owedReceipts=()=>Number(database().prepare("SELECT count(*) n FROM memory_projection_receipts WHERE record_id LIKE 'indexed-%' AND lexical_status<>'indexed'").get()!.n);
function publishOwed(){
  const pending:Array<()=>void>=[];state.later=step=>{pending.push(step);};
  transaction(()=>{
    const text='Fixture evidence is recorded.';
    storeAnchorMessage(database(),DEBT,'message-debt',text);
    captureSource(database(),{id:'source-debt',threadId:DEBT,messageId:'message-debt',kind:'text',speaker:'owner',outcome:'recorded',text});
    const work=claimMemoryJob(state.owner)!;expect(work,'fixture claim').toBeTruthy();state.work=work;
    state.onWorkerMessage(state.child,{type:'result',result:captureWork(work)});
    const steps=pending.splice(0);expect(steps.length,'fixture publication step').toBeGreaterThan(0);steps[0]();pending.length=0;
  });
  delete state.later;state.work=null;
}
async function answerIndexBatches(){
  for(let n=0;n<10&&state.indexing;n++){
    const batch=state.child!.send.mock.calls.map(call=>call[0] as Batch).find(sent=>sent.type==='index'&&sent.requestId===state.indexRequestId);
    expect(batch,'fixture: the open index batch was handed to the helper').toBeTruthy();
    state.onWorkerMessage(state.child,{type:'index-result',requestId:batch!.requestId,records:batch!.records.map(({id,version,deleted})=>({id,version,deleted})),embeddingStatus:'unavailable'});
    await vi.waitFor(()=>expect(state.indexRequestId,'fixture: the answered batch is written').not.toBe(batch!.requestId),{timeout:5_000,interval:20});
  }
}
/** capture-reset-owed's restart: the refused refresh sets the pause; the helper's initialised carries a finished index rebuild while an
 *  owner's turn is held, so the reset is owed to the next tick. */
async function restartWithResetOwed(pauseMs=PAUSE_MS):Promise<()=>void>{
  fault.deferred=true;fault.retryMs=pauseMs;publishOwed();state.started=true;
  controller.wake();
  await vi.waitFor(()=>expect(pauseLeft(),'fixture: the refused refresh set the background pause').toBeGreaterThan(pauseMs/2),{timeout:5_000,interval:20});
  await answerIndexBatches();
  expect(state.indexing,'fixture: no index batch is open when the turn is held').toBe(false);
  const release=controller.holdForTurn();
  state.ready=false;
  state.onWorkerMessage(state.child,{type:'initialised',reset:true,walOverStop:null});
  expect(state.resetPending,'fixture: a reset is owed (the turn was held at initialised)').toBe(true);
  expect(owedReceipts(),'fixture: nothing is owed before the next tick').toBe(0);
  return release;
}

it('row :1016: an owed learning pass blocked by a running extraction does not pull an unfinished index reset under the pause every 250 ms',async()=>{
  // about 20 reset pages (RECALL_CHANGE_SET=256): a background slice writes one page per try
  indexed(5_000);
  const release=await restartWithResetOwed();
  extracting=true;controller.completedSource('fixture-extraction');
  expect(state.consolidationTasks.size,'fixture: an extraction is running').toBe(1);
  release();
  controller.wake();
  await settle(3_000);
  expect(pauseLeft(),'the pause is still set').toBeGreaterThan(PAUSE_MS/2);
  expect(state.consolidationDue,'fixture: the learning pass is owed').toBe(true);
  expect(state.consolidationTasks.size,'fixture: the extraction still blocks it (idleTurn)').toBe(1);
  expect(state.resetPending,'fixture: the reset is still owed').toBe(true);
  expect(owedReceipts(),'fixture: the owed reset had its one try').toBeGreaterThan(0);
  // a try on every 250 ms tick would have written about ten pages in 3 s
  expect(owedReceipts(),'the unfinished reset waits for the pause, not retried on the learning pass\'s clock').toBeLessThanOrEqual(256);
});

it('row :1016 resume: once the pause lifts by itself, the owed learning pass runs and the reset that waited for it finishes',async()=>{
  // the pause is the refusal's own named time (bgRetryDelay takes the larger of it and the minute's roll: the roll is made near so the
  // test waits seconds, not up to a minute); three reset pages
  vi.spyOn(ioBudget,'nextAdmissionMs').mockReturnValue(1);
  indexed(600);
  const release=await restartWithResetOwed(RESUME_PAUSE_MS);
  fault.deferred=false; // nothing refuses again: the pause ends at its time, not renewed
  extracting=true;controller.completedSource('fixture-extraction');
  release();
  controller.wake();
  await settle(500);
  expect(pauseLeft(),'fixture: the pause is still set').toBeGreaterThan(0);
  expect(state.resetPending,'fixture: the unfinished reset waits for the pause').toBe(true);
  expect(owedReceipts(),'fixture: the owed reset had its one try, not all of it').toBeLessThan(600);
  expect(state.consolidationDue,'fixture: the learning pass is owed').toBe(true);
  const before=passes; // (the restart's own tick ran one before the extraction started)
  finishExtraction!();
  await settle(200);
  expect(pauseLeft(),'fixture: the pause is still set when the extraction ends').toBeGreaterThan(0);
  expect(passes,'fixture: while the reset is owed the learning pass waits for the pause with it (round 3)').toBe(before);
  await vi.waitFor(()=>expect(passes,'the owed learning pass runs once the pause lifts').toBeGreaterThan(before),{timeout:RESUME_PAUSE_MS+5_000,interval:50});
  await vi.waitFor(()=>expect(state.resetPending,'the reset finishes once the pause lifts').toBe(false),{timeout:5_000,interval:50});
  expect(owedReceipts(),'every receipt is owed to the rebuilt index').toBe(600);
  expect(passPauseLeft,'the learning pass ran once the pause had lifted, not on its own clock inside it').toBeLessThanOrEqual(0);
});
