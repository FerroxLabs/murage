// Capture producer owner: recall-fix-c. Controller consumer owner: recall-fix-c; native grant owner: scperf-p1.
import "../../shared/win-hide-child-process.mjs";
import { RecallPreparationPending } from './recall-recovery.ts';
import { configureHelperAdmission, acceptHelperTicket, admissionPurpose, setAdmissionPurpose, helperAwaitingGrant, helperAdmissionRetryMs, helperHasReservedGrant, clearHelperRetry, waitForHelperReply, finishModuleBoot, stopHelperAdmission, settleHelperAdmission, type HelperTicket } from "./helper-admission.ts";
import { isBgDeferred } from "../bg-admission.ts";
import { MemoryEligibility } from "./eligibility.ts";
import { captureWork } from "./chunks.ts";
import { queryClockMs,workSchema,indexBatchSchema,searchInputSchema,scopePartSchema,type IndexStopMessage,type MemorySearchInput } from "./worker-protocol.ts";
import { ScopeAssembler } from "./scope-set.ts";
import { MemoryIndex,type IndexedMemory } from "./index.ts";
import { answerQuery } from "./worker-query.ts";
import { adoptScopeSet, isScopeSetHandle, scopeSetOf } from "./oneindex.ts";
import { MemoryEmbeddings,type ModelManifest } from "./embeddings.ts";
import { MAINTENANCE_POLL_MS,maintenanceMayRun,maintenanceRetryDelayMs,type MaintenanceClock } from "./maintenance-schedule.ts";
import {ioMeterActive,ioMeterTotal,ioMeterSnapshot,ioGrantSnapshot} from "../io-meter.ts";
import { BLOCK_BYTES, IO_BUDGET_INTERVAL_MS, IO_BUDGET_BYTES_PER_MINUTE, osWriteBlocks } from "../io-written.ts";
import { type DatabaseSync, openSqlite } from "../sqlite-open.ts";
import { statfsSync } from "node:fs";
import { dirname } from "node:path";
import { stopMarkerPresent } from "./index-quarantine.ts";
import { MEMW_TICK_TRUNCATE_BYTES, writeSidecar, type ExitSealOutcome } from "./index-wal.ts";

// idle W1a (owners: io-stop batch id + grant answer = worker-controller; the write and its ask = this helper). stop() names in io-stop the
// index batch it sent before the stop and has no answer for. This helper writes that one batch before it seals: stopBatchId is the name it
// was given, stopBatchAsk is set only while that write runs (it keeps the index writing through the exit; no grant is asked since :19285).
// Every other exit (idle, planned, reset) and every unnamed ask is unchanged: the batch stays the parent's to send again.
let stopBatchId:string|null=null,stopBatchAsk:string|null=null;
/** An owner deletion's batch (every record deleted, none rolled) asks its grants as the owner's deletion; every other batch as background. */
const batchPurpose=(records:readonly {deleted?:boolean;rolled?:boolean}[]):"owner-delete"|"bg"=>records.length>0&&records.every(record=>record.deleted&&!record.rolled)?"owner-delete":"bg";
type BatchWritten=Awaited<ReturnType<MemoryIndex["applyBatch"]>>;
async function stopBatchWrite(requestId:string,apply:(from:number)=>Promise<BatchWritten>):Promise<BatchWritten>{
  let done=0;
  await waitForHelperReply();clearHelperRetry();stopBatchAsk=requestId;
  try{
    for(let attempt=0;;attempt++){
      const next=await apply(done);
      if(next.status==="done")return next;
      done+=next.committed;
      // put off for a grant: the named ask is on its way; one answer, one more try
      if(attempt||next.reason!=="check-owed"||!(await waitForHelperReply())||!helperHasReservedGrant())return {...next,committed:done};
    }
  }finally{stopBatchAsk=null;}
}
configureHelperAdmission({
 settle:(ticket,used)=>process.send?.({type:"bg-grant-settle",id:ticket.id,used}),
});
let index:MemoryIndex|null=null, embeddings:MemoryEmbeddings|null=null, eligibility:MemoryEligibility|null=null, busy=false;
let resetHoldPath:string|null=null, maintenanceBusy=false, exiting=false;
// idle-receipt-design-1123 rule 3: the index open (create + first schema step) is a step under way like a write: a stop waits for it.
let initializing=false;
// Steps the helper has finished (a grant answered, a batch applied, a maintenance step): the progress a closing beat reports.
let stepsDone=0;
function resetHeld():boolean{
  if(resetHoldPath===null)return false;
  if(stopMarkerPresent(resetHoldPath))return true;
  resetHoldPath=null;
  return false;
}
const queries:Array<{requestId:string;input:MemorySearchInput;enqueuedAt:number}>=[];
let activeQueries: typeof queries = [];
const batches:Array<{requestId:string;records:IndexedMemory[]}>=[];
/** Capture work waits behind queries: a waiting search is read and answered before the capture in hand starts. */
const captures:Array<ReturnType<typeof workSchema.parse>>=[];
/** An error's name and message only (never the work it was handling): the parent forwards stderr to a rate-limited log. */
const describe=(error:unknown)=>error instanceof Error?`${error.name}: ${error.message.slice(0,160)}`:"unknown";
const yieldToMessages=()=>new Promise<void>(resolve=>setImmediate(resolve));
/** What this process has written so far, as the parent reads its own writes (io-budget.ts readProcess): the index lives in this
 * process, so its writes are reported to the parent, which charges them to the io-budget under "memory-worker" and paces index
 * work like any other writer. Every index acknowledgement carries the count; idle maintenance reports it on its own
 * (reportIo), at most once per IO_REPORT_MS while it runs and once when a loop ends, so a merge paid between batches is budgeted.
 * Two counts ride together: fsWriteBlocks (the OS floor; 0 on win32, where fsWrite counts pipe and IPC writes too) and ioBytes, the
 * index's WAL frames (cumulative, this process). The parent charges the larger growth of the two, so Windows still sees index writes. */
const writtenBlocks=()=>osWriteBlocks();
/** The index's own log reader (MemoryIndex.ioBytes): it is opened after the index handle and closed only after db.close(), so the
 * worker never opens or closes a descriptor on the shm itself (closing one drops the process's locks on it, io-written.ts). */
const walBytes=()=>{if(ioMeterActive())return ioMeterTotal()??ioMeterSnapshot()?.total??0;try{return index?.ioBytes?.()??0;}catch{return 0;}};
const IO_REPORT_MS=10_000;
let ioReportedAt=0,ioReportedBlocks=0,ioReportedBytes=0;
let ioSequence=0,ioFinalSequence:number|null=null,ioFinalAck:(()=>void)|null=null;
const ioGeneration=process.env.MURAGE_IO_GENERATION;
function ioReceipt(blocks:number,bytes:number,final=false){
  return {type:"io",fsWriteBlocks:blocks,ioBytes:bytes,...ioGeneration?{
    ioProtocol:1,generation:ioGeneration,sequence:++ioSequence,
    ...(process.env.MURAGE_BG_BOOT?{grantBytes:ioGrantSnapshot().chargedBytes,refusedWrites:ioGrantSnapshot().refusedWrites,ceilingMiss:ioGrantSnapshot().ceilingMiss}:{}),
    known:ioMeterTotal()!==null&&ioMeterSnapshot()?.known===true,final,
  }:{}};
}
const withIo=<T extends {type:string}>(message:T)=>ioGeneration?({...message,...ioReceipt(writtenBlocks(),walBytes()),type:message.type}):message;
function reportIo(force=false){
  if(ioFinalSequence!==null)return;
  const now=Date.now();
  const bytes=walBytes();// sampled on every call, before the throttle: a checkpoint between reports must not drop frames
  if(!force&&now-ioReportedAt<IO_REPORT_MS)return;
  const blocks=writtenBlocks();
  if(blocks===ioReportedBlocks&&bytes===ioReportedBytes&&!force)return;
  ioReportedAt=now;ioReportedBlocks=blocks;ioReportedBytes=bytes;
  process.send?.(ioReceipt(blocks,bytes));
}
const cancelled=new Set<string>();
const scopeParts=new ScopeAssembler();
/** Index records embedded per model call: a waiting query is served between slices. On ONNX Runtime WebAssembly
 * (Intel macOS, or a native binding that failed to load) each call is several times slower, so a slice is one record:
 * a turn's search then waits behind at most one record's model work, never the batch. */
const INDEX_SLICE=4;
const WASM_INDEX_SLICE=1;
const indexSlice=()=>embeddings?.backend==="wasm"?WASM_INDEX_SLICE:INDEX_SLICE;
/** A query whose deadline has passed has no one waiting: the parent already degraded the turn. */
const expired=(q:{input:MemorySearchInput})=>q.input.deadlineAt!==undefined&&Date.now()>=q.input.deadlineAt;
let serving:Promise<void>|null=null;
/** One batch of searches at a time: a second caller waits for the one in hand. */
function serveQueries():Promise<void>{return serving??=serveBatch().finally(()=>{
  serving=null;
  // Only an outstanding charge can use another batch without delaying the write.
  if(chargeWaiting&&queries.length)stepAside();
});}
async function serveBatch(){
  const batch=queries.splice(0,16).filter(q=>!cancelled.delete(q.requestId)&&!expired(q));
  if(!batch.length)return;
  activeQueries=batch;
  try {
  const batchStarted=performance.now();
  let vectors:number[][]|null=null,degradedReason:string|undefined;
  try {if(batch.some(q=>q.input.semantic))vectors=await embeddings!.embed(batch.map(q=>q.input.query));}
  catch{degradedReason="local-model-unavailable";}
  const embeddingMs=performance.now()-batchStarted;
  for(let i=0;i<batch.length;i++){
    const q=batch[i];if(cancelled.delete(q.requestId)||expired(q))continue;
    // One query that cannot be answered is answered as such (no hits, recall unavailable: search.ts reads its own words then). It never
    // throws out of the batch: that dropped its up to 15 neighbours and the index batch in flight, which may carry the owner's save.
    let answered:ReturnType<typeof answerQuery>;
    try{if(!q.input.view)throw new RecallPreparationPending();answered=answerQuery(index!,eligibility!,q.input,vectors?.[i]??null,embeddings!.identity,degradedReason);}
    catch{process.send?.({type:"query-result",requestId:q.requestId,result:{hits:[],vectorRows:0,degradedReason:"MEMORY_RECALL_UNAVAILABLE",coverageComplete:false,sentAtMs:queryClockMs()}});continue;}
    process.send?.({type:"query-result",requestId:q.requestId,result:{...answered.result,workerPeakRssBytes:process.resourceUsage().maxRSS*1024,timings:answered.timings,...q.input.profile?{profile:{queueMs:batchStarted-q.enqueuedAt,embeddingMs,batchSize:batch.length,eligibilityMs:answered.eligibilityMs,...answered.timings,workerTotalMs:performance.now()-q.enqueuedAt}}:{},sentAtMs:queryClockMs()}});
  }
  }finally{activeQueries=[];if(captures.length)wakeCaptures();}
}
/** Index work in hand steps aside: a turn's search is answered between two of its model calls (embeddings.ts embed), and while a write check
 * waits for the parent's ack (sendCharge). Reads need no write check, and each write before it is committed. */
async function serveWaiting():Promise<void>{if(!exiting&&queries.length&&index&&embeddings&&eligibility)await serveQueries();}
const stepAside=()=>{void serveWaiting().catch(error=>console.error(`search failed: ${describe(error)}`));};
/** The helper's charge carrier: ask the parent to charge the log growth to the io-budget and wait for its ack (2 s, then refused). */
// r3.2.6 A2' (frozen surface): the charge is {helperRunId, fileId, attempt, bytes}; the ack names the same three and says granted. An ack
// that names another run, file or attempt is ignored. One charge is in flight at a time (a new one settles an older wait as refused).
let chargeWaiting:{helperRunId:string;fileId:string;attempt:number;resolve:(granted:boolean)=>void;timer:ReturnType<typeof setTimeout>}|null=null;
function sendCharge(charge:{helperRunId:string;fileId:string;attempt:number;bytes:number;opening?:boolean}):Promise<boolean>{
  if(chargeWaiting){clearTimeout(chargeWaiting.timer);chargeWaiting.resolve(false);chargeWaiting=null;}
  return new Promise<boolean>(resolve=>{
    const waiting={helperRunId:charge.helperRunId,fileId:charge.fileId,attempt:charge.attempt,resolve,timer:setTimeout(()=>{if(chargeWaiting===waiting)chargeWaiting=null;resolve(false);},2000)};
    chargeWaiting=waiting;
    // The parent acks when its event loop is free, up to 2 s on a busy computer: a search in hand is answered meanwhile, not after.
    stepAside();
    try{process.send?.({type:"charge",purpose:admissionPurpose(),helperRunId:charge.helperRunId,fileId:charge.fileId,attempt:charge.attempt,bytes:charge.bytes,opening:charge.opening===true,checkpoint:true});}
    catch{clearTimeout(waiting.timer);if(chargeWaiting===waiting)chargeWaiting=null;resolve(false);}
  });
}
sendCharge.checkpointDone=()=>{
  try{process.send?.({type:"index-checkpoint-done"});}catch{/* the parent's close deadline still applies */}
};
function chargeAcked(ack:{helperRunId?:unknown;fileId?:unknown;attempt?:unknown;granted?:unknown}){
  const waiting=chargeWaiting;
  if(!waiting||ack.helperRunId!==waiting.helperRunId||ack.fileId!==waiting.fileId||ack.attempt!==waiting.attempt)return;
  clearTimeout(waiting.timer);chargeWaiting=null;waiting.resolve(ack.granted===true);
}
/** The writer's drain (1.11): while a step wants the log emptied (a tier at L = 32 B, a seal that did not truncate) the helper tells the
 * parent to hold readers off ({type:"wal-drain",on:true}), seals and truncates once per tick until the log is empty, then lifts it. The
 * hold is lifted on every path. An unanswered ack never wedges the helper: the parent logs MEMORY_INDEX_DRAIN_UNACKNOWLEDGED. */
const DRAIN_ACK_MS=5000;
const DRAIN_SEAL_TRIES=100;
let drainSeq=0;
const drainWaiters=new Map<number,()=>void>();
function sendDrain(on:boolean):Promise<void>{
  const requestId=++drainSeq;
  return new Promise<void>(resolve=>{
    const timer=setTimeout(()=>{drainWaiters.delete(requestId);resolve();},DRAIN_ACK_MS);
    drainWaiters.set(requestId,()=>{clearTimeout(timer);drainWaiters.delete(requestId);resolve();});
    try{process.send?.({type:"wal-drain",requestId,on});}catch{clearTimeout(timer);drainWaiters.delete(requestId);resolve();}
  });
}
/** q1024-recallreader: a start with no reset left the main process's index reader open. Before this helper renames the index set (a
 * damaged file going aside, index-wal.ts openRule) it asks the parent to close every handle it holds on it and to keep its reader shut
 * until this helper is ready. True only on the parent's own grant for THIS ask; refused, unanswered or a closed channel is false, and
 * the caller exits with nothing renamed (index.ts create). Longer than the parent's drain bound (index-reader.ts RESET_DRAIN_MAX_MS). */
const SETASIDE_ACK_MS=15_000;
let setAsideSeq=0;
let setAsideWaiting:{requestId:number;settle:(granted:boolean)=>void}|null=null;
function askSetAside():Promise<boolean>{
  const requestId=++setAsideSeq;
  return new Promise<boolean>(resolve=>{
    const settle=(granted:boolean)=>{if(setAsideWaiting?.requestId!==requestId)return;clearTimeout(timer);setAsideWaiting=null;resolve(granted);};
    const timer=setTimeout(()=>settle(false),SETASIDE_ACK_MS);
    setAsideWaiting={requestId,settle};
    try{if(!process.send)throw new Error("no parent");process.send({type:"index-setaside-request",requestId},(error:Error|null)=>{if(error)settle(false);});}
    catch{settle(false);}
  });
}
/** The deletion scrub's own drain asks a few times only: a reader that pins the log is a block the scrub timer backs off on (1 s to
 * 60 s), not something to poll. A grant still on its way is waited for inside those tries; one still refused at the end is rethrown. */
const SCRUB_DRAIN_TRIES=8;
async function holdAndSeal(target:MemoryIndex,scrub=false):Promise<boolean>{
  let truncated=false,deferred:unknown;
  await sendDrain(true);
  try{
    for(let tries=0;!exiting&&tries<(scrub?SCRUB_DRAIN_TRIES:DRAIN_SEAL_TRIES);tries++){
      try{deferred=undefined;if((await target.sealAndTruncate()).truncated){truncated=true;break;}}
      catch(error){if(!scrub||!isBgDeferred(error))throw error;deferred=error;}
      await new Promise<void>(resolve=>setTimeout(resolve,MAINTENANCE_POLL_MS));
    }
  }finally{await sendDrain(false);}
  if(deferred!==undefined)throw deferred;
  return truncated;
}
/** The durable stop this file holds, sent once per (file, seq) so the parent can run its overrun backoff and reset. */
let stopSentKey="";
function reportStop(target:MemoryIndex){
  const stop=target.stopInfo?.();if(!stop)return;
  const key=`${stop.fileId}:${stop.seq}`;if(key===stopSentKey)return;
  stopSentKey=key;process.send?.({type:"index-stop",stop} satisfies IndexStopMessage);
}
let segmentGateOwed=false;
/** One maintenance step, then the drain it asks for and the stop report. Every caller goes through here. */
async function maintain(target:MemoryIndex){
  const step=await target.maintenanceStep();
  if(step.ran!==null)stepsDone++;
  if(step.drain&&!exiting)await holdAndSeal(target);
  if(segmentGateOwed&&!exiting&&step.gateClear===true&&!step.drain){
    segmentGateOwed=false;
    process.send?.({type:"gate-clear"});
  }
  reportStop(target);
  if(!exiting&&!target.writerCheckOwed?.())stopHelperAdmission();
  return step;
}
/** A refused group can leave a live check, and vector work can leave a commit check. Neither may cross a batch acknowledgement. */
async function finishBatchAdmission(target:MemoryIndex):Promise<boolean>{
  while(!exiting&&target.writerCheckOwed?.()){
    try{await maintain(target);}catch(error){if(!isBgDeferred(error))throw error;}
    if(target.writerCheckOwed?.())await new Promise<void>(resolve=>setTimeout(resolve,MAINTENANCE_POLL_MS));
    // Reads need no write check: a search queued while the log is checked is answered between the steps (T4).
    await serveWaiting();
  }
  if(exiting)return false;
  await settleHelperAdmission(()=>!exiting);
  return !exiting;
}
function answerCapture(){
  if(exiting)return;
  const work=captures.shift();
  if(!work)return;
  try{process.send?.({type:"result",result:captureWork(work)});}
  catch(error){console.error(`capture rejected: ${describe(error)}`);process.send?.({type:"error",reason:"INVALID_MEMORY_WORK"});}
  lastActivity=Date.now();
}
// Capture is pure CPU work; index I/O and inference need not hold its result.
function wakeCaptures(){
  setImmediate(()=>{
    const waiting=(q:typeof queries[number])=>!cancelled.has(q.requestId)&&!expired(q);
    if((busy||maintenanceBusy)&&!queries.some(waiting)&&!activeQueries.some(waiting))answerCapture();
    else void drain();
  });
}
async function drain(){
  if(exiting||busy||maintenanceBusy)return;
  if((!index||!embeddings||!eligibility)&&!captures.length)return;
  if(!queries.length&&!captures.length&&(!batches.length||resetHeld()))return;
  busy=true;
  let queryBatchServed=false;
  try {
    while(!exiting){
      const readable=Boolean(index&&embeddings&&eligibility);
      const batchReady=readable&&batches.length>0&&!resetHeld();
      if(!(readable&&queries.length)&&!captures.length&&!batchReady)break;
      if(!batchReady)queryBatchServed=false;
      // Queries lead each drain. Sustained arrivals must still leave one slot
      // for a waiting index batch, then immediately return priority to queries.
      if(readable&&queries.length&&((!batchReady&&!captures.length)||!queryBatchServed)){
        await serveQueries();
        queryBatchServed=true;
      } else if(captures.length){
        // Told to stop: a capture still queued is not answered (answerCapture leaves it); the loop must not turn on it.
        if(exiting)break;
        // A capture is synchronous CPU: let the loop read any query that arrived since the last one, then answer it first.
        await yieldToMessages();
        if(exiting)break;
        if(readable&&queries.length){await serveQueries();continue;}
        answerCapture();
        queryBatchServed=false;
      } else if(index&&embeddings&&eligibility) {
        const batch=batches.shift()!;
        // The checked writer commits groups; a refusal (segment gate, merge floor, log over its cap, check owed) leaves the
        // unwritten remainder queued, runs one maintenance step, and waits one poll before the next try so the loop never spins.
        let written:Awaited<ReturnType<MemoryIndex["applyBatch"]>>;
        // One purpose from the batch's try to the end of the check a "check-owed" refusal asks for (q1025-idlestarve, as the scrub's drain
        // below): the check asked under "bg", an owner deletion's next try dropped that grant and the check asked again, ~1,000 asks a minute
        // on the real store, and the batch never moved. The purpose is returned before every wait and acknowledgement, as before (once).
        const restorePurpose=setAdmissionPurpose(batchPurpose(batch.records));
        let purposeHeld=true;
        const restore=()=>{if(purposeHeld){purposeHeld=false;restorePurpose();}};
        try{
        try{
          written=await index.applyBatch(batch.records);
          if(written.status==="done"||written.committed>0)stepsDone++;
        }
        // A refused batch is retried after the wait; a turn's search queued meanwhile goes first (fablehunt-1020q T4: recall waited behind
        // the retries of a refused batch, past RECALL_WAIT_MS, and the turn went out with no memory).
        catch(error){if(isBgDeferred(error)){batches.unshift(batch);if(exiting)return;restore();await new Promise<void>(resolve=>setTimeout(resolve,MAINTENANCE_POLL_MS));queryBatchServed=false;continue;}throw error;}
        // idle W1a: told to stop before its write was done, the unwritten rest stays queued for exitPrepared (written there only if stop() named it).
        if(exiting){if(written.status!=="done")batches.unshift({...batch,records:batch.records.slice(written.committed)});return;}
        if(written.status!=="done"){
          if(written.reason==="segment-gate"||written.reason==="merge-floor"||written.reason==="age-blocked"){
            restore();
            // These need the controller's durable/paced hold, not an internal
            // retry with busy held. Only the checked committed prefix gets a
            // receipt; the parent retains every remaining pending record.
            const scrubOwed=Boolean(index.deletionScrubPending?.());
            if(scrubOwed&&!scrubTimer)armDeletionScrub(SCRUB_STEP_GAP_MS);
            reportStop(index);
            if(!await finishBatchAdmission(index))return;
            process.send?.(withIo({type:"index-result",requestId:batch.requestId,failed:written.reason,committed:written.committed,
              embeddingStatus:"unavailable",scrubOwed,records:batch.records.slice(0,written.committed).map(r=>({id:r.id,version:r.version,deleted:r.deleted})),
              fsWriteBlocks:writtenBlocks(),ioBytes:walBytes(),
            }));
            if(written.reason==="segment-gate")segmentGateOwed=true;
            queryBatchServed=false;
            continue;
          }
          batches.unshift({...batch,records:batch.records.slice(written.committed)});
          // Told to stop: what was committed is written and counted; the rest was never started and stays the parent's to send again.
          if(exiting)return;
          // Only a check the log really owes keeps the batch's purpose (the witnessed loop). Every other refusal, and a "check-owed" that is
          // a write put off with no check owed, returns it first: the maintenance that follows is background work, as before.
          if(written.reason!=="check-owed"||!index.writerCheckOwed?.())restore();
          // r4.1 D10a: a group admission refused for the log's size drains it first (the maintenance step may have nothing to run).
          if(written.reason==="drain"){try{await holdAndSeal(index);}catch(error){console.error(`index drain failed: ${describe(error)}`);}}
          try{await maintain(index);}catch(error){console.error(`index maintenance failed: ${describe(error)}`);}
          restore();
          reportIo();
          await new Promise<void>(resolve=>setTimeout(resolve,MAINTENANCE_POLL_MS));
          queryBatchServed=false;
          continue;
        }
        }finally{restore();}
        // Return checked lexical-write reservations before awaiting model inference.
        if(!await finishBatchAdmission(index))return;
        // Rolled checkpoint versions use stepped maintenance; owner forgets owe the deletion scrub below.
        // While a failed pass waits out its back-off (purgeFailures), a batch must
        // not restart maintenance or cancel that timer; the back-off resets only when a pass completes.
        // (an owed pass included: maintain() may have finished the scrub that pass stopped for, so no scrub-done comes for it)
        if((index.maintenanceOwed()||rolledPassOwed)&&!index.deletionScrubPending?.()&&!purgeFailures)void purgeRolledCheckpoints();
        const alive=batch.records.filter(r=>!r.deleted&&!r.archived);let embeddingStatus="indexed";
        try {
          const vectors:number[][]=[];
          for(let at=0,step=indexSlice();!exiting&&at<alive.length;at+=step,step=indexSlice()){
            vectors.push(...await embeddings.embed(alive.slice(at,at+step).map(r=>r.text),serveWaiting));
            // a turn's search jumps ahead of the rest of this batch
            if(queries.length&&at+step<alive.length)await serveWaiting();
          }
          if(exiting)return;
          // the batch's vectors are one index transaction, as its words were
          await index.vectors(alive,embeddings.identity,vectors);stepsDone++;
        }
        catch {embeddingStatus="unavailable";}
        if(exiting)return;
        eligibility.warm([...new Set(alive.map(record=>record.scopeId))]);
        // Acknowledged at once: an owner forget's physical scrub was made a durable debt in the same index transaction as its removal
        // (index.ts upsert) and is drained by the scrub timer, one merge for every deletion so far; no batch waits on it (MEMDEL-SIMPLIFY-109).
        const scrubOwed=Boolean(index.deletionScrubPending?.());
        if(scrubOwed&&!scrubTimer)armDeletionScrub(SCRUB_STEP_GAP_MS);
        // the batch's writes, charged by the parent to the io-budget (fsWriteBlocks and ioBytes: see reportIo)
        if(!await finishBatchAdmission(index))return;
        process.send?.(withIo({type:"index-result",requestId:batch.requestId,embeddingStatus,scrubOwed,records:batch.records.map(r=>({id:r.id,version:r.version,deleted:r.deleted})),fsWriteBlocks:writtenBlocks(),ioBytes:walBytes()}));
        queryBatchServed=false;
      }
    }
  }catch(error){console.error(`index drain failed: ${describe(error)}`);process.send?.({type:"index-error",reason:"MEMORY_INDEX_FAILED"});}
  finally{busy=false;lastActivity=Date.now();}
}
/** The deletion scrub (index.ts scrubDeleted) runs on its own timer, apart from projection batches and after a restart with only the
 * durable debt: one merge command per step, at least 50 ms apart, deferring to searches, batches and captures for at most
 * MAINTENANCE_MAX_DEFER_MS; a lock backs off 1 s doubling to 60 s. The parent hears `scrub-done` when no debt is left. */
const SCRUB_STEP_GAP_MS=50, SCRUB_RETRY_MS=1000, SCRUB_RETRY_MAX_MS=60_000;
let scrubTimer:ReturnType<typeof setTimeout>|undefined,scrubFailures=0;
// Admission owes a permit, not a failed scrub attempt. Its delivery must
// wake this timer even when the requested retry crosses a minute boundary.
let scrubAwaitingGrant=false;
const scrubClock:MaintenanceClock={deferredSince:null};
function armDeletionScrub(delay:number){
  if(scrubTimer)clearTimeout(scrubTimer);
  scrubTimer=setTimeout(async ()=>{
    scrubTimer=undefined;
    // the scrub was finished elsewhere (maintain() runs it first): a pass that stopped for it resumes here instead
    if(exiting||!index?.deletionScrubPending?.()){if(!exiting&&index&&rolledPassOwed&&!purgeFailures)void purgeRolledCheckpoints();return;}
    if(resetHeld()||busy||maintenanceBusy){armDeletionScrub(MAINTENANCE_POLL_MS);return;}
    if(!maintenanceMayRun(scrubClock,busy||queries.length>0||batches.length>0||captures.length>0,Date.now())){
      armDeletionScrub(MAINTENANCE_POLL_MS);return;
    }
    let done=false,blocked=true,admissionDelay:number|undefined;
    scrubAwaitingGrant=false;
    const before=walBytes(),blocks=writtenBlocks();
    maintenanceBusy=true;
    try{
      // The drain a refused scrub step asks for is the same owner deletion: under the BG purpose its grant was dropped by the next
      // scrub pass and the debt never moved again (MAIN RULING 1114-MEMDEL-FIXTURE test). The ticket is returned when the pass ends.
      const restorePurpose=setAdmissionPurpose("owner-delete");
      try{
      done=await index.scrubDeleted();blocked=index.scrubBlocked;
      if(!done&&helperAwaitingGrant()){blocked=false;scrubAwaitingGrant=true;}
      // r4.1 D10b: a debt step the log's size refused is drained before the timer re-arms; a completed debt of a listed seq restarts the backfill.
      if(!exiting&&index.scrubDrain&&!(await holdAndSeal(index,true)))blocked=true;
      }finally{restorePurpose();}
      if(index.takeFillKick?.())void fillPostings();
    }
    catch(error){
      if(isBgDeferred(error)){blocked=false;scrubAwaitingGrant=true;admissionDelay=Math.max(SCRUB_STEP_GAP_MS,error.retryInMs);}
      else console.error(`deletion scrub failed: ${describe(error)}`);
    }
    finally{maintenanceBusy=false;void drain();}
    reportIo();
    // a rolled pass that stopped for this scrub (purgeRolledCheckpoints) resumes here, not on a clock (memv2 E6)
    if(done){scrubFailures=0;process.send?.({type:"scrub-done"});if((rolledPassOwed||rolledAgain||index.maintenanceOwed())&&!purgeFailures)void purgeRolledCheckpoints();return;}
    if(!blocked)scrubFailures=0;
    // Allow for the checkpoint copy on WAL-only meters and leave room for a checkpoint crossing the minute.
    const bytes=Math.max((writtenBlocks()-blocks)*BLOCK_BYTES,(walBytes()-before)*(ioMeterActive()?1:2));
    const gap=Math.ceil(bytes*IO_BUDGET_INTERVAL_MS/(IO_BUDGET_BYTES_PER_MINUTE-MEMW_TICK_TRUNCATE_BYTES));
    armDeletionScrub(admissionDelay??(blocked?maintenanceRetryDelayMs(++scrubFailures,SCRUB_RETRY_MS,SCRUB_RETRY_MAX_MS):Math.max(SCRUB_STEP_GAP_MS,gap)));
  },delay);
  scrubTimer.unref();
}
/** Entries one purge step examines, at most; each step also stops at ROLLED_CHECKPOINT_STEP_MS. */
const ROLLED_CHECKPOINT_EXAMINED=2048;
const ROLLED_CHECKPOINT_STEP_MS=10;
/** First wait after a failed pass (doubling to ROLLED_CHECKPOINT_RETRY_MAX_MS). A pass that found nothing left is not repeated on a
 * clock (memv2 E6): the safety net behind the fenced acknowledgements (worker-controller.ts) is the pass at every helper start and the
 * one the controller asks for ("purge-rolled") when an index acknowledgement was lost, so a version a race left behind does not stay. */
const ROLLED_CHECKPOINT_PASS_MS=5*60_000;
/** Longest wait between passes after repeated failures. */
const ROLLED_CHECKPOINT_RETRY_MAX_MS=60*60_000;
let purgeFailures=0;
let purging=false;
/** A pass was asked for and has not finished (memv2 E6): one that stopped for a deletion scrub, or that a lost acknowledgement asked for
 * while another ran, is owed until a pass reports done. maintenanceOwed() names only a merge, not a walk not started or part way. */
let rolledPassOwed=false,rolledAgain=false;
let passTimer:ReturnType<typeof setTimeout>|undefined;
/** Removes old checkpoint versions left in the index (MemoryIndex.purgeRolledCheckpoints), one bounded step at a time,
 * only while the helper has nothing else to do, until a pass finds none left; then not again until the next start or "purge-rolled". */
async function purgeRolledCheckpoints(){
  if(purging)return;
  purging=true;rolledPassOwed=true;rolledAgain=false;
  if(passTimer){clearTimeout(passTimer);passTimer=undefined;}
  const clock:MaintenanceClock={deferredSince:null};
  try{
    for(;;){
      const working=()=>busy||queries.length>0||batches.length>0||captures.length>0;
      await new Promise<void>(resolve=>setTimeout(resolve,working()?MAINTENANCE_POLL_MS:0));
      if(exiting||!index)return;
      if(resetHeld()||busy||maintenanceBusy){await new Promise<void>(resolve=>setTimeout(resolve,MAINTENANCE_POLL_MS));continue;}
      // The dedicated scrub timer owns pacing and lock backoff; this pass must not bypass it.
      if(index.deletionScrubPending?.())break;
      // Quiet: run. Busy: wait, but not past MAINTENANCE_MAX_DEFER_MS since the step was first put off, so sustained load
      // cannot starve the merge a deletion owes (the step is bounded and synchronous, so it cannot interleave with a search).
      if(!maintenanceMayRun(clock,working(),Date.now()))continue;
      maintenanceBusy=true;
      try{if((await index.purgeRolledCheckpoints({maxExamined:ROLLED_CHECKPOINT_EXAMINED,maxMs:ROLLED_CHECKPOINT_STEP_MS})).done){purgeFailures=0;rolledPassOwed=false;break;}reportIo();}
      catch(error){
        if(isBgDeferred(error)){await new Promise<void>(resolve=>setTimeout(resolve,MAINTENANCE_POLL_MS));continue;}
        console.error(`rolled checkpoint purge failed: ${describe(error)}`);
        // The segment limit is a stop of the checked writer now (maintenanceStep merges it clear); every failure backs off.
        purgeFailures++;
        break;
      }finally{maintenanceBusy=false;void drain();}
    }
  }finally{purging=false;reportIo(true);}
  // Deletions that arrived while the last merge ran are owed their own pass at once; a pass that found none left arms nothing (memv2 E6).
  // A failed pass waits (doubling), never 0: the owed merge is durable, so an immediate retry would fail the same way for ever.
  if(index&&!exiting&&(purgeFailures||((rolledAgain||index.maintenanceOwed())&&!index.deletionScrubPending?.())))
    passTimer=setTimeout(()=>void purgeRolledCheckpoints(),purgeFailures?maintenanceRetryDelayMs(purgeFailures,ROLLED_CHECKPOINT_PASS_MS,ROLLED_CHECKPOINT_RETRY_MAX_MS):0);
  passTimer?.unref();
}
/** The postings of entries an earlier build indexed (postings.ts), filled newest first in steps of at most POSTINGS_STEP_MS, only while
 * the helper has nothing else to do (and never put off past MAINTENANCE_MAX_DEFER_MS). Each step commits where it got to. */
const POSTINGS_STEP_MS=10;
const POSTINGS_BUSY_RETRY_MS=1000;
let filling=false;
async function fillPostings(){
  if(filling)return;
  filling=true;
  const clock:MaintenanceClock={deferredSince:null};
  try{
    for(;;){
      const working=()=>busy||queries.length>0||batches.length>0||captures.length>0;
      await new Promise<void>(resolve=>setTimeout(resolve,working()?MAINTENANCE_POLL_MS:0));
      if(exiting||!index)return;
      if(resetHeld()||busy||maintenanceBusy){await new Promise<void>(resolve=>setTimeout(resolve,MAINTENANCE_POLL_MS));continue;}
      if(!maintenanceMayRun(clock,working(),Date.now()))continue;
      maintenanceBusy=true;
      try{
        const step=await index.fillPostings({maxMs:POSTINGS_STEP_MS});
        reportIo();
        if(!exiting&&step.drain&&index)await holdAndSeal(index); // r4.1: an oversize fill step the log's size refused
        if(step.done)break;
        // The write lock was taken: never wait for it here (the busy wait is synchronous); try again in a second.
        if(step.busy)await new Promise<void>(resolve=>setTimeout(resolve,POSTINGS_BUSY_RETRY_MS));
      }
      catch(error){if(isBgDeferred(error)){await new Promise<void>(resolve=>setTimeout(resolve,MAINTENANCE_POLL_MS));continue;}console.error(`postings fill failed: ${describe(error)}`);break;}
      finally{maintenanceBusy=false;void drain();}
    }
  }finally{filling=false;reportIo(true);}
}
/** The word table in age order (age-index.ts, 1.0.3 lane 2): once every record has its key (the main database's build row), the helper
 * copies the index newest first into the second word table in steps of at most AGE_FILL_STEP_MS, only while it has nothing else to do,
 * and cuts over by rename when the walk ends; afterwards one sweep per start puts any row an older binary wrote at its key. The main
 * database is read through a handle of its own, read-only (never attached to the index connection: BEGIN IMMEDIATE would take its
 * write lock for every index write). Below the space it needs plus the reserve the fill waits and says so. */
const AGE_FILL_STEP_MS=10;
const AGE_FILL_BUSY_RETRY_MS=1000;
const AGE_FILL_KEYS_POLL_MS=5000;
const AGE_FILL_DISK_POLL_MS=30_000;
let authority:DatabaseSync|null=null,authorityPath="",agingIndex=false,ageNote="";
function openAuthority():DatabaseSync|null{
  if(authority)return authority;
  try{authority=openSqlite(authorityPath,{readOnly:true});authority.exec("PRAGMA busy_timeout=250");return authority;}
  catch{authority=null;return null;}
}
const recordKeysReady=(db:DatabaseSync)=>{try{return Number(db.prepare("SELECT ready FROM memory_record_keys_build WHERE id=1").get()?.ready??0)===1;}catch{return false;}};
function indexFreeBytes():number|null{try{const stat=statfsSync(dirname(indexPath));return Number(stat.bavail)*Number(stat.bsize);}catch{return null;}}
let indexPath="";
async function fillAgeIndex(){
  // (optional methods: tests stand a stub index in for the real one)
  if(agingIndex||typeof (index as Partial<MemoryIndex>|null)?.fillAgeIndex!=="function"||typeof (index as Partial<MemoryIndex>|null)?.sweepAgeRowids!=="function")return;
  agingIndex=true;
  const clock:MaintenanceClock={deferredSince:null};
  try{
    let sweeping=false;
    for(;;){
      const working=()=>busy||queries.length>0||batches.length>0||captures.length>0;
      await new Promise<void>(resolve=>setTimeout(resolve,working()?MAINTENANCE_POLL_MS:0));
      if(exiting||!index)return;
      if(resetHeld()||busy||maintenanceBusy){await new Promise<void>(resolve=>setTimeout(resolve,MAINTENANCE_POLL_MS));continue;}
      if(!maintenanceMayRun(clock,working(),Date.now()))continue;
      // The scrub's durable table cursor must stay attached to the same word tables until completion.
      if(index.deletionScrubPending?.()){await new Promise<void>(resolve=>setTimeout(resolve,AGE_FILL_BUSY_RETRY_MS));continue;}
      const main=openAuthority();
      if(!main){await new Promise<void>(resolve=>setTimeout(resolve,AGE_FILL_KEYS_POLL_MS));continue;}
      // The age fill and sweep are checked writes. They run only after a maintenance step that had nothing to do (ran === null) on a
      // writer that is neither stopped nor owing a check, with the segment gate clear; a missing gateClear is not clear.
      if(typeof index.maintenanceStep==="function"){
        // Exclusive with the batch loop (drain() returns while busy): one writer step at a time. Work that arrived meanwhile is picked up after.
        if(busy)continue;
        busy=true;let step:Awaited<ReturnType<typeof maintain>>;
        try{step=await maintain(index);}
        catch(error){console.error(`index maintenance failed: ${describe(error)}`);step={ran:null} as Awaited<ReturnType<typeof maintain>>;}// a failed pass waits one poll like a refused one (the hold was released by holdAndSeal)
        finally{busy=false;lastActivity=Date.now();if(queries.length||batches.length||captures.length)void drain();}
        if(exiting)return;
        if(step.ran!==null||step.gateClear!==true||index.writerStopped()||index.writerCheckOwed()){await new Promise<void>(resolve=>setTimeout(resolve,MAINTENANCE_POLL_MS));continue;}
      }
      try{
        if(index.ageFillOwed()&&!sweeping){
          // every record keyed first: the fill walks the key table
          if(!recordKeysReady(main)){await new Promise<void>(resolve=>setTimeout(resolve,AGE_FILL_KEYS_POLL_MS));continue;}
          const step=index.fillAgeIndex(main,{maxMs:AGE_FILL_STEP_MS,freeBytes:indexFreeBytes});
          reportIo();
          if(step.waiting==="disk"){if(ageNote!=="disk"){ageNote="disk";console.error("age fill waiting for disk space");process.send?.({type:"index-note",note:"waiting for disk space"});}await new Promise<void>(resolve=>setTimeout(resolve,AGE_FILL_DISK_POLL_MS));continue;}
          if(ageNote){ageNote="";process.send?.({type:"index-note",note:""});}
          if(step.busy||(step as {waiting?:string}).waiting==="gate"){await new Promise<void>(resolve=>setTimeout(resolve,AGE_FILL_BUSY_RETRY_MS));continue;}
          if(step.done){sweeping=true;process.send?.({type:"index-aged"});}
          continue;
        }
        // in age order: the sweep of the copied-binary case, once per start
        const swept=index.sweepAgeRowids(main,{});
        reportIo();
        if(swept.busy||(swept as {waiting?:string}).waiting==="gate"){await new Promise<void>(resolve=>setTimeout(resolve,AGE_FILL_BUSY_RETRY_MS));continue;}
        if(swept.done)break;
      }
      catch(error){if(isBgDeferred(error)){await new Promise<void>(resolve=>setTimeout(resolve,MAINTENANCE_POLL_MS));continue;}console.error(`age fill failed: ${describe(error)}`);break;}
    }
  }finally{agingIndex=false;reportIo(true);}
}
/** ONNX Runtime WebAssembly keeps about a gigabyte of linear memory for as long as the process lives, and that memory
 * cannot be handed back to the system. After this long without work the helper asks its parent for leave to exit; the
 * parent starts a new one when the next search or record arrives. Native ONNX Runtime is not affected. */
const DEFAULT_WASM_IDLE_EXIT_MS=5*60_000;
let warming=false, wasmIdleExitMs=DEFAULT_WASM_IDLE_EXIT_MS, lastActivity=Date.now(), exitRequested=false;
let idleTimer:NodeJS.Timeout|undefined;
const idleCheck=()=>{
  idleTimer=setTimeout(idleCheck,Math.min(15_000,Math.max(20,Math.floor(wasmIdleExitMs/4))));idleTimer.unref();
  if(exiting||resetHeld()||maintenanceBusy||exitRequested||!embeddings?.wasmResident||warming||busy||purging||filling||index?.deletionScrubPending?.()||queries.length||batches.length||captures.length)return;
  if(Date.now()-lastActivity<wasmIdleExitMs)return;
  exitRequested=true;process.send?.({type:"idle-exit-request"});
};
const startIdleCheck=()=>{if(idleTimer)clearTimeout(idleTimer);idleTimer=setTimeout(idleCheck,Math.min(15_000,Math.max(20,Math.floor(wasmIdleExitMs/4))));idleTimer.unref();};
/** The helper tick's current wait (50 ms while there is work, up to HELPER_TICK_IDLE_MAX_MS while quiet) and its wake for a message. */
const HELPER_TICK_IDLE_MAX_MS=60_000;
let helperTickMs=MAINTENANCE_POLL_MS, kickHelperTick:(()=>void)|null=null;
/** q1024-ckptquiet (field: "checkpoint failed: Error: BG_DEFERRED" every ~10 s, 10,370 lines): a checkpoint is not tried while the background write budget is
 * deferred (the parent's refusal still holds, helperAdmissionRetryMs), and a BG_DEFERRED thrown by the seal is the same "not now", never an error. Either way the
 * checkpoint is owed and runs when a grant arrives (the "bg-grant" message below: the budget opening), not on a timer. */
let checkpointOwed=false, owedTimer:ReturnType<typeof setTimeout>|null=null, owedTimerAt=0;
/** The wake: ONE timer at the parent's own retry time asks for a grant (a message, not a checkpoint attempt). A ticket runs the owed checkpoint (the "bg-grant" handler);
 * a refusal re-arms it at the new retry time. Nothing runs or logs in between. */
const writerGone=():boolean=>index?.opened?.()===false||index?.writerStopped?.()===true;
const armOwedCheckpoint=(ms:number):void=>{
  if(checkpointOwed&&writerGone())checkpointOwed=false;// a stopped writer never truncates: nothing is owed, so no wake is armed or kept
  if(!checkpointOwed||exiting||closingOnStop)return;
  if(owedTimer){if(Date.now()+ms>=owedTimerAt)return;clearTimeout(owedTimer);}
  owedTimerAt=Date.now()+ms;
  owedTimer=setTimeout(()=>{
    owedTimer=null;
    if(checkpointOwed&&writerGone())checkpointOwed=false;
    if(!checkpointOwed||exiting||closingOnStop||resetHeld())return;
    if(helperAdmissionRetryMs()>0){armOwedCheckpoint(helperAdmissionRetryMs());return;}
    void runCheckpoint().catch(error=>{console.error(`checkpoint failed: ${describe(error)}`);});
  },Math.max(1,ms));
  owedTimer.unref();
};
const runCheckpoint=async():Promise<{ok:boolean;deferred?:boolean}>=>{
  // Busy or held: an owed checkpoint is asked again shortly (the work in hand ends and nothing else would wake it).
  if(exiting||closingOnStop)return {ok:false};// shutdown: a late grant starts nothing
  if(resetHeld()||busy||maintenanceBusy){if(checkpointOwed)armOwedCheckpoint(1_000);return {ok:false};}
  if(helperAdmissionRetryMs()>0){checkpointOwed=true;armOwedCheckpoint(helperAdmissionRetryMs());return {ok:false,deferred:true};}
  maintenanceBusy=true;
  try{const ok=(await index?.sealAndTruncate())?.truncated??false;if(ok)checkpointOwed=false;
    else if(checkpointOwed)armOwedCheckpoint(60_000);// a stopped writer never truncates: armOwedCheckpoint drops it
    return {ok};}
  catch(error){if(!isBgDeferred(error))throw error;checkpointOwed=true;armOwedCheckpoint(helperAdmissionRetryMs()||60_000);return {ok:false,deferred:true};}
  finally{maintenanceBusy=false;}
};
process.on("message",async input=>{
  lastActivity=Date.now();
  kickHelperTick?.();
  if((input as {type?:string}|null)?.type!=="idle-exit")exitRequested=false;
  try {
    const message=input as {type?:string;requestId?:string;input?:unknown;records?:unknown;indexPath?:string;expectEntries?:boolean;modelDirectory?:string;fallbackModelDirectory?:string;strictModelRoot?:boolean;manifest?:ModelManifest;authorityPath?:string;wasmIdleExitMs?:number;segmentGateOwed?:unknown};
    // q1024-memsearch-fable: the owner started waiting on this helper's open: an ask the parent refused is made again now.
    if(message.type==="grant-retry"){clearHelperRetry();return;}
    if(message.type==="bg-grant"){
      const reply=input as {ticket:HelperTicket|null;retryInMs?:number};
      acceptHelperTicket(reply.ticket,reply.retryInMs);
      if(scrubAwaitingGrant&&index?.deletionScrubPending?.())armDeletionScrub(reply.ticket?SCRUB_STEP_GAP_MS:Math.max(SCRUB_STEP_GAP_MS,reply.retryInMs??SCRUB_STEP_GAP_MS));
      void drain();
      if(!reply.ticket&&checkpointOwed)armOwedCheckpoint(reply.retryInMs??60_000);
      if(reply.ticket&&checkpointOwed){if(owedTimer){clearTimeout(owedTimer);owedTimer=null;}void runCheckpoint().catch(error=>{console.error(`checkpoint failed: ${describe(error)}`);});}
      return;
    }
    if(message.type==="io-final-ack"){
      const ack=input as {generation?:unknown;sequence?:unknown};
      if(ack.generation===ioGeneration&&ack.sequence===ioFinalSequence)ioFinalAck?.();
      return;
    }
    if(message.type==="io-stop"){closingOnStop=true;const named=(input as {batch?:unknown}).batch;if(!exiting&&typeof named==="string")stopBatchId=named;await exitPrepared();return;}
    if(exiting&&message.type!=="charge-ack"&&message.type!=="wal-drain-ack"&&message.type!=="index-setaside-ack")return;
    if(message.type==="idle-exit"){
      if(busy||queries.length||batches.length||captures.length){exitRequested=false;return;}
      await exitPrepared();return;
    }
    if(message.type==="wal-drain-ack"){drainWaiters.get(Number((message as {requestId?:unknown}).requestId))?.();return;}
    if(message.type==="index-setaside-ack"){const ack=message as {requestId?:unknown;granted?:unknown};if(ack.requestId===setAsideWaiting?.requestId)setAsideWaiting!.settle(ack.granted===true);return;}
    // B5 hook (E-owned; added by memv2-D per MAIN-RULING 18:59Z): the main log is past its half gate. Statements here are autocommit, so no
    // snapshot outlives a step; closing the authority connection also ends any statement left unfinished. While the age fill runs it keeps
    // the connection it holds across its steps (each of its statements ends within its step); otherwise the next use reopens it.
    if(message.type==="wal-release"){if(authority&&!agingIndex){try{authority.close();}catch{/* already closed */}authority=null;}try{process.send?.({type:"wal-release-ack"});}catch{/* the parent restarts this helper at the bound */}return;}
    // r3.2.8 3.1: the parent drained its readers and wants this helper gone so a new one can start with R. Exit at once with NO close
    // (as exitNow, spec 1.7: no sqlite3_close, so no close checkpoint), whatever the helper is doing.
    if(message.type==="reset-exit"){exiting=true;process.exit(0);return;}
    if(message.type==="charge-ack"){chargeAcked(message as Record<string,unknown>);return;}
    if(message.type==="init"){
      if(typeof message.wasmIdleExitMs==="number"&&message.wasmIdleExitMs>=50)wasmIdleExitMs=message.wasmIdleExitMs;
      startIdleCheck();
      if(index||typeof message.indexPath!=="string"||typeof message.modelDirectory!=="string"||(!message.manifest||typeof message.authorityPath!=="string"))throw new Error("invalid initialization");
      eligibility=new MemoryEligibility(message.authorityPath!);
      // r3.2.8 3.2: an init that carries R ({resetId, resets, kind}) opens through trigger A / ignoreMarker / trigger B and writes reset_done = R.
      const sentReset=(message as {reset?:{resetId?:unknown;resets?:unknown;kind?:unknown}}).reset;
      const reset=sentReset&&typeof sentReset.resetId==="number"&&typeof sentReset.resets==="number"&&typeof sentReset.kind==="string"
        ?{resetId:sentReset.resetId,resets:sentReset.resets,kind:sentReset.kind as NonNullable<Parameters<typeof MemoryIndex.create>[1]["reset"]>["kind"]}:undefined;
      // r3.2.8-H.1 6: the open is announced first (the controller's streak counts an exit between this message and `initialised`).
      // MemoryIndex.create runs only in the send's callback: a closed channel (stop's disconnect) fails the callback and the helper exits 0.
      initializing=true;
      try{
        await new Promise<void>(resolve=>{
          if(!process.send){resolve();return;}
          try{process.send({type:"index-opening"},(error:Error|null)=>{if(error){process.exit(0);return;}resolve();});}
          catch{process.exit(0);}
        });
        index=await MemoryIndex.create(message.indexPath,{charge:sendCharge,keepGoing:()=>!exiting||stopBatchAsk!==null,...reset?{reset}:{setAside:askSetAside,expectEntries:message.expectEntries===true}});// the index owns its log reader (opened after its handle, closed after it)
        // A fresh file can be waiting for its first admitted schema transaction. Never expose absent tables as initialized.
        while(!exiting&&typeof index.opened==="function"&&!index.opened()&&!index.writerStopped()){
          try{await index.init();}catch(error){if(!isBgDeferred(error))throw error;}
          if(!index.opened())await new Promise<void>(resolve=>setTimeout(resolve,MAINTENANCE_POLL_MS));
        }
        if(exiting)return;
        // The 50 ms tick (1.11): seal and truncate whenever the log is over its tick line. 1.0.22 idle: a tick that finds the helper quiet
        // (no queue, no owed check, no background pass) doubles its wait up to HELPER_TICK_IDLE_MAX_MS; any message brings it back to 50 ms.
        segmentGateOwed=message.segmentGateOwed===true;
        let tickTimer:NodeJS.Timeout|undefined;
        const armTick=(ms:number)=>{if(tickTimer)clearTimeout(tickTimer);tickTimer=exiting?undefined:setTimeout(runTick,ms);tickTimer?.unref();};
        const runTick=()=>{
          tickTimer=undefined;
          // A waiting search goes first: the tick starts again 50 ms after the queue is empty (T4).
          if(exiting)return;
          if(resetHeld()||busy||maintenanceBusy){armTick(MAINTENANCE_POLL_MS);return;}
          if(queries.length>0){helperTickMs=MAINTENANCE_POLL_MS;void drain();armTick(MAINTENANCE_POLL_MS);return;}
          maintenanceBusy=true;
          void (async()=>{
            let quiet=false;
            try{
              await index?.tick?.();
              const owed=!exiting&&Boolean(segmentGateOwed||index?.writerCheckOwed?.());
              if(segmentGateOwed||owed&&!agingIndex)await maintain(index!);
              if(index?.writerStopped?.())segmentGateOwed=false;
              quiet=!owed&&!filling&&!purging&&!agingIndex&&!warming&&!queries.length&&!batches.length&&!captures.length;
            }catch(error){console.error(`index tick failed: ${describe(error)}`);}
            finally{maintenanceBusy=false;void drain();helperTickMs=quiet?Math.min(helperTickMs*2,HELPER_TICK_IDLE_MAX_MS):MAINTENANCE_POLL_MS;armTick(helperTickMs);}
          })();
        };
        kickHelperTick=()=>{if(helperTickMs===MAINTENANCE_POLL_MS)return;helperTickMs=MAINTENANCE_POLL_MS;if(tickTimer)armTick(MAINTENANCE_POLL_MS);};
        armTick(MAINTENANCE_POLL_MS);
        authorityPath=message.authorityPath!;indexPath=message.indexPath;
        // q1024-memcapture ruling L: an index whose open never passed (a durable stop found at the open, such as the one a stop left while
        // the open was pending) has none of the open's tables. No purge, postings, age fill or scrub runs on it: `initialised` below reports
        // its stop and the controller's overrun reset replaces the file (worker-controller.ts settleOverrun). Before, postingsOwed threw
        // "no such table: posting_todo" here, every start failed and was killed, and no capture landed again.
        const openPassed=typeof index.opened!=="function"||index.opened();
        // Owner-authored continuity is never part of the shared index: drop any an earlier build wrote.
        if(openPassed)try{await index.purgeRecords(eligibility.pipRecordIds());}catch{/* retried at the next open */}
        if(exiting)return;
        if(openPassed){
          void purgeRolledCheckpoints();
          // (optional call: tests stand a stub index in for the real one)
          if(index.postingsOwed?.())void fillPostings();
          // (optional call, as above) the age order of the word table, and the sweep that follows it
          void fillAgeIndex();
        }
        embeddings=new MemoryEmbeddings(message.modelDirectory,message.manifest,{fallbackDirectory:typeof message.fallbackModelDirectory==="string"?message.fallbackModelDirectory:undefined,strictRoot:message.strictModelRoot===true});
        // The model's vectors go resident here (bounded; never refused for size, q1022 recallperf item 4). A failed read leaves them read per search.
        try{index.prepareModel(embeddings.identity);}catch{/* the table is read per search instead */}
        const scrubOwed=openPassed&&Boolean(index.deletionScrubPending?.());
        if(scrubOwed)armDeletionScrub(0);
        reportStop(index);
        if(reset){
          try{if(!stopMarkerPresent(message.indexPath))writeSidecar(message.indexPath,"-walstop",{kind:"unknown"},true);}
          catch{exiting=true;process.exit(1);return;}
          resetHoldPath=message.indexPath;
        }
        process.send?.(withIo({type:"initialised",reset:index.rebuilt,resetDone:index.resetDone(),walOverStop:index.stopInfo(),stop:index.stopInfo(),wasm:embeddings.backend==="wasm",scrubOwed}));
      }finally{initializing=false;}
      return;
    }
    // Load the model and run one small inference, then say so. Until "model-ready" a search still gets its words (the parent's
    // cutoffs); nothing waits on this. Native too (q1024-memspeed): its lazy load verifies and loads the model inside the owner's first query.
    if(message.type==="warm"){
      if(embeddings&&!warming){
        warming=true;
        void embeddings.warm().then(()=>{lastActivity=Date.now();process.send?.({type:"model-ready"});},error=>{console.error(`model warm-up failed: ${describe(error)}`);}).finally(()=>{warming=false;});
      }
      return;
    }
    // The reader asks for a checkpoint when the log is over its threshold and no scan snapshot is open (index-reader.ts).
    // The number scrub's settle (scrub-pass.ts) asks once for the end of its rewrite: one merge of the word index and a truncated log.
    if(message.type==="checkpoint"&&message.requestId&&(message as {finishRewrite?:boolean}).finishRewrite===true){
      let ok=false;try{if(!resetHeld()&&!busy&&!maintenanceBusy){maintenanceBusy=true;try{ok=(await index?.finishRewrite?.())??false;}finally{maintenanceBusy=false;}}}catch(error){console.error(`rewrite finish failed: ${describe(error)}`);}
      process.send?.(withIo({type:"checkpoint-result",requestId:message.requestId,ok}));return;
    }
    if(message.type==="checkpoint"&&message.requestId){
      let ok=false,deferred=false;try{({ok,deferred=false}=await runCheckpoint());}catch(error){console.error(`checkpoint failed: ${describe(error)}`);}
      process.send?.(withIo({type:"checkpoint-result",requestId:message.requestId,ok,...deferred?{deferred:true}:{}}));return;
    }
    // The controller lost an index acknowledgement (worker-controller.ts askRolledPass): walk for versions a race left behind, once. A
    // failed pass keeps its back-off (a batch does not restart it either).
    // Asked while a pass runs, its cursor may be past what the lost acknowledgement left behind: one more pass follows that one.
    if(message.type==="purge-rolled"){if(purging)rolledAgain=true;else if(index&&!purgeFailures)void purgeRolledCheckpoints();return;}
    if(message.type==="cancel"&&message.requestId){scopeParts.drop(message.requestId);cancelled.add(message.requestId);if(cancelled.size>128)cancelled.delete(cancelled.values().next().value!);if(captures.length)wakeCaptures();return;}
    if(message.type==="scopes"&&message.requestId){const parsed=scopePartSchema.parse(message);scopeParts.add(message.requestId,parsed.part,parsed.ids);return;}
    if(message.type==="query"&&message.requestId){
      const {scopeSet,...query}=scopeParts.resolve(message.requestId,searchInputSchema.parse(message.input));
      if(scopeSet){
        if(!query.view)throw new Error("scope set without a view");
        // A cancelled query can still prime the next turn's search.
        adoptScopeSet(query.view,scopeSet);
      }else if(query.view&&isScopeSetHandle(query.view)){
        try{
          if(query.view.viewId!==`scopes:${query.view.digest}`)throw new RecallPreparationPending();
          scopeSetOf(query.view);
        }catch{
          process.send?.({type:"scope-set-needed",requestId:message.requestId});
          return;
        }
      }
      if(queries.length>=64){scopeParts.drop(message.requestId);throw new Error("queue full");}
      queries.push({requestId:message.requestId,input:query,enqueuedAt:performance.now()});if(chargeWaiting)stepAside();void drain();return;
    }
    if(message.type==="index"&&message.requestId){if((input as {grant?:HelperTicket}).grant)acceptHelperTicket((input as {grant:HelperTicket}).grant);if(batches.length>=2)throw new Error("index queue full");batches.push({requestId:message.requestId,records:indexBatchSchema.parse(message.records)});void drain();return;}
    if(captures.length>=2)throw new Error("capture queue full");
    captures.push(workSchema.parse(input));wakeCaptures();void drain();
  } catch(error) {
    console.error(`message rejected: ${describe(error)}`);
    // A refused search names itself, so the parent fails that search and logs it as recall, not as a capture result (1.0.4).
    const sent=input as {type?:string;requestId?:unknown}|null;
    const search=(sent?.type==="query"||sent?.type==="scopes")&&typeof sent.requestId==="string"?sent.requestId:undefined;
    if(search){scopeParts.drop(search);process.send?.({type:"error",reason:"INVALID_MEMORY_SEARCH",requestId:search});}
    else process.send?.({type:"error",reason:"INVALID_MEMORY_WORK"});
  }
});
// A send with no callback reports its failure as an "error" event on process, and with no listener that event ends the helper with
// code 1 before the close below. Murage closing the channel can land between two turns of this loop, so a report sent in that gap
// fails with EPIPE; the channel’s end of file follows on the next turn and "disconnect" exits immediately.
process.on("error",error=>{
  const code=(error as NodeJS.ErrnoException).code;
  if(code!=="EPIPE"&&code!=="ECONNRESET"&&code!=="ERR_IPC_CHANNEL_CLOSED")console.error(`message send failed: ${describe(error)}`);
});
let closingOnStop=false;
const underWay=()=>busy||maintenanceBusy||initializing;
const wait=(ms:number)=>new Promise<void>(resolve=>setTimeout(resolve,ms));

async function sealForExit():Promise<ExitSealOutcome>{
  if(resetHeld())return "unsealed:stopped";
  if(!index){stopHelperAdmission();return "clean";}
  await waitForHelperReply();
  const restore=setAdmissionPurpose("exit-seal");
  try{
    let refusalsOnStop=0;
    while(process.connected){
      const outcome=await index.prepareExit();
      if(outcome!=="unsealed:grant")return outcome;
      const answered=await waitForHelperReply();
      const retry=helperAdmissionRetryMs();
      if(answered&&helperHasReservedGrant())continue;
      const stopping=closingOnStop;
      if(stopping&&++refusalsOnStop>=2)return outcome;
      if(!answered&&!retry)return outcome; // native refusal, with no later admission offered
      await wait(retry);
      if(!stopping&&closingOnStop)refusalsOnStop=1;
    }
    return "unsealed:write";
  }finally{
    stopHelperAdmission();
    restore();
  }
}

async function exitPrepared(){
  if(exiting)return;
  exiting=true;
  const beat=()=>{if(process.connected)process.send?.({
    type:"io-closing",seq:stepsDone,blocks:writtenBlocks(),walBytes:walBytes(),busy:true,write:helperHasReservedGrant(),
  });};
  beat();
  const beats=setInterval(beat,2_000);
  let outcome:ExitSealOutcome;
  try{
    while(underWay()&&process.connected)await wait(MAINTENANCE_POLL_MS);
    // idle W1a: the batch stop() named (sent before io-stop, not yet written) is written before the seal; beats above keep reporting.
    const owed=stopBatchId?batches.find(batch=>batch.requestId===stopBatchId):undefined,target=index;
    if(owed&&target&&process.connected){
      const restore=setAdmissionPurpose(owed.records.length>0&&owed.records.every(record=>record.deleted&&!record.rolled)?"owner-delete":"bg");
      busy=true;
      try{const written=await stopBatchWrite(owed.requestId,from=>target.applyBatch(owed.records.slice(from)));if(written.status==="done"||written.committed>0)stepsDone++;}
      catch(error){console.error(`stop batch write failed: ${describe(error)}`);}
      finally{busy=false;restore();}
    }
    outcome=await sealForExit();
  }catch{outcome="unsealed:write";}
  finally{clearInterval(beats);}
  eligibility?.close();try{authority?.close();}catch{/* already closed */}
  if(ioGeneration&&process.connected&&process.send){
    const final=outcome==="clean"||outcome==="sealed";
    const receipt={...ioReceipt(writtenBlocks(),walBytes(),final),outcome,...final?{}:{reason:outcome.slice("unsealed:".length)}};
    ioFinalSequence=ioSequence;
    if(final)await new Promise<void>(resolve=>{
      const timer=setTimeout(done,500);
      function done(){clearTimeout(timer);ioFinalAck=null;resolve();}
      ioFinalAck=done;
      try{process.send!(receipt,(error:Error|null)=>{if(error)done();});}catch{done();}
    });
    else await new Promise<void>(resolve=>{
      try{process.send!(receipt,()=>resolve());}catch{resolve();}
    });
  }else reportIo(true);
  process.exit(0);
}
process.on("disconnect",()=>{exiting=true;reportIo(true);process.exit(0);});
process.on("uncaughtException",()=>{reportIo(true);process.exit(1);});
process.on("unhandledRejection",()=>{reportIo(true);process.exit(1);});
finishModuleBoot();
process.send?.({type:"ready"});
if(ioGeneration)reportIo(true);
