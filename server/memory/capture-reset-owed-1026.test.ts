// SPDX-License-Identifier: AGPL-3.0-or-later
// Witness owner: q1026-capturewait (1.0.26). Scheduler owner: worker-controller.ts (capturePauseOpen, tick). Rulings: MAIN
// (MAIN-RULING NEW q1026-capturewait; cause found by cl-bootflake10).
//
// After a restart the boot's background writes are refused on the idle minute and the worker's background pause (bgRetryAt) runs to
// the minute roll. When the helper's first initialised carries an index reset while an owner's turn is held, the reset is left to the
// next tick (resetPending). A capture that is due inside the pause is still claimed through it, and that tick runs the reset first:
//   row 1: a reset that completes in one slice is applied and the capture is claimed, inside the pause;
//   row 2: a reset that needs more than one slice has started, and the capture is still claimed, without waiting for the rest;
//   row 3: the same restart on an idle minute (idle admission): the capture is claimed and nothing else is written or started inside
//          the pause (no retry of the refused refresh, no maintenance, nothing else sent to the helper): the only background write the fix adds is the reset.
// With no capture due (ASTRA :15569, MAIN-RULING :15580 (7)), the turn's release is the first tick after the reset was owed:
//   row 4: that tick runs the reset inside the pause and starts nothing else (no refresh retry, no maintenance, nothing sent);
//   row 5: a reset that needs more than one slice gets its first slice on that tick, once: the rest waits for the pause, no 250 ms loop.
//   row 6: over a store with nothing projected, that tick reaches the "nothing else to do" branch and still starts no maintenance.
// ASTRA :17284 (MAIN-RULING :17287 (3)): a capture that arrives after that one try is spent, while the reset is still owed:
//   row 7: the try is spent on the first tick (one slice of a longer reset, as in row 5); the capture that arrives later is still claimed
//          inside the pause through its own arm (worker-controller.ts capturePauseOpen), and nothing else is handed to the helper.
// ASTRA :15619: the controller is past its startup hold and its projection is its own, so a premature index batch can be formed; every
// row checks every message handed to the helper after the release, whatever its shape (a capture job has an id, an index batch a requestId).
// The refusal that sets the pause is the only scripted part (the checkpoint refresh throws the budget's BgDeferred). The pause, the
// reset owing, the timers, the ticks and the claim are the controller's own, entered through holdForTurn(), the helper's initialised
// message (onWorkerMessage) and wake(), as a restart, a turn's start and an arrival enter them.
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
const fault=vi.hoisted(()=>({deferred:false,calls:0}));
vi.mock('./consolidate.ts',async original=>{
  const actual=await original<typeof import('./consolidate.ts')>();
  const {BgDeferred}=await import('../bg-admission.ts');
  return {...actual,refreshMemoryCheckpoint:(id:string)=>{
    fault.calls++;
    if(fault.deferred)throw new BgDeferred(20_000);
    return actual.refreshMemoryCheckpoint(id);
  }};
});
type Sent={type?:string;id?:string;requestId?:string};
type Child={kill():void;on():void;off():void;send:ReturnType<typeof vi.fn>;connected:boolean};
type Batch=Sent&{records:Array<{id:string;version:number;deleted:boolean}>};
type State={owner:string;child:Child|null;ready:boolean;started:boolean;indexing:boolean;indexRequestId:string|null;resetTryOwed?:boolean;work:NonNullable<ReturnType<typeof claimMemoryJob>>|null;bgRetryAt:number;resetPending:boolean;
  pendingProjection():boolean;maintain(dispatched:boolean):void;later?:(step:()=>void,delay?:number)=>void;onWorkerMessage(child:unknown,event:unknown):void};
let controller:MemoryWorkerController,state:State;
beforeEach(()=>{
  freshDataDir('active');new WritetimeFixture(database()).cert(true).ready(THREAD,true).ready(DEBT,true).ready(OTHER,true);
  database().exec("UPDATE memory_scopes SET audience='[]' WHERE id IN ('s-room','s-bot','s-other','s-project')");
  fault.deferred=false;ioBudget.setIsIdle(()=>false);
  // past the startup hold (startHoldMs 0: a helper respawned later in the day owes a reset the same way), so ordinary index batches can be formed
  controller=new MemoryWorkerController({startHoldMs:0});state=controller as unknown as State;
  state.child={kill(){},on(){},off(){},send:vi.fn(()=>true),connected:true};state.ready=true;
  // projection is the controller's own (ASTRA :15619): the reset owes every record to the index, so a premature index batch would be formed and sent
  vi.spyOn(state,'maintain').mockImplementation(()=>{});
  vi.spyOn(controller,'requestCheckpoint').mockReturnValue(new Promise<boolean>(()=>{}));
});
afterEach(async()=>{state.child=null;state.work=null;await controller.stop();vi.restoreAllMocks();ioBudget.setIsIdle(()=>false);});

const settle=(ms:number)=>new Promise(resolve=>setTimeout(resolve,ms));
const pauseLeft=()=>state.bgRetryAt-performance.now();
/** n indexed records, each with its receipt for the old index (what a reset owes again). */
function indexed(n:number){
  const scope=String(database().prepare("SELECT id FROM memory_scopes WHERE id='s-room'").get()!.id);
  transaction(db=>{for(let i=0;i<n;i++){
    db.prepare("INSERT INTO memory_records VALUES(?,1,?,'fact',?,'owner-statement','active',0,?,NULL,NULL,?)").run(`indexed-${i}`,scope,`Indexed fixture fact ${i}.`,i+1,i+1);
    db.prepare("INSERT INTO memory_projection_receipts VALUES(?,1,1,'indexed','unavailable',NULL)").run(`indexed-${i}`);
  }});
}
const owedReceipts=()=>Number(database().prepare("SELECT count(*) n FROM memory_projection_receipts WHERE record_id LIKE 'indexed-%' AND lexical_status<>'indexed'").get()!.n);
/** One published capture whose checkpoint refresh the budget refuses: the debt the controller's own tick walks and is refused on. */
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
/** 1.0.25 nopace (918340aea0): the refused tick no longer stops at the pause, so the restart's own tick hands the helper an index batch
 *  for the published capture. The stand-in answers each batch as the helper does (index-result with its records), so no batch is open
 *  when the reset is owed, as in production, where that initialised comes from a new helper after an exit that clears indexing. */
async function answerIndexBatches(){
  for(let n=0;n<10&&state.indexing;n++){
    const batch=state.child!.send.mock.calls.map(call=>call[0] as Batch).find(sent=>sent.type==='index'&&sent.requestId===state.indexRequestId);
    expect(batch,'fixture: the open index batch was handed to the helper').toBeTruthy();
    state.onWorkerMessage(state.child,{type:'index-result',requestId:batch!.requestId,records:batch!.records.map(({id,version,deleted})=>({id,version,deleted})),embeddingStatus:'unavailable'});
    await vi.waitFor(()=>expect(state.indexRequestId,'fixture: the answered batch is written').not.toBe(batch!.requestId),{timeout:5_000,interval:20});
  }
}
/** The restart: the refused refresh sets the pause on the controller's own tick; then, while an owner's turn is held, the helper's
 *  first initialised carries a finished index rebuild (reset), which the controller leaves owed to the next tick. */
async function restartWithResetOwed():Promise<()=>void>{
  fault.deferred=true;publishOwed();state.started=true;
  controller.wake();
  await vi.waitFor(()=>expect(pauseLeft(),'fixture: the refused refresh set the background pause').toBeGreaterThan(PAUSE_MS/2),{timeout:5_000,interval:20});
  await answerIndexBatches();
  expect(state.indexing,'fixture: no index batch is open when the turn is held').toBe(false);
  const release=controller.holdForTurn();
  state.ready=false;
  state.onWorkerMessage(state.child,{type:'initialised',reset:true,walOverStop:null});
  expect(state.ready,'fixture: the helper is ready').toBe(true);
  expect(state.resetPending,'fixture: a reset is owed (the turn was held at initialised)').toBe(true);
  expect(owedReceipts(),'fixture: nothing is owed before the next tick').toBe(0);
  return release;
}
/** The send: its capture job is open and due. Returns the job id. */
function arrive():string{
  const text='The reply after the restart is recorded.';
  storeAnchorMessage(database(),OTHER,'message-other',text);
  captureSource(database(),{id:'source-other',threadId:OTHER,messageId:'message-other',kind:'text',speaker:'owner',outcome:'recorded',text});
  return String(database().prepare("SELECT id FROM memory_jobs WHERE source_id='source-other'").get()!.id);
}
const job=(id:string)=>database().prepare('SELECT status,lease_owner FROM memory_jobs WHERE id=?').get(id) as {status:string;lease_owner:string|null};
const sentIds=()=>state.child!.send.mock.calls.map(call=>(call[0] as Sent).id);
/** Every message handed to the helper since `from` (any shape: a capture job has an id, an index batch a requestId), except the capture `except`. */
const sentSince=(from:number,except?:string)=>state.child!.send.mock.calls.slice(from).map(call=>call[0] as Sent).filter(sent=>except===undefined||sent.id!==except).map(sent=>sent.type??`id:${sent.id}`);
const sends=()=>state.child!.send.mock.calls.length;

it('row 1: a restart with an index reset owed: the reset runs on the next tick and the due capture is claimed inside the pause',async()=>{
  indexed(10);
  const release=await restartWithResetOwed();
  const sent0=sends();release();
  const id=arrive();
  controller.wake();
  await settle(1_500);
  expect(pauseLeft(),'the pause is still set').toBeGreaterThan(PAUSE_MS/2);
  expect(job(id),'the due capture is claimed inside the pause, with a reset owed at the restart').toMatchObject({status:'leased',lease_owner:state.owner});
  expect(sentIds(),'and handed to the helper').toContain(id);
  expect(state.resetPending,'the owed reset ran on that tick').toBe(false);
  expect(owedReceipts(),'every receipt is owed to the rebuilt index').toBe(10);
  expect(sentSince(sent0,id),'nothing but the capture (no index batch, of any message shape) was handed to the helper inside the pause').toEqual([]);
});

it('row 2: a reset that needs more than one slice has started, and the due capture is claimed without waiting for the rest',async()=>{
  // about 20 reset pages (RECALL_CHANGE_SET=256): a background slice writes one page and leaves the rest to later ticks, and capture
  // timers are at least 250 ms apart (CAPTURE_THROUGH_GAP_MS), so a claim that waited for the whole reset is not made in 1.5 s
  indexed(5_000);
  const release=await restartWithResetOwed();
  const sent0=sends();release();
  const id=arrive();
  controller.wake();
  await settle(1_500);
  expect(pauseLeft(),'the pause is still set').toBeGreaterThan(PAUSE_MS/2);
  expect(job(id),'the due capture is claimed while the reset is still owed').toMatchObject({status:'leased',lease_owner:state.owner});
  expect(sentIds(),'and handed to the helper').toContain(id);
  expect(owedReceipts(),'the owed reset started on that tick').toBeGreaterThan(0);
  expect(owedReceipts(),'and is not finished: the claim did not wait for it').toBeLessThan(5_000);
  expect(sentSince(sent0,id),'nothing but the capture (no index batch while the reset is owed) was handed to the helper').toEqual([]);
});

it('row 3: on an idle minute the due capture is claimed and nothing else starts inside the pause (no new idle writes beyond the reset)',async()=>{
  indexed(10);
  const release=await restartWithResetOwed();
  ioBudget.setIsIdle(()=>true);
  const sent0=sends();release();
  const refreshes=fault.calls,maintained=vi.mocked(state.maintain).mock.calls.length;
  const id=arrive();
  controller.wake();
  await settle(1_500);
  expect(pauseLeft(),'the pause is still set').toBeGreaterThan(PAUSE_MS/2);
  expect(job(id),'the due capture is claimed on the idle minute, with a reset owed at the restart').toMatchObject({status:'leased',lease_owner:state.owner});
  expect(sentIds(),'and handed to the helper').toContain(id);
  expect(fault.calls,'the refused checkpoint refresh was not tried again inside the pause').toBe(refreshes);
  expect(vi.mocked(state.maintain).mock.calls.length,'no maintenance step started inside the pause').toBe(maintained);
  expect(sentSince(sent0,id),'nothing else (no index batch, of any message shape) was handed to the helper').toEqual([]);
});

it('row 4: a reset owed at the restart with no capture due runs on the first tick after the turn, inside the pause, and nothing else starts',async()=>{
  indexed(10);
  const release=await restartWithResetOwed();
  const refreshes=fault.calls,maintained=vi.mocked(state.maintain).mock.calls.length;
  const sent0=sends();release();
  await settle(1_500);
  expect(pauseLeft(),'the pause is still set').toBeGreaterThan(PAUSE_MS/2);
  expect(state.resetPending,'the owed reset ran on the first tick after the turn, inside the pause, with no capture due').toBe(false);
  expect(owedReceipts(),'every receipt is owed to the rebuilt index').toBe(10);
  expect(fault.calls,'the refused checkpoint refresh was not tried again inside the pause').toBe(refreshes);
  expect(sentSince(sent0),'nothing (no index batch, of any message shape) was handed to the helper').toEqual([]);
  expect(vi.mocked(state.maintain).mock.calls.length,'no maintenance step started inside the pause').toBe(maintained);
});

it('row 5: a reset that needs more than one slice gets one slice on that first tick, and the rest waits for the pause (no retry loop)',async()=>{
  indexed(5_000);
  const release=await restartWithResetOwed();
  const sent0=sends();release();
  await settle(1_500);
  expect(pauseLeft(),'the pause is still set').toBeGreaterThan(PAUSE_MS/2);
  expect(owedReceipts(),'the owed reset started on the first tick after the turn').toBeGreaterThan(0);
  // one background slice is one page (RECALL_CHANGE_SET=256 receipts); a try on every 250 ms tick would have written about six
  expect(owedReceipts(),'one slice only: the unfinished reset waits for the pause like any other step').toBeLessThanOrEqual(256);
  expect(state.resetPending,'and is still owed').toBe(true);
  expect(sentSince(sent0),'nothing (no index batch while the reset is owed) was handed to the helper').toEqual([]);
});

it('row 6: a reset owed over an empty index runs on the first tick after the turn, inside the pause, and no maintenance step starts',async()=>{
  // nothing is owed to the index after this reset (no record has an index receipt, as in a store with nothing projected), so that tick reaches the
  // "nothing else to do" branch, where the parking maintenance step lives; the pause and the refused checkpoint debt stay as they are
  const release=await restartWithResetOwed();
  database().exec('DELETE FROM memory_projection_receipts');
  expect(Number(database().prepare('SELECT count(*) n FROM memory_projection_receipts').get()!.n),'fixture: nothing is projected to the index').toBe(0);
  const refreshes=fault.calls,maintained=vi.mocked(state.maintain).mock.calls.length;
  const sent0=sends();release();
  await settle(1_500);
  expect(pauseLeft(),'the pause is still set').toBeGreaterThan(PAUSE_MS/2);
  expect(state.resetPending,'the owed reset ran on the first tick after the turn, inside the pause').toBe(false);
  expect(fault.calls,'the refused checkpoint refresh was not tried again inside the pause').toBe(refreshes);
  expect(vi.mocked(state.maintain).mock.calls.length,'no maintenance step started inside the pause').toBe(maintained);
  expect(sentSince(sent0),'nothing was handed to the helper').toEqual([]);
});

it('row 7: a capture that arrives after the one reset try is spent, with the reset still owed, is claimed inside the pause',async()=>{
  indexed(5_000);
  const release=await restartWithResetOwed();
  release();
  await settle(1_500);
  // the turn's release is the first tick: it spends the one try (row 5 proves the slice); the reset is still owed when the send arrives
  expect(state.resetTryOwed,'fixture: the one-shot reset try is spent before the send').not.toBe(true);
  expect(state.resetPending,'fixture: the reset is still owed when the send arrives').toBe(true);
  expect(pauseLeft(),'fixture: the pause is still set').toBeGreaterThan(PAUSE_MS/2);
  const sent0=sends(),refreshes=fault.calls,maintained=vi.mocked(state.maintain).mock.calls.length;
  const id=arrive();
  controller.wake();
  await settle(1_500);
  expect(pauseLeft(),'the pause is still set').toBeGreaterThan(PAUSE_MS/2);
  expect(job(id),'the capture that arrives after the spent try is claimed inside the pause, with the reset still owed').toMatchObject({status:'leased',lease_owner:state.owner});
  expect(sentIds(),'and handed to the helper').toContain(id);
  expect(sentSince(sent0,id),'nothing but the capture (no index batch while the reset is owed) was handed to the helper').toEqual([]);
  expect(state.resetPending,'the claim did not wait for the rest of the reset').toBe(true);
  expect(fault.calls,'the refused checkpoint refresh was not tried again inside the pause').toBe(refreshes);
  expect(vi.mocked(state.maintain).mock.calls.length,'no maintenance step started inside the pause').toBe(maintained);
});
