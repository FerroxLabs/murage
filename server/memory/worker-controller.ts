// Owed-capture idle admission producer and controller consumer owner: warm-capture.
// Grant producer owner: scperf-p1. Helper and WM grant consumers owner: scperf-p1.
import { checkpointCeiling, commitCeiling, ioMeterPageSize, ioMeterWallTime } from "../io-meter.ts";
import { indexStepFrames, readStopMarker } from "./index-wal.ts";
import { isBgDeferred, type BgDeferred } from "../bg-admission.ts";
import type { AdmissionTicket } from "../io-budget.ts";
import { waitForMemoryInferenceIdle } from "./extract.ts";
import { withHideInherit } from "../../shared/win-hide-child-process.mjs";
import { bundledModelDirectory, resolveMemoryModelDirectory } from "./model-location.ts";
import { setScrubRewriteFinisher } from "./scrub-pass.ts";
import "./model-adoption.ts";
import { checkpointDebtCount, jobOwesCheckpoint, moveSourceDebt, threadDebtMarker } from "./checkpoint-debt.ts";
import { CHECKPOINT_CHUNK_REASON, refreshMemoryCheckpoint } from "./consolidate.ts";
import { fork, type ChildProcess } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync,existsSync,lstatSync,statSync,unlinkSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { SPAWNED_PROXIES,SERVER_ROOT } from "../proxy-paths.ts";
import { DATA_DIR } from "../config.ts";
import { BACKGROUND_BUSY_MS, awaitWriterGate, database,isDatabaseBusy,transaction,withBusyBudget,writersHeldForIndexBuild } from "../database.ts";
import { BLOCK_BYTES, IO_BUDGET_BYTES_PER_MINUTE, ioBudget, withStatementReuse } from "../io-budget.ts";
import { claimMemoryJob, deferStaleMemoryWork, hasClaimableCaptureJob, hasClaimableMemoryJob, hasDueCaptureJob, heartbeatMemoryJob, isStaleMemoryPublication, nextMemoryJobDelay, notifyMemoryWork, onMemoryWork, onOwnerSave, publishMemoryWork, redriveTransientFailedJobs, releaseDeadProcessLeases, requeueStaleMemoryWork, STALE_MEMORY_REQUEUE_LIMIT } from "./jobs.ts";
import { memoryState } from "./repository.ts";
import { sendSearch, SCOPE_SET_MAX } from "./scope-set.ts";
import { scopeSetWire } from "./oneindex.ts";
import { queryClockMs, queryReplyMs, INDEX_BATCH_RECORDS, resultSchema, type IndexStopMessage,type MemoryWork,type MemorySearchInput,type MemorySearchResult } from "./worker-protocol.ts";
import { hasPendingProjection, pendingProjectionRecord, pendingProjectionRecords, rolledCheckpointSql } from "./projection.ts";
import type { ModelManifest } from "./embeddings.ts";
import { PIP_ALL_KINDS_SQL } from "./pip-kinds.ts";
import { claimSettleSweepPending, parkMaintenancePending, parkMaintenanceStep } from "./park.ts";
import { traceBacklog, traceIndexSlice, traceSlowStep } from "./claim-trace.ts";
import { turnTraceEnabled } from "../turn-trace.ts";
import { causeOf, forgetSwallowed, logSwallowed, makeStderrForwarder, type WorkerSubsystem } from "./worker-log.ts";
import { onStatusAsked, pagedScanWaitMs } from "./status-scan.ts";
import { flushMemoryCounters, memoryCounterFlushDelay, memoryCountersPending, onMemoryCounted, stepHealthScan } from "./health.ts";
import { stepRetentionScan } from "./retention.ts";
import { blockMemoryIndexReader, closeMemoryIndexReader, drainMemoryIndexReaders, indexScrubOwed, memoryIndexScansActive, RESET_DRAIN_MAX_MS, setIndexWriterDrain, setWalCheckpointRequester, unblockMemoryIndexReader } from "./index-reader.ts";
import { ownerFirst } from "../owner-first.ts";
import { registerWalReader, scrubWalAfterDelete } from "../wal-maintenance.ts";
import { serverQuitting } from "../quit-latch.ts";
import { forgetTurnCaptureJob, turnCaptureJobId } from "./turn-capture-jobs.ts";
import { startupReceiptsCommitted } from "./memory-revocation.ts";
import { CATCH_UP_WINDOW_MS } from "./recent.ts";
import { probeWakes, setWakeProbe } from "./wake.ts";
import { OVERRUN_K_UNKNOWN } from "./memw-steps.ts";
import { heldStep } from "../observe.ts";
import { probeIndexFile, type IndexProbe } from "./index-quarantine.ts";
import * as indexQuarantine from "./index-quarantine.ts";
import { ensureIndexOverrun, INDEX_OVERRUN_TABLE } from "./schema.ts";
import type { DatabaseSync } from "node:sqlite";
import { ChildIoReceipts } from "../io-child-receipts.ts";
import { markIoMeterUnknown } from "../io-meter.ts";
import { fileHead } from "../io-written.ts";
import { coverReceiptChanges, RECALL_CHANGE_SET } from "./recall-view-schema.ts";
import { OWE_RECEIPTS_SQL, oweReceiptsPage, type ReceiptKey } from "./recall-producers.ts";

/** MEMW 1.13: the index's durable stop and the reset that answers it, one row in the main database (schema.ts index_overrun). A stop the
 * helper reports is seen once per (file_id, seq); the k-th stop within INDEX_RESET_WINDOW_MS waits indexResetWaitMs(k) (the first at once,
 * then 1 h doubling to 24 h), fixed when the stop is seen; then the reset is requested, and resent at each helper start until a helper says
 * reset_done = R, which owes every receipt to the new index and completes the row in one transaction. No freeze: nothing clears `resets`
 * but the 7-day rule. While a reset waits or runs no index batch is formed. */
const HOUR_MS=3_600_000;
export const INDEX_RESET_WINDOW_MS=7*24*HOUR_MS;
export const INDEX_RESET_MAX_WAIT_MS=24*HOUR_MS;
/** A batch refused at the merge floor is asked again at the next helper start, and hourly. */
export const INDEX_MERGE_FLOOR_REASK_MS=HOUR_MS;
export function indexResetWaitMs(k:number):number{return k<=1?0:Math.min(2**(k-2)*HOUR_MS,INDEX_RESET_MAX_WAIT_MS);}
export type IndexStopReport=IndexStopMessage["stop"];
export interface IndexResetRequest{resetId:number;resets:number;kind:string}
const overrunReady=new WeakSet<DatabaseSync>();
function overrunRow():Record<string,unknown>|null{
  const db=database();
  if(!overrunReady.has(db)){
    // memcapture (1.0.24): a table that does not exist yet holds no reset. Its creation is a background write; refused on a spent minute,
    // it is read as no row (the next look creates it), never as a held index (settleOverrun fails closed on an error)
    try{ensureIndexOverrun(db);}catch(error){if(isBgDeferred(error)&&!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(INDEX_OVERRUN_TABLE))return null;throw error;}
    overrunReady.add(db);
  }
  return (db.prepare(`SELECT resets,reset_id,state,due_at,kind,stop_file_id,stop_seq,last_stop_at FROM ${INDEX_OVERRUN_TABLE} WHERE id=1`).get() as Record<string,unknown>|undefined)??null;
}
function randomResetId():number{const [hi,lo]=crypto.getRandomValues(new Uint32Array(2));return ((hi!&0x1fffff)*2**32+lo!)||1;}
function stoppedFileOwesDeletion():boolean{try{return indexQuarantine.indexFileOwesDeletion(join(DATA_DIR,"memory-index.db"));}catch{return true;}}
/** (1') A stop the helper reported. False when it is the stop already seen (it never counts twice). */
export function noteIndexStop(stop:IndexStopReport,now=Date.now()):boolean{
  return transaction(db=>{
    const row=overrunRow();
    // A retired word table, or a stopped file that still owes its deletion scrub, holds forgotten words: its reset is deletion work and
    // never waits the backoff (MAIN-RULING :44033). An unreadable file is read as owing.
    const retired=stop.reason===indexQuarantine.RETIRED_FTS_STOP||stoppedFileOwesDeletion();
    if(row&&String(row.stop_file_id)===String(stop.fileId)&&Number(row.stop_seq)===stop.seq){
      if(retired&&row.state==="waiting")db.prepare(`UPDATE ${INDEX_OVERRUN_TABLE} SET due_at=? WHERE id=1 AND due_at>?`).run(now,now);
      return false;
    }
    if(retired&&row){
      db.prepare(`UPDATE ${INDEX_OVERRUN_TABLE} SET reset_id=?,state='waiting',due_at=?,kind=?,stop_file_id=?,stop_seq=? WHERE id=1`).run(randomResetId(),now,stop.kind,stop.fileId,stop.seq);
      return true;
    }
    const recent=row!==null&&row.last_stop_at!==null&&now-Number(row.last_stop_at)<=INDEX_RESET_WINDOW_MS;
    // A missing row is an unknown history (a fresh table after a downgrade dropped it and an upgrade came back, or a fresh install: the two
    // look alike), never "no overruns": it fails closed at OVERRUN_K_UNKNOWN, the k of the largest multiplier (WP2's rule for a missing or bad
    // overrun_k). That first reset is still at once: an unknown history is no evidence of thrash, and the rebuild is already conservative.
    const k=row===null?OVERRUN_K_UNKNOWN:recent?Number(row.resets)+1:1;
    db.prepare(`INSERT INTO ${INDEX_OVERRUN_TABLE}(id,resets,reset_id,state,due_at,kind,stop_file_id,stop_seq,last_stop_at) VALUES(1,?,?,'waiting',?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET resets=excluded.resets,reset_id=excluded.reset_id,state='waiting',due_at=excluded.due_at,kind=excluded.kind,stop_file_id=excluded.stop_file_id,stop_seq=excluded.stop_seq,last_stop_at=excluded.last_stop_at`)
      .run(k,randomResetId(),now+(row===null?0:indexResetWaitMs(k)),stop.kind,stop.fileId,stop.seq,now);
    return true;
  });
}
/** MEMW r3.2.8 H.1 6: the helper's index would not open twice in a row and the file reads damaged or unsafe: ask for a reset of kind "open",
 * due now, in one transaction. A row already 'requested' is kept byte for byte (never a new reset id, due time or kind). `resets` is left as
 * it was; an absent row takes OVERRUN_K_UNKNOWN (as noteIndexStop). True when a row was written. */
export function requestIndexOpenReset(now=Date.now()):boolean{
  return transaction(db=>{
    const row=overrunRow();
    if(row&&row.state==="requested")return false;
    db.prepare(`INSERT INTO ${INDEX_OVERRUN_TABLE}(id,resets,reset_id,state,due_at,kind) VALUES(1,?,?,'requested',?,'open')
      ON CONFLICT(id) DO UPDATE SET reset_id=excluded.reset_id,state='requested',due_at=excluded.due_at,kind='open'`)
      .run(row===null?OVERRUN_K_UNKNOWN:Number(row.resets),randomResetId(),now);
    return true;
  });
}
/** (1b) The reset to send now, or null. A waiting row whose due_at has passed becomes requested (one transaction); due_at is never recomputed. */
export function indexResetDue(now=Date.now()):IndexResetRequest|null{
  const row=overrunRow();
  if(!row||(row.state!=="waiting"&&row.state!=="requested"))return null;
  if(row.state==="waiting"){
    if(now<Number(row.due_at))return null;
    transaction(db=>db.prepare(`UPDATE ${INDEX_OVERRUN_TABLE} SET state='requested' WHERE id=1 AND state='waiting' AND reset_id=?`).run(Number(row.reset_id)));
  }
  return {resetId:Number(row.reset_id),resets:Number(row.resets),kind:String(row.kind)};
}
/** A reset waits or runs: no index batch is formed. */
export function indexResetPending():boolean{const state=overrunRow()?.state;return state==="waiting"||state==="requested";}
/** When a waiting reset falls due (the tick wakes then), or null. */
export function indexResetWakeAt():number|null{const row=overrunRow();return row?.state==="waiting"?Number(row.due_at):null;}
/** Every receipt owed to a rebuilt index (the receipts stay the durable truth; the index holds no memory rows of its own). */
// memv2 lane A (MEMORY-V2-DESIGN 4.2 A10; owner of this producer: lane A, of the tick that calls it: lane E). The receipts are owed in
// pages of at most 256, in key order, each page ONE transaction and ONE 'receipts' range row of the recall journal (recall-producers.ts
// oweReceiptsPage through coverReceiptChanges).
//   - Inside the caller's transaction (completeIndexReset on the foreground path: MEMW r3.2.8b rule 1, "ONE transaction") every page
//     runs now, in that transaction: the reset turns 'complete' only with every receipt owed, as before, but the journal gets one range
//     row per 256 receipts instead of one row per receipt.
//   - Under a memory source: one page a call (it was 8 rows a call). A page the background allowance refuses is halved, down to 8.
//   - Otherwise (the helper's rebuilt notice): pages until the slice is spent, then "still owed"; a store of one page is done at once.
//   - A finished reset under a memory source (MAIN-RULING :18788 (1), then 2026-12-08T10:32Z): the same ONE transaction, under no source
//     (completeIndexReset); a busy database is tried again no sooner than RESET_PAGE_GAP_MS later (settleOverrun).
// After a crash the requested reset or the rebuild marker starts the idempotent pages again at the first key.
const REBUILD_RECEIPTS="memory:rebuild-receipts";
function rebuildPending(db:DatabaseSync){
  return !!db.prepare("SELECT 1 FROM transcript_index_state WHERE name=?").get(REBUILD_RECEIPTS);
}
function hasIndexedReceipts(db:DatabaseSync){
  return !!db.prepare("SELECT 1 FROM memory_projection_receipts WHERE lexical_status='indexed' LIMIT 1").get();
}
// A replacement looks ordinary on reopen. Record the debt before the helper can create it.
function markRebuildPending(db:DatabaseSync){
  if(hasIndexedReceipts(db)){
    db.prepare("INSERT OR IGNORE INTO transcript_index_state(name,done,cursor,skipped) VALUES(?,0,0,0)").run(REBUILD_RECEIPTS);
  }
}
const RESET_SLICE_MS=8,RESET_PAGE_MIN=8;
/** How soon a finished reset's closing transaction is tried again after a busy database (settleOverrun). */
export const RESET_PAGE_GAP_MS=4_000;
/** Receipts one index-result transaction writes at most. It stays the X3 slice (2,048; a busy slice is rolled back and the same slice is
 * written again, never halved: nopace :19310, recall-prod-x3-slices,
 * recall-prod-x3-r2-window W3 pins the drain at 480 bytes a row, and 256-receipt transactions measured 1,075). A10's bound on the
 * JOURNAL holds inside it: the transaction is written in chunks of RECALL_CHANGE_SET (256) receipts, each one 'receipts' range row, so
 * a full slice is at most 8 journal rows, and the room wait comes before every transaction. Named deviation from the design's
 * "256 receipts per transaction" for this one producer. */
const RECEIPT_PAGE_ROWS=2048;
const receiptResetCursors=new WeakMap<DatabaseSync,{tag:string;after:ReceiptKey|null;through:number;rows:number}>();
function oweReceiptsToNewIndex(db:DatabaseSync,tag="rebuilt"):boolean {
  const background=ioBudget.currentSource()?.startsWith("memory-")===true;
  if(db.isTransaction){
    let after:ReceiptKey|null=null;
    for(;;){
      const page=oweReceiptsPage(db,after,Number.MAX_SAFE_INTEGER);
      // (a store with no receipt at all still runs the one statement of old, which changes nothing: index-overrun.test.ts 8v counts it)
      if(page.done){if(page.after===null)db.prepare(OWE_RECEIPTS_SQL).run();return true;}
      after=page.after;
    }
  }
  let cursor=receiptResetCursors.get(db);
  if(!cursor||cursor.tag!==tag){cursor={tag,after:null,through:Number(db.prepare("SELECT max(rowid) n FROM memory_projection_receipts").get()?.n??0),rows:RECALL_CHANGE_SET};receiptResetCursors.set(db,cursor);}
  const state=cursor,started=performance.now();
  for(;;){
    let page:{after:ReceiptKey|null;done:boolean};
    // :18827 closing work keeps the background 50 ms lock wait (withoutSource dropped the source that picks it, database.ts:664)
    try{page=transaction(()=>{
      const next=oweReceiptsPage(db,state.after,state.through,state.rows);
      if(next.done&&rebuildPending(db))db.prepare("DELETE FROM transcript_index_state WHERE name=?").run(REBUILD_RECEIPTS);
      return next;
    },background?{busyMs:BACKGROUND_BUSY_MS,op:"reset-page"}:{});}
    catch(error){if(isBgDeferred(error)&&state.rows>RESET_PAGE_MIN){state.rows=Math.max(RESET_PAGE_MIN,Math.floor(state.rows/2));return false;}throw error;}
    state.after=page.after;
    if(page.done){receiptResetCursors.delete(db);return true;}
    if(background||performance.now()-started>=RESET_SLICE_MS)return false;
  }
}
/** (4) MEMW r3.2.8b rule 1: a helper whose start carried R said reset_done = R. ONE transaction: only a 'requested' row with reset_id = R
 * owes every receipt again and turns 'complete' ("done"); every other row (complete, waiting, another reset, none) is "none" and nothing
 * is written. Only "done" lets the caller remove the stop marker. A busy database throws (the caller keeps R and the tick tries again). */
export function completeIndexReset(resetDone:number):"done"|"none"{
  // q1025-realreset (MAIN-RULING 2026-12-08T10:32Z): under a memory source this was one 256-receipt page every RESET_PAGE_GAP_MS. A page
  // is 256 neighbours in KEY order, and the receipts lie in rowid order, so every receipt of a page is on a table leaf of its own: about
  // 1 MiB of log a page (not 50 KiB), 14-15 MiB a minute for an hour on Sean's 215,083 receipts, and the reader shut all that time. The
  // one transaction below writes each leaf once (38 MiB in all on the same data). It is still closing work: under no source, so the
  // background minute never refuses it, and with the background 50 ms lock wait (a busy database throws, the tick tries again).
  const background=ioBudget.currentSource()?.startsWith("memory-")===true;
  const complete=()=>transaction(db=>{
    const row=overrunRow();
    if(!row||Number(row.reset_id)!==resetDone||row.state!=="requested")return "none" as const;
    oweReceiptsToNewIndex(db);
    db.prepare("DELETE FROM transcript_index_state WHERE name=?").run(REBUILD_RECEIPTS);
    db.prepare(`UPDATE ${INDEX_OVERRUN_TABLE} SET state='complete' WHERE id=1`).run();
    return "done" as const;
  },background?{busyMs:BACKGROUND_BUSY_MS,op:"reset-complete"}:{});
  return background?ioBudget.withoutSource(complete):complete();
}
/** MEMW r3.2.8 3.1.4: the reset a new helper's `init` carries: the durable row while it is 'requested', else null. */
export function indexResetRequested():IndexResetRequest|null{
  const row=overrunRow();
  return row?.state==="requested"?{resetId:Number(row.reset_id),resets:Number(row.resets),kind:String(row.kind)}:null;
}
/** MEMW r3.2.8 point 4: after a drain that answered "stuck", the next drain waits at least this long. */
export const RESET_DRAIN_RETRY_MS=60_000;
/** Tests only: the stop marker's unlink and the directory fsync after "done" (index-quarantine.ts removeStopMarker does both; these
 * replace its file operations so a test can fail either one). Undefined = the real ones. */
export const resetCompletionIo:{unlink?:(file:string)=>void;fsyncDir?:(dir:string)=>void}={};

/** The helper owns the index writer: a checkpoint the reader asks for is answered within this, or counted as not done. */
export const CHECKPOINT_ACK_MS=5_000;
export const FINISH_REWRITE_ACK_MS=120_000;
export const MEMORY_IDLE_SWEEP_MS=30_000;
/** Child errors that mean the pipe to a helper is closed (the helper is going away). */
const PIPE_GONE=new Set(["EPIPE","ERR_IPC_CHANNEL_CLOSED","ECONNRESET"]);
/** How long a drained idle-started helper has to leave when asked, before the controller asks it again. */
export const MEMORY_IDLE_DRAIN_EXIT_MS=10_000;
/** Lane E owns the jobs topic's open probe (design 3.1, Astra final #8): pending work, or a checkpoint a born-complete job still owes.
 * A capture job is born complete, so its debt binding is the only row that says the roll is owed; both reads are O(1) seeks. */
export const JOBS_WAKE_PROBE_SQL=[
  "SELECT 1 FROM memory_jobs INDEXED BY memory_jobs_pending WHERE status IN ('pending','partial','deferred','leased') LIMIT 1",
  "SELECT 1 FROM memory_scope_bindings INDEXED BY memory_bindings_subject WHERE subject_type='system' AND subject_id='checkpoint-pending' LIMIT 1",
] as const;
const registerJobsWakeProbe=()=>setWakeProbe("jobs",db=>JOBS_WAKE_PROBE_SQL.some(sql=>db.prepare(sql).get()!==undefined));
// at import, so the probes of the first open already read it; start() registers it again after a test reset of the bus
registerJobsWakeProbe();
/** Queued consolidation drains at most once a second, as before. */
export const MEMORY_DRAIN_GAP_MS=1_000;
/** A due idle learning pass waits this long for running extractions before it runs beside them. */
export const IDLE_FAIR_AFTER_MS=15_000;
/** While the history upgrade runs (database.ts backgroundUpgradeRunning, the transcript backfill) the idle lanes (consolidation, reveals, procedure
 * review, continuity, lineage warming, the status figures) wait and look again this often (rc13 real-data run: idle scans beside the upgrade were
 * 25 of its 44 stalls over 250 ms, each read slowed by the upgrade's own I/O). */
export const UPGRADE_RECHECK_MS=5_000;
/** The most the idle lanes yield to one upgrade, counted from when they first found it running: an upgrade that never ends cannot starve them. */
export const UPGRADE_YIELD_MAX_MS=60*60_000;
/** A helper that has not initialised by then is killed and respawned with backoff. */
export const MEMORY_WORKER_INIT_MS=120_000;
/** MAIN-RULING 2026-11-22T19:35Z idle-relaunch (owner of this rule in the controller: cause-idlecap-fable; ledger side: scperf-p1). The boot
 * grant of a helper the controller starts by itself while the owner is idle, for captures that are already owed. It is admitted as
 * capture work, so it sits inside the idle allowance (the idle bar, 4 MiB, less 64 KiB) and leaves room in the same minute for the first capture. */
export const MEMORY_IDLE_BOOT_BYTES=512*1024;
/** After start(), when the helper is started for recall if nothing has started it yet. */
export const MEMORY_BOOT_WARM_MS=5_000;
/** While parking maintenance is still pending, an idle controller comes back this soon for its next bounded step. */
const PARK_STEP_MS=250;
/** A turn from acceptance to the prompt keeps the worker's claims, receipts and consolidation steps off the main thread for at most this long. */
export const TURN_HOLD_MAX_MS=3_000;
/** q1026-memperf3 (A): a turn between POST and engine start holds the next catch-up batch past TURN_HOLD_MAX_MS, up to this bound
 * (a turn that has not started by then is not starting: the catch-up goes on). */
export const CATCHUP_TURN_HOLD_MAX_MS=60_000;
/** Most row work one slice of a worker message applies on the main thread before it yields (its commit comes on top). */
export const WORKER_SLICE_MS=10;
/** H207c: the text digests of an index batch's live records, as sent (indexTexts). */
const textDigest=(text:unknown):string=>createHash("sha256").update(String(text)).digest("base64");
function sentTextDigests(records:ReadonlyArray<Readonly<Record<string,unknown>>>):Map<string,string>{
  return new Map(records.filter(r=>r.state!=="deleted").map(r=>[`${String(r.id)}\u0000${Number(r.version)}`,textDigest(r.text)]));
}
// Test-only: when `rowWorkCpuMs` is set, each receipt slice reports the CPU time of this thread for its row work (thread time, so a GC or
// helper thread of the same process never counts) (the loop WORKER_SLICE_MS
// bounds, not the commit). Null in production, where nothing is measured.
export const workerSliceTestHooks:{rowWorkCpuMs:((ms:number)=>void)|null}={rowWorkCpuMs:null};
/** How soon a step that met a held write lock tries again. */
const BUSY_RETRY_MS=250,SLICE_FAILED_RETRY_MS=60_000;
/** The helper's time for an index batch before it is taken for stuck: a minute per 256 receipts, as before, and five minutes for the
 * merges a batch at the segment gate waits for in the helper (worker.ts drain). */
const INDEX_BATCH_MS=(records:number):number=>300_000+60_000*Math.ceil(records/256);
/** 1.0.22 revokehealth item 8: a record whose index batch failed this many times, the last on its own, is held back from the index for a
 * while (q1026-kill-helperskips: held, never skipped for good). */
export const INDEX_RECORD_SKIP_AFTER=3;
/** q1026-kill-helperskips: the longest a held record waits before it is tried again (its wait doubles from SLICE_FAILED_RETRY_MS). */
const INDEX_RECORD_HOLD_MAX_MS=60*60_000;
/** 1.0.22 revokehealth item 4: notebook ticks (10 s) a refused sync waits out, doubling from 1 to at most this (2 min). */
const NOTEBOOK_BACKOFF_MAX_TICKS=12;
/** One full checked parent statement plus its WAL copy reserve. */
/** SEAN 1114-MEM-DELETE-IDLE-WINDOW: how long after an owner forget (or the debt marker read at boot) the physical erase counts as
 * non-idle work. A very large index can outlast it: the scrub then continues at the next forget, the next boot, or whenever the app
 * is active. Nothing here promises completion inside the window. */
/** These messages bypass the writer queue. A set-aside gates its marker separately after the reader drain. */
const HOLD_EXEMPT_MESSAGES:ReadonlySet<string>=new Set(["bg-grant-request","bg-grant-settle","ready","model-ready","checkpoint-result","query-result","scope-set-needed","index-error","charge","wal-drain","index-opening","index-setaside-request"]);
/** Durable checkpoint debt is revisited by one bounded controller tick. */
/** The least time between two timers armed for a capture claim during a background pause (capturePauseOpen, schedule). */
const CAPTURE_THROUGH_GAP_MS=250;
const CHECKPOINT_CHECK_RETRY_MS=500;
/** 1.0.22 idle: a debt no pass can move (a refused marker on a dormant thread) backs its retry off from 500 ms to this ceiling; any roll
 * or a change in the debt count starts again at 500 ms. */
export const CHECKPOINT_CHECK_MAX_MS=30*60_000;
/** A capture's own checkpoint that its publication could not finish (a restart lost the in-process
 * retry) keeps capture admission, so an idle minute drains it without another owner turn. The wait is bounded: past it the debt is
 * left to ordinary recovery (the next admitted active minute), never published unchecked. At most this many are carried at once. */
const CAPTURE_CHECKPOINT_OWED_MS=5*60_000, CAPTURE_CHECKPOINT_OWED_MAX=16;

const MEMORY_WORKER_STOP_GRACE_MS=5000, MEMORY_WORKER_KILL_WAIT_MS=500;
const MEMORY_WORKER_EXIT_WAIT_MS=5000, MEMORY_WORKER_EXIT_DISK_MS=5000;
// W2 stays quiet for 40 s. W8 advances on disk for 200 s, so Stop also needs a separate absolute limit.
const CHECKPOINT_STOP_QUIET_MS=45_000, MEMORY_WORKER_STOP_LIMIT_MS=240_000;
interface IdleAsk {
  child:ChildProcess;
  nextAsk:number;
  neededSince?:number;
  timer?:ReturnType<typeof setTimeout>;
}
interface WorkerExit {
  child:ChildProcess;
  stopAt?:number;
  stopDeadline?:number;
  haltQuietSince?:number;
  quiet:number;
  terminalAt?:number;
  killAt?:number;
  /** stop() closed this helper by disconnect, with no io-stop: an open grant of its does not stretch the grace (W-B5) */
  untold?:boolean;
  disk?:{at:number;files:string[];writes:bigint|undefined};
  diskProgressAt?:number;
  reset?:boolean;
  timer?:ReturnType<typeof setTimeout>;
  done:Promise<void>;
  resolve:()=>void;
}
/** r3.2.2 D1 conservative start: for the first T11 window after the controller starts, no checkpoint charge is granted (the helper runs no
 * checkpoint and its admission refuses writes at the bound; nothing is lost and no OVERRUN fires). */
export const CHARGE_START_HOLD_MS=60_000;
/** q1024-memsearch-fable: how long a turn's or a draft's announcement (warmForIntent) or the owner's own save counts as the owner waiting. */
export const OWNER_WAIT_MS=30_000;
/** How often one owner save is sent again at save time when the helper's answer did not name it (after that the tick's batches carry it). */
const OWNER_SAVE_TRIES=3;
/** MEMW r3.2.8 H.1: inside the start hold only a charge flagged `opening` (the index open's own check, open txns, seal and TRUNCATE) is
 * granted, 0 B at any time, a nonzero one only once the controller is OPEN_RESERVE_MIN_AGE_MS old, and at most OPEN_START_RESERVE bytes in
 * total per controller instance (memory only, as D1). Controllers are sequential per data dir (one per server, server/index.ts), so at most
 * 7 x 1 MiB reserve bytes fall in any 60 s window at any restart rate: below the T11 50 MiB line. */
export const OPEN_START_RESERVE=1_048_576;
export const OPEN_RESERVE_MIN_AGE_MS=10_000;
/** r3.2.4 A2.2 (owner G1): bytes granted to a charge and not yet matched by the helper's reported growth are a credit for this long, then
 * they expire (an expired credit only debits more: the fail-closed direction). */
export const CHARGE_CREDIT_MS=60_000;
/** Charge keys remembered per helper (each answered once); the oldest is forgotten past this, and a forgotten duplicate debits again. */
const CHARGE_KEYS_MAX=4096;
export class MemoryWorkerController {
  /** r3.2.4 A2.3: the conservative start is ONE synthetic full-window entry (the T11 window budget), stamped at controller start. It
   * ages out after CHARGE_START_HOLD_MS; nothing re-stamps it (a refused charge spends nothing and never extends the stall). After it the
   * grant follows spec section 4's charge rule (PARTA-BUILD-SPEC.md:272), which has no window rule beyond this start hold. */
  private readonly chargeStartEntry:{readonly at:number;readonly bytes:number}={at:performance.now(),bytes:IO_BUDGET_BYTES_PER_MINUTE};
  /** r3.2.6 A2': the current helper's first-seen run id and the charges it sent, keyed (helperRunId, fileId, attempt), each answered once. */
  private chargeRun:{child:unknown;runId:string|null;keys:Map<string,boolean>}={child:null,runId:null,keys:new Map()};
  /** Granted bytes not yet matched by reported growth, oldest first (r3.2.4 A2.2: the attempt is debited max(granted, actual)). */
  private chargeCredit:Array<{at:number;bytes:number}>=[];
  /** H.1 1: reserve bytes granted in this controller's start hold (never reset: one controller instance, one reserve). */
  /** H.1 4: the helper that got a charge refused inside the hold; its failed start is not backed off, it is respawned at the hold's end. */
  private holdRefusedChild:unknown=null;
  private exactRespawn=false;
  /** H.1 6: what the current helper did, for the open-exit streak. `own`: the controller ended it (never a qualifying exit). */
  private life:{child:ChildProcess;opening:boolean;charged:boolean;initialised:boolean;own:boolean;captureExpired?:boolean}|null=null;
  /** CPU-only capture needs the loaded helper, independently of index-open admission. */
  private captureReadyChild:ChildProcess|null=null;
  private childIo:{child:ChildProcess;receipts:ChildIoReceipts;last?:string}|null=null;
  private checkpointInFlight=false;
  private workerExit:WorkerExit|null=null;
  private releaseChild:((code?:number|null,signal?:string|null)=>void)|null=null;
  private idleAsk:IdleAsk|null=null;
  private openExitStreak=0;
  private killOwn(child:ChildProcess|null){if(child&&this.life?.child===child)this.life.own=true;child?.kill("SIGKILL");}
  /** Reported growth, less the unexpired credit it uses up (oldest first): what is left is debited. */
  private spendChargeCredit(growth:number):number{
    const now=performance.now();
    while(this.chargeCredit.length&&now-this.chargeCredit[0]!.at>=CHARGE_CREDIT_MS)this.chargeCredit.shift();
    let left=growth;
    while(left>0&&this.chargeCredit.length){
      const credit=this.chargeCredit[0]!,used=Math.min(credit.bytes,left);
      credit.bytes-=used;left-=used;
      if(credit.bytes<=0)this.chargeCredit.shift();
    }
    return left;
  }
  /** A charge, answered in the handler turn (r3.2.2 D1, r3.2.4 A2, r3.2.6 A2'): granted only for the current helper's first-seen run id,
   * a usable byte count and identity, after the start entry aged out; a granted charge is debited its bytes at grant, once per key; a
   * refused one debits nothing. The ack echoes the charge's three ids. */
  private answerCharge(child:unknown,charge:{fileId?:unknown;attempt?:unknown;bytes?:unknown;helperRunId?:unknown;opening?:unknown;purpose?:unknown}):boolean{
    const bytes=typeof charge.bytes==="number"&&Number.isFinite(charge.bytes)&&charge.bytes>=0?charge.bytes:null;
    const runId=typeof charge.helperRunId==="string"&&charge.helperRunId.length>0&&charge.helperRunId.length<=64?charge.helperRunId:null;
    if(this.chargeRun.child!==child)this.chargeRun={child,runId:null,keys:new Map()};
    if(this.chargeRun.runId===null&&runId!==null)this.chargeRun.runId=runId;
    const key=`${runId}\u0000${String(charge.fileId)}\u0000${String(charge.attempt)}`;
    const known=this.chargeRun.keys.get(key);
    if(known!==undefined)return known;
    const valid=bytes!==null&&runId!==null&&runId===this.chargeRun.runId&&typeof charge.fileId==="string"&&Number.isSafeInteger(charge.attempt);
    const granted=valid;
    if(granted){this.progressAt=Date.now();this.workerBytes+=bytes!;this.chargeCredit.push({at:performance.now(),bytes:bytes!});}
    this.chargeRun.keys.set(key,granted);
    if(this.chargeRun.keys.size>CHARGE_KEYS_MAX)this.chargeRun.keys.delete(this.chargeRun.keys.keys().next().value!);
    return granted;
  }
  /** MEMW 1.13: a stop or reset_done a helper reported, kept until its main-database write lands (a locked database: the tick tries again). */
  private stopSeen:IndexStopReport|null=null;
  private resetDoneSeen:number|null=null;
  private asideOwed=true;
  private settleOwnAside():void{
    if(!this.asideOwed||this.turnHeld()||writersHeldForIndexBuild())return;
    const path=join(DATA_DIR,"memory-index.db");
    try{
      this.asideOwed=indexQuarantine.settleResetAside(path,resetId=>{
        const row=overrunRow();
        if(!row||Number(row.reset_id)!==resetId)return "superseded";
        if(row.state!=="complete"||this.resetPending)return "open";
        const marker=readStopMarker(path);
        if(marker){
          // A cut after the closing commit may leave this reset's original marker beside its fresh file.
          if(marker.reason!==indexQuarantine.RETIRED_FTS_STOP||marker.fileId!==row.stop_file_id||
            marker.seq!==row.stop_seq||probeIndexFile(path,resetId)!=="holds-R")return "open";
          if(!this.removeResetMarker(null))return "open";
          this.scrubOwed=indexScrubOwed()!==false;
        }
        if(this.scrubOwed)return "open";
        const pending=database().prepare("SELECT 1 FROM memory_projection_receipts WHERE lexical_status IN ('pending','pending-archive','delete-pending') LIMIT 1").get();
        return !pending&&probeIndexFile(path,resetId)==="holds-R"?"proven":"open";
      })==="kept";
    }catch(error){logSwallowed("index",error);this.schedule(MEMORY_IDLE_SWEEP_MS);}
  }
  /** When a finished reset's closing transaction may be tried again after a busy database (RESET_PAGE_GAP_MS). */
  private resetPageAt=0;
  /** MEMW r3.2.8 3.1.4: the helper whose `init` carried reset R (only that helper's `initialised` can complete R). */
  private startReset:{child:ChildProcess;resetId:number}|null=null;
  /** MEMW r3.2.8 point 4: a reader drain before a reset-exit (or before a spawn with R) is running; a stuck one is retried no sooner than this. */
  private resetDraining=false;
  private resetDrainRetryAt=0;
  /** A batch answered `segment-gate` or `age-blocked` (held until gate-clear, or a helper start that says the gate is clear; owner 20:25Z:
   * age-blocked is held and retried like segment-gate and never starts a wal-drain) or `merge-floor` (asked again at the next helper start,
   * and hourly). */
  private batchHold:{reason:"segment-gate"|"age-blocked"|"merge-floor";until:number}|null=null;
  /** The status note while a reset waits or runs, or at the scale freeze: a code Settings says in words (memory-words.ts), never an error. */
  private overrunNote="";
  /** Writes what the helper reported (a finished reset first, then a stop), starts the drain before a due reset's reset-exit for a helper
   * whose start did not carry it, and says whether index batches are held. MEMW r3.2.8/8b/8c: a reset runs only at a helper start. */
  private settleOverrun(child:ChildProcess|null):boolean{
    let pending=true;
    try{
      if(this.resetDoneSeen!==null){
        const resetId=this.resetDoneSeen;
        // D-2 (MAIN-RULING 2026-12-08T11:44Z): the one synchronous closing transaction never starts under an owner turn or a writer hold
        // (an index build, a VACUUM), at the helper's message or on a tick; the release wakes the tick, which tries again.
        if(this.turnHeld()||writersHeldForIndexBuild()||performance.now()<this.resetPageAt)return true;
        this.resetPageAt=performance.now()+RESET_PAGE_GAP_MS;
        const result=completeIndexReset(resetId);
        // r3.2.8d D5: cleared once the transaction answered, before the unlink: a failed unlink never runs the transaction again.
        this.resetDoneSeen=null;
        if(result==="done"){this.resetPending=false;if(!this.removeResetMarker(child??this.child))return true;}
      }
      if(this.stopSeen){noteIndexStop(this.stopSeen);this.stopSeen=null;}
      const due=indexResetDue();
      // Only the reset this helper's start carried is skipped (it is running or closing it): a later stop on the same live helper has its
      // own reset id, and is drained and reset-exited like any other (ASTRA :32963).
      const carried=this.startReset?.child===child?this.startReset.resetId:null;
      if(due&&child&&this.child===child&&this.ready&&this.idleExit!==child&&due.resetId!==carried)this.drainThenResetExit(child);
      pending=indexResetPending();
    }catch(error){logSwallowed("index",error,isDatabaseBusy(error)?BUSY_RETRY_MS:undefined);}// fail closed: no batch until the row reads
    if(this.batchHold&&Date.now()>=this.batchHold.until)this.batchHold=null;
    this.overrunNote=pending?"MEMORY_INDEX_CHECKING":this.batchHold?.reason==="merge-floor"?"MEMORY_INDEX_SCALE_FREEZE":"";
    return pending||this.batchHold!==null;
  }
  /** MEMW r3.2.8b rule 1 / section 3, after "done" committed: unlink the marker (ENOENT is done), then fsync the directory, then unblock
   * the readers. An unlink failure (r3.2.8c M1): MEMORY_INDEX_RESET_UNLINK_FAILED, the planned-exit fields, reset-exit, readers left as they
   * are, and false (held). A directory fsync failure after the unlink IS done (the marker is gone from the namespace): logged, readers unblock. */
  private removeResetMarker(child:ChildProcess|null):boolean{
    let unlinked=false;
    try{
      indexQuarantine.removeStopMarker(join(DATA_DIR,"memory-index.db"),{
        unlink:file=>{try{(resetCompletionIo.unlink??unlinkSync)(file);}catch(error){if((error as {code?:unknown})?.code!=="ENOENT")throw error;}unlinked=true;},
        ...resetCompletionIo.fsyncDir?{fsyncDir:resetCompletionIo.fsyncDir}:{},
      });
    }catch(error){
      if(!unlinked){
        logSwallowed("index","MEMORY_INDEX_RESET_UNLINK_FAILED");
        if(child&&this.child===child)this.plannedResetExit(child);
        return false;
      }
      logSwallowed("index","MEMORY_INDEX_RESET_DIR_FSYNC_FAILED");
    }
    unblockMemoryIndexReader();
    return true;
  }
  /** The existing planned-exit fields (the idle exit's), then reset-exit: the helper exits at once with no close. */
  private plannedResetExit(child:ChildProcess){
    this.idleExit=child;this.captureReadyChild=null;this.ready=false;this.modelReady=false;this.initDeadline=Date.now()+MEMORY_WORKER_INIT_MS;
    try{child.send({type:"reset-exit"});}catch{this.killOwn(child);}
  }
  /** MEMW r3.2.8 3.1.2 / point 4: the main-process readers are drained (cancelled by the epoch move) before reset-exit; only "drained"
   * sends it. "stuck": MEMORY_INDEX_READER_STUCK, no reset-exit, readers stay blocked, tried again no sooner than RESET_DRAIN_RETRY_MS. */
  private drainThenResetExit(child:ChildProcess){
    this.runResetDrain(()=>{if(this.child===child&&this.ready&&this.idleExit!==child&&!this.stopping)this.plannedResetExit(child);});
  }
  private runResetDrain(then:()=>void){
    if(this.resetDraining||Date.now()<this.resetDrainRetryAt)return;
    this.resetDraining=true;
    void drainMemoryIndexReaders(RESET_DRAIN_MAX_MS,"reset-drain").then(verdict=>{
      this.resetDraining=false;
      if(this.stopping)return;
      if(verdict==="drained"){then();return;}
      logSwallowed("index","MEMORY_INDEX_READER_STUCK");
      this.resetDrainRetryAt=Date.now()+RESET_DRAIN_RETRY_MS;this.schedule(RESET_DRAIN_RETRY_MS);
    },error=>{this.resetDraining=false;logSwallowed("index",error);});
  }
  /** Readers stay blocked while the row is 'requested' (r3.2.8 3.1.5); a row that cannot be read keeps them blocked (fail closed). */
  private unblockUnlessResetRequested(){
    let requested=true;
    try{requested=indexResetRequested()!==null;}catch(error){logSwallowed("index",error,isDatabaseBusy(error)?BUSY_RETRY_MS:undefined);}
    // (q1024-recallreader: shut, not only left shut: a plain start leaves the reader open, and the row may have become 'requested' during it)
    if(requested)blockMemoryIndexReader("reset-row");else unblockMemoryIndexReader();
  }
  /** q1024-recallreader: whether the helper about to be forked may replace the index file set without asking: a reset is requested (it
   * runs trigger A or B), the stop marker is there (the set is stopped and a reset follows), or there is no regular index file that is
   * already a WAL database (it makes a new one, or finishes one). Then the reader is shut at the fork, as it always was. Anything that cannot be read says yes (fail closed). */
  private startHoldsReader(idle:boolean):boolean{
    const path=join(DATA_DIR,"memory-index.db");
    try{
      // (the first read of the reset row writes it; an idle start is made for owed captures, so that write is capture work too)
      if((idle?ioBudget.withSource("memory-capture",indexResetRequested):indexResetRequested())!==null)return true;
      if(indexQuarantine.stopMarkerPresent(path))return true;
      const stat=lstatSync(path,{bigint:true});
      if(!stat.isFile()||stat.isSymbolicLink())return true;
      // a file with no WAL header yet (empty, or cut short while a helper was making it) is finished by this start: nothing to read in it
      // (read through this process's own open handle when the reader has one: opening and closing the file here would drop its locks)
      const header=fileHead(path,20,stat);
      return header.length<20||header[18]!==2||header[19]!==2;
    }catch{return true;}
  }
  /** q1024-recallreader: the helper of a plain start found a set it must move aside and asks before it renames anything. Every handle this
   * process holds on the set is closed first (the reset's own drain, index-reader.ts drainMemoryIndexReaders: new opens refused, the
   * shared handle and the idle pool closed, the epoch moved so every running scan stops and gives its connection back). Granted only when
   * that drained and `child` is still the helper; from then the reader stays shut until this helper is ready or gone (the two places that
   * already open it again: `initialised` and the exit). Not drained: no grant (the helper exits with nothing renamed, a failed start under
   * the back-off) and the reader opens again. A drain that outlives its helper grants nothing: that helper's exit already decided the reader. */
  private answerSetAside(child:ChildProcess,requestId:unknown){
    const reply=(granted:boolean)=>{try{child.send({type:"index-setaside-ack",requestId,granted});}catch{/* the helper is gone: its exit opens the reader again */}};
    const current=()=>this.child===child&&!this.stopping&&this.idleExit!==child&&child.connected!==false;
    if(!current()||this.ready){reply(false);return;}
    const refuse=(error:unknown)=>{
      logSwallowed("index",error);
      if(current()){reply(false);this.unblockUnlessResetRequested();}
    };
    const grant=()=>{
      if(!current())return;
      if(writersHeldForIndexBuild()){this.deferForHold(grant);return;}
      try{markRebuildPending(database());reply(true);}
      catch(error){refuse(error);}
    };
    void drainMemoryIndexReaders(RESET_DRAIN_MAX_MS,"setaside").then(verdict=>{
      if(verdict==="drained")grant();
      else if(current())refuse("MEMORY_INDEX_READER_STUCK");
    },refuse);
  }
  /** A reset is due now: a helper is owed even with nothing to project. */
  private resetDueNow():boolean{try{return indexResetDue()!==null;}catch{return false;}}
  private child: ChildProcess | null=null;
  /** Every helper process forked and not yet seen to exit, also one a stop() let go after a kill that was not seen to land (this.child no longer names it). */
  private unjoined=new Set<ChildProcess>();
  private work: MemoryWork | null=null;
  private owner=randomUUID();
  private timer: ReturnType<typeof setTimeout> | null=null;
  private heartbeat: ReturnType<typeof setTimeout> | null=null;
  private scheduledAt=Infinity;
  private started=false;
  private ticking=false;
  /** A wake arrived while a tick ran: replayed when the tick ends, so it is not dropped (CLAIM-REDESIGN.md section 5). */
  private wakeOwed=false;
  private requested=false;
  private wakes=0;
  private unsubscribe:(()=>void)|null=null;
  private unregisterBytes:(()=>void)|null=null;
  /** The helper's writes, as it reports them (worker.ts reportIo: its process's fsWrite blocks, cumulative per process), kept as a
   * cumulative byte count across helpers for the io-budget's "memory-worker" source. A count below the last one is a new helper's. */
  private workerBytes=0;
  private workerBlocks=0;
  private deadline=0;
  private ready=false;
  private initDeadline=0;
  private initFailures=0;
  private respawnAt=0;
  private bootWarmTimer:ReturnType<typeof setTimeout>|null=null;
  /** The helper warmForIntent started, until it is ready or real work needs it: if it fails with no search waiting on it, only the log hears about it. */
  private warmStart:ChildProcess|null=null;
  private initWatch:ReturnType<typeof setTimeout>|null=null;
  /** The next time a warm may start a helper that never left on purpose, so one that keeps dying is not restarted by every key press. */
  private nextWarmAt=0;
  /** The helper that was allowed to exit because it held a WebAssembly model and had been idle (worker.ts). */
  private idleExit:ChildProcess|null=null;
  /** True from a planned idle exit until the next helper starts. */
  private idleExited=false;
  private stopping=false;
  /** Set once by haltHelper (the shutdown close or a restore's closeForSwap) and never cleared: no start() brings the helper back while the handover waits for it or after. */
  private halted=false;
  private indexing=false;
  private indexDeadline=0;
  private indexRequestId:string|null=null;
  /** The batch in flight: each record's projected state when it was sent ("id\u0000version" -> state). */
  /** Checkpoint requests the index reader sent to the helper and has not seen answered. */
  private checkpoints=new Map<string,(ok:boolean)=>void>();
  private indexSent=new Map<string,string>();
  /** H207c (q1026-landforget): the digest of the text each live record of the batch in flight was sent with ("id\u0000version" -> digest).
   * A Forget's commit rewrites a quoting record's text in place (memory-revocation.ts scrubForgottenSpans) and asks it indexed again: an
   * acknowledgement of the old text must not mark that version indexed, or the index keeps the forgotten words. */
  private indexTexts=new Map<string,string>();
  /** 1.0.22 revokehealth item 8: failed batches each record ("id\u0000version") was in, since its last acknowledged batch. */
  private indexFailures=new Map<string,number>();
  /** q1026-kill-helperskips: records held back after INDEX_RECORD_SKIP_AFTER failed batches ("id\u0000version" -> Date.now() they are tried again).
   * In memory only: nothing durable passes a record over, so a restart, or the hold running out, sends it again. */
  private indexHeld=new Map<string,number>();
  /** 1.0.22 revokehealth item 4: notebook ticks left to wait after a refused sync, and the current wait. */
  private notebookSkip=0;
  private notebookBackoff=0;
  /** Records the batch in flight sent as rollovers: their deleted acknowledgement never clears an owner forget's receipt. */
  private indexRolled=new Set<string>();
  /** The index owes a deletion scrub (index.ts scrubDeleted): a helper is kept running for it with nothing else to do. Read at start,
   * then told by the helper (initialised, index-result, scrub-done); the durable debt itself is the index's own marker. */
  private scrubOwed=false;
  private queries=new Map<string,{input:MemorySearchInput;sent:boolean;requestedAt:number;resent?:boolean;resolve:(value:MemorySearchResult)=>void;reject:(error:Error)=>void;cleanup:()=>void}>();
  /** One entry per subsystem, so one clean tick of the capture loop cannot hide a failing index and the reverse. The
   * newest entry is what `error` reports. */
  private errors=new Map<string,string>();
  get error():string|null{let last:string|null=null;for(const value of this.errors.values())last=value;return last;}
  set error(value:string|null){if(value===null)this.errors.clear();else this.setError("worker",value);}
  private setError(subsystem:string,code:string){this.errors.delete(subsystem);this.errors.set(subsystem,code);}
  private clearError(...subsystems:string[]){for(const subsystem of subsystems)this.errors.delete(subsystem);}
  /** A failure that used to be swallowed: it is named in the log, and it sets the subsystem's error unless it was only a held write lock. */
  private resetPending=false;
  /** q1026-capturewait: a reset owed by an initialised that a held turn deferred is tried on the first tick after, not after the background
   *  pause (capturePauseOpen). Once: the first try clears it, so a refused or unfinished reset waits for the pause like any other step. */
  private resetTryOwed=false;
  /** Mark every projection receipt as owed to a rebuilt index. False (and still owed) when the database stayed locked. */
  private applyIndexReset():boolean{
    this.resetTryOwed=false;
    if(!this.resetPending)return true;
    try{
      if(!oweReceiptsToNewIndex(database(),this.childIo?.receipts.generation??"rebuilt"))return false;
      this.resetPending=false;return true;
    }catch(error){this.swallowed("capture","helper","MEMORY_INDEX_RESET_FAILED",error);return false;}
  }
  /** The background pause (performance.now ms): every refusal keeps it up for the steps without a clock of their own (a helper message,
   *  a capture's delivery, maintenance, held sources, an index reset; a due capture goes through it, capturePauseOpen). q1026-batchfix:
   *  the families that have one wait only on their own refusal clock, never on another family's: a refused index receipt write on its own
   *  timer (indexing stays set, so no batch goes meanwhile), the checkpoint debt walk on checkpointRetryAt, the learning pass on
   *  nextConsolidationPoll, the lineage-warm and status-scan slices on their own timers. */
  private bgRetryAt=0;
  private checkpointRetryAt=0;
  private deferredCheckpoint:Promise<boolean>|null=null;
  private bgRetryDelay(error:BgDeferred):number{return error.reservationWait?error.retryInMs:Math.max(error.retryInMs,ioBudget.nextAdmissionMs());}
  /** 1.0.22 revokehealth item 5: a lineage-warm or status-scan slice that threw (deferred, busy, or failed) was never scheduled again, so the
   * warming or the figures stopped until something else woke them ("next=later" and nothing). It is tried again: when the budget admits it,
   * after the busy pause, or a minute later for any other failure (logged once a streak by worker-log, never a hot loop). */
  private sliceRetryMs(error:unknown):number{
    const delay=isBgDeferred(error)?this.bgRetryMs(error):isDatabaseBusy(error)?BUSY_RETRY_MS:SLICE_FAILED_RETRY_MS;
    logSwallowed("maintenance",error,delay);
    return delay;
  }
  private bgRetryMs(error:BgDeferred,family?:"checkpoint"|"learning"):number{
    const delay=this.bgRetryDelay(error),at=performance.now()+delay;
    this.bgRetryAt=Math.max(this.bgRetryAt,at);
    if(family==="checkpoint")this.checkpointRetryAt=Math.max(this.checkpointRetryAt,at);
    // the learning pass is tried again at its own deadline (owed, so the tick comes back for it then)
    else if(family==="learning"){this.nextConsolidationPoll=Math.max(this.nextConsolidationPoll,Date.now()+delay);this.consolidationDue=true;}
    // A byte grant alone cannot clear retained WAL debt; the helper's checkpoint still needs its own admission.
    if(ioBudget.backgroundRoom()>0&&!this.deferredCheckpoint){
      this.deferredCheckpoint=this.requestCheckpoint();
      void this.deferredCheckpoint.then(()=>{this.deferredCheckpoint=null;});
    }
    return delay;
  }
  /** The start's two recovery steps, each run once per start. Failed jobs whose cause says nothing about the conversation (the helper
   * died, a timeout) get their attempts back; C6: leases a dead process held are claimable now, not after their lease_until (bounded
   * pages; a live lease is never taken). A refused step (BgDeferred, C4) or a held write lock is retried by ONE timer at its named
   * time, replaced by a later refusal, never left for lease_until (the W13 restart stall: the release refused at boot, logged
   * next=later, and the dead lease held the thread's capture past the poll window). An arrival (wake) moves that one timer to now:
   * a restarted server is idle until its first turn, and the idle rule refuses BG writes until the roll. A retry that ran wakes the queue. */
  private bootSteps={redrive:true,release:true};
  private bootRecoveryTimer:ReturnType<typeof setTimeout>|null=null;
  private bootRecoveryNow=false;
  private bootRecovery(retry=true){
    if(this.bootRecoveryTimer)clearTimeout(this.bootRecoveryTimer);this.bootRecoveryTimer=null;this.bootRecoveryNow=false;
    if(!this.started||this.stopping)return;
    let retryMs:number|null=null,ran=0;
    const step=(key:"redrive"|"release",what:string,run:()=>number)=>{
      if(this.bootSteps[key])return;
      // idle-relaunch: a capture the previous process held is owed capture work. While idle its release is admitted as such (inside
      // the idle allowance); under the worker source the idle rule refuses it until the owner returns.
      const source=key==="release"&&ioBudget.admissionIdle()?"memory-capture":"memory-worker";
      // the capture family whatever lane armed the retry (a wake from a learning-lane arrival moves its timer to now in that lane)
      try{ioBudget.withSource(source,()=>{const n=run();this.bootSteps[key]=true;ran+=n;if(n)console.log(`[memory-worker] subsystem=capture ${what}=${n}`);});}
      catch(error){
        // its own delay, not bgRetryMs: an idle refusal names the roll, and pacing every claim to it would hold the owner's next
        // capture back after the owner's action has cleared idle (the arrival below retries this step at once instead)
        // row 56 / memv2-D B3: bgRetryDelay keeps a lock miss (reservationWait, 250 ms) short instead of waiting for the next minute
        if(isBgDeferred(error)){const delay=this.bgRetryDelay(error);logSwallowed("capture",error,delay);retryMs=Math.min(retryMs??delay,delay);}
        else if(isDatabaseBusy(error)){logSwallowed("capture",error,BUSY_RETRY_MS);retryMs=Math.min(retryMs??BUSY_RETRY_MS,BUSY_RETRY_MS);}
        else{logSwallowed("capture",error);this.bootSteps[key]=true;}
      }
    };
    step("redrive","redriven",()=>redriveTransientFailedJobs());
    step("release","released",()=>releaseDeadProcessLeases());
    if(retryMs!==null){this.bootRecoveryTimer=setTimeout(()=>{this.bootRecoveryTimer=null;this.bootRecovery();},Math.max(1,retryMs));this.bootRecoveryTimer.unref?.();}
    // a retry that ran wakes the queue; at start the start's own tail does (it wakes when a job is claimable)
    if(ran&&retry)this.wake();
  }
  /** 1.0.22 revokehealth item 8 (HIDDEN-COST H8): the batch in flight failed (the helper's index-error, or the helper went away while it
   * held the batch: a crash, or the kill past its deadline). Each record in it is counted; a record that has failed
   * INDEX_RECORD_SKIP_AFTER times, the last on its own, is held back so the records behind it are indexed. q1026-kill-helperskips (M18): the
   * hold runs out (SLICE_FAILED_RETRY_MS, doubling with each failure past the limit, at most INDEX_RECORD_HOLD_MAX_MS) and the record is sent
   * again, alone; it is never marked skipped on its receipt. A removal (sent as deleted: a forget, a rollover) is never held. */
  private indexBatchFailed(){
    const sent=[...this.indexSent];this.indexSent=new Map();
    if(this.indexFailures.size>4*INDEX_BATCH_RECORDS)this.indexFailures.clear();
    if(this.indexHeld.size>4*INDEX_BATCH_RECORDS)this.indexHeld.clear();
    for(const [key] of sent)this.indexFailures.set(key,(this.indexFailures.get(key)??0)+1);
    if(sent.length!==1)return;
    const [key,state]=sent[0]!,failures=this.indexFailures.get(key)??0;
    if(state==="deleted"||failures<INDEX_RECORD_SKIP_AFTER)return;
    this.indexHeld.set(key,Date.now()+Math.min(INDEX_RECORD_HOLD_MAX_MS,SLICE_FAILED_RETRY_MS*2**Math.min(failures-INDEX_RECORD_SKIP_AFTER,6)));
    logSwallowed("index","MEMORY_INDEX_RECORD_HELD");
  }
  /** A held record whose hold has not run out (one whose hold ran out is forgotten here, so it is sent again). A removal is never held: a
   * forget, revoke or restore flips the same version's receipt to delete-pending (memory-revocation.ts), and that removal goes at once. */
  private indexHeldNow(row:Record<string,unknown>):boolean{
    if(row.state==="deleted"||row.lexicalStatus==="delete-pending")return false;
    const key=`${String(row.id)}\u0000${Number(row.version)}`,until=this.indexHeld.get(key);
    if(until===undefined)return false;
    if(until>Date.now())return true;
    this.indexHeld.delete(key);return false;
  }
  /** The next pending records to index, at most `limit`, without the held ones (read past them, so held records never fill the page). */
  private pendingIndexRecords(limit:number,deletionsOnly:boolean|"removals"){
    if(!this.indexHeld.size)return pendingProjectionRecords(database(),limit,deletionsOnly);
    return pendingProjectionRecords(database(),limit+this.indexHeld.size,deletionsOnly).filter(row=>!this.indexHeldNow(row)).slice(0,limit);
  }
  /** When the earliest live hold runs out (null with none): the tick comes back then to send that record again. A hold that has run out
   * is forgotten here, so one whose record is no longer pending (written again, forgotten, indexed) never keeps the tick spinning. */
  private indexHeldWakeMs():number|null{
    let at=Infinity;const now=Date.now();
    for(const [key,until] of this.indexHeld){if(until<=now)this.indexHeld.delete(key);else at=Math.min(at,until);}
    return at===Infinity?null:Math.max(1,at-now);
  }
  private swallowed(log:WorkerSubsystem,subsystem:string,code:string,error:unknown){
    if(this.stopping)return;
    if(isBgDeferred(error)){
      const delay=this.bgRetryMs(error,subsystem==="checkpoint"?"checkpoint":subsystem==="consolidation"?"learning":undefined);
      logSwallowed(log,error,delay);this.schedule(delay);return;
    }
    if(isDatabaseBusy(error)){logSwallowed(log,error,BUSY_RETRY_MS);return;}
    logSwallowed(log,error);this.setError(subsystem,code);
  }
  // A turn from its acceptance until the engine has its prompt holds the worker's main-thread steps back
  // (PROPOSAL-v2 10.1 item 7; index.ts and turn-hold.ts), for at most TURN_HOLD_MAX_MS.
  private turnHolds=0;
  private turnHoldSince=0;
  /** The helper failInit killed: its exit is already counted as the failed start. */
  private failedStart:ChildProcess|null=null;
  /** Held from the turn's acceptance until the engine has the prompt; call the returned function then (or when the turn is gone). */
  holdForTurn():()=>void{
    if(this.turnHolds++===0)this.turnHoldSince=performance.now();
    this.warmAfterIdleExit();
    let released=false;
    return ()=>{if(released)return;released=true;if(--this.turnHolds<=0){this.turnHolds=0;this.wake();}};
  }
  /** True from the moment the helper reports its model loaded and warmed (one small inference run) until that helper ends.
   * Before it, a search is answered from words alone once its cutoff passes. Native helpers warm too (q1024-memspeed). */
  private modelReady=false;
  /** The warm-up request has been sent to this helper, or is owed to the next one when it initialises. */
  private warmSent=false;
  private warmOwed=false;
  get modelWarm():boolean{return this.modelReady;}
  /** Asks the helper to load its model and warm it, in the background: nothing waits for the answer ("model-ready"). */
  private requestWarm(child:ChildProcess){
    if(this.warmSent||this.modelReady||child.connected===false)return;
    this.warmSent=true;
    try{child.send({type:"warm"});}catch{this.warmSent=false;}
  }
  /** The owner is about to use the bot (the window took focus, the first key of a draft) or a turn is starting: have the helper's model
   * loaded and warm before recall asks. With memory active, a helper that is not running is started first; a live WebAssembly
   * helper whose model is not loaded yet is asked to load it. A warm failing is never the owner's problem: it logs, waits, and shows nothing. */
  warmForIntent(){this.ownerWaitUntil=Date.now()+OWNER_WAIT_MS;this.warm();}
  /** q1024-memsearch-fable (MAIN-RULING memint-5 H2): paused means paused. A warm (a turn starting, the window taking focus, the boot
   * timer) may start a helper only with memory active; one that left on its planned idle exit also comes back while memory still
   * captures. Never while memory is paused or off, and not while the mode cannot be read (a locked database means no warm this time:
   * never a failed turn, and no back-off, which would refuse the next search). */
  private warmStartAllowed():boolean{
    try{const mode=memoryState().mode;return mode==="active"||(this.idleExited&&mode==="capture");}
    catch(error){logSwallowed("recall",error,BUSY_RETRY_MS);return false;}
  }
  /** A search left waiting by a helper that went away on its planned exit starts the next helper, but never while memory is paused or
   * off (the search routes admit a search only with memory on, but the owner can pause between that check and the helper's exit). */
  private searchStartAllowed():boolean{
    try{const mode=memoryState().mode;return mode==="active"||mode==="capture";}
    catch(error){logSwallowed("recall",error,BUSY_RETRY_MS);return false;}
  }
  /** The warm itself. The boot timer calls it with no owner present: that start and its open stay background work. */
  private warm(){
    if(this.stopping||!this.started)return;
    if(this.child){if(this.ready)this.requestWarm(this.child);else{this.ownerNudge();this.warmOwed=true;}return;}
    // No helper at all counts too: one that never started (no job was owed at boot) is forked by the first search, and that cold
    // start outlasts the query deadline, so the first turn after a restart goes out with no recall (ALL.eld250 real legs).
    const now=Date.now(),failures=this.initFailures;
    if(now<this.respawnAt||(!this.idleExited&&now<this.nextWarmAt))return;
    if(!this.warmStartAllowed())return;
    try{
      this.nextWarmAt=now+MEMORY_IDLE_SWEEP_MS;
      this.warmOwed=true;
      this.spawn();
      this.warmStart=this.child;
    }catch(error){
      logSwallowed("recall",error);this.warmOwed=false;
      // spawn() shuts the index reader before it forks: a fork that threw must not leave recall shut out.
      if(!this.child){unblockMemoryIndexReader();if(this.initFailures===failures)this.waitBeforeNextStart();}
    }
  }
  private warmAfterIdleExit(){this.warmForIntent();}
  /** Sources whose capture was published while a turn held the worker: their derived work (extraction, consolidation) starts once the hold ends,
   * so the main thread does not begin it in the turn's setup window. The capture and its checkpoint are not delayed. */
  private heldCompletions=new Set<string>();
  /** q1025-idledrain (MAIN-RULING :18718 (2)): a held source the pacing gate refused is run again at the refusal's own time (the minute,
   * or its short step for a lock miss) and only while the minute has background room for it. On 24ddcc9c43 every tick ran the held
   * sources again (the refused run's end is an arrival, and the worker's own refusal time, bgRetryAt, is cleared by a capture or index
   * relief grant): on the owner's store, whose minute an owed capture had spent, the reveal capture read the learning fence
   * (reveal-capture.ts:314, 64 ms on that store) and was refused its write about 4 times a second, idle, for as long as the app ran. */
  private heldRetryAt=0;
  private heldRetryDue():boolean{return performance.now()>=this.heldRetryAt&&!(ioBudget.backgroundRoom()<=0);}
  /** The tick's timer for them: that time, and the next minute while this one has no room. */
  private heldRetryMs():number{return Math.max(CHECKPOINT_CHECK_RETRY_MS,this.heldRetryAt-performance.now(),ioBudget.backgroundRoom()<=0?ioBudget.nextAdmissionMs():0);}
  private flushHeldCompletions(){
    let count=0;
    for(const id of this.heldCompletions){this.completedSource(id);this.heldCompletions.delete(id);if(++count===2)break;}
  }
  private turnHeld(){return this.turnHolds>0&&performance.now()-this.turnHoldSince<TURN_HOLD_MAX_MS;}
  private turnStarting(){return this.turnHolds>0&&performance.now()-this.turnHoldSince<CATCHUP_TURN_HOLD_MAX_MS;}
  /** Stale requeues so far per job (id:source revision), since its last
   * publication or deferral (RED2K): a publication of the worker's result,
   * the stale deferral past the bound, or the worker's own deferral in
   * failWork (RED2L): each ends the lease cycle the count belongs to. In
   * memory: a restart resets the leases too, and an entry lives only between
   * a refused publication and the job's next settle. Bounded in size in case
   * a requeued job is cancelled by a newer source revision before it is
   * claimed again; the eviction is of the oldest entry, never the live job's
   * own (it is re-inserted as the newest on every requeue, RED2L). */
  private staleRequeues=new Map<string,number>();
  private consolidationAbort=new AbortController();
  /** Extractions that are RUNNING (admitted by the owner-first gate). An extraction still waiting for admission is in
   * `admissionWaiters`, not here: waiting is not work, and a steady stream of waiters must not keep the idle learning
   * lanes (consolidation, reveals, procedure review, evolution) from ever asking the gate (1.0.2 round-2 P2-A). */
  private consolidationTasks=new Set<Promise<void>>();
  private admissionWaiters=new Set<Promise<void>>();
  /** The idle learning pass that is running, if any (one at a time). */
  private idleTask:Promise<void>|null=null;
  /** When (performance.now) a due idle pass first found extractions running; past IDLE_FAIR_AFTER_MS it runs beside them. */
  private idleBlockedSince:number|null=null;
  private consolidationWake=false;
  /** Consolidation eligibility deadline (Date.now() ms): at most one scan per second, separate from the capture pacing deadline so capture wakes stay prompt. */
  private nextConsolidationPoll=0;
  /** A consolidation continuation is owed at nextConsolidationPoll (a run did work, or work arrived during it). */
  private consolidationDue=false;
  private notebookTimer: ReturnType<typeof setInterval> | null=null;
  private maintenanceTimer: ReturnType<typeof setInterval> | null=null;
  private maintenanceTask: Promise<void> | null=null;
  private continuityTask: Promise<void> | null=null;
  private nextBacklogTrace=0;
  private captureTimerAt=-Infinity;
  /** suitefix-c (io-budget.ts CAPTURE_FOREGROUND_SLICE_BYTES: capture runs at foreground priority; first seen after f864b13905, where a
   *  reply's capture stayed pending for the rest of the minute): the background pause (bgRetryAt) is set when the gate refuses some OTHER
   *  background step (a checkpoint refresh, maintenance, an index step). It never parks a capture that is due and has its own room: its
   *  claim tick runs at once. The timer for it is armed by schedule() alone, at most one per
   *  CAPTURE_THROUGH_GAP_MS whatever path asks (a held turn, an owner hold, a claim another gate refuses), so it is never a tick storm
   *  on a turn's start. That tick claims the capture and starts nothing else. An owed index reset does not close it (q1026-capturewait:
   *  a reset owed at a restart kept an owner's capture parked to the minute roll, renewed on every idle minute); that tick tries the reset
   *  first and claims the capture even if the reset is not finished, because no index batch starts before the reset is applied. A reset
   *  just owed with no capture due opens it once too (resetTryOwed): its first tick tries the reset and starts nothing else. */
  private capturePauseOpen():boolean{
    if(performance.now()>=this.bgRetryAt||this.work)return false;
    try{return ["capture","active"].includes(memoryState().mode)&&(this.resetTryOwed&&this.resetPending||hasClaimableCaptureJob()&&this.claimCapture(()=>ioBudget.backgroundRoom())>0);}
    catch{return false;}
  }
  private workCyclesSinceMaintenance=0;
  private options:{onNotebookSweep?:()=>void;onNotebookSync?:()=>unknown;onMaintenance?:(startup:boolean,signal?:AbortSignal)=>Promise<unknown>;continuityEligible?:()=>boolean;onContinuity?:(signal:AbortSignal)=>Promise<unknown>;modelDirectory?:string;wasmIdleExitMs?:number;manifest?:ModelManifest;onCompletedSource?:(jobId:string,signal:AbortSignal)=>Promise<unknown>;onIdleConsolidation?:(signal:AbortSignal)=>Promise<unknown>;onLineageWarm?:(yieldNow:()=>boolean)=>boolean;upgradeRunning?:()=>boolean;startHoldMs?:number};
  constructor(options:{onNotebookSweep?:()=>void;onNotebookSync?:()=>unknown;onMaintenance?:(startup:boolean,signal?:AbortSignal)=>Promise<unknown>;continuityEligible?:()=>boolean;onContinuity?:(signal:AbortSignal)=>Promise<unknown>;modelDirectory?:string;wasmIdleExitMs?:number;manifest?:ModelManifest;onCompletedSource?:(jobId:string,signal:AbortSignal)=>Promise<unknown>;onIdleConsolidation?:(signal:AbortSignal)=>Promise<unknown>;onLineageWarm?:(yieldNow:()=>boolean)=>boolean;upgradeRunning?:()=>boolean;startHoldMs?:number}={}){this.options=options;}
  get wakeCount(){return this.wakes;}
  /** While a writer hold is in force (the root-set VACUUM, an index build: database.ts holdWritersForIndexBuild) no background writer of this
   * controller starts on the serving thread (database.ts invariant 2): each deferred piece of work is resumed once the hold is released, by
   * ONE listener on the writer gate, never a poll. A resumed piece looks at the hold again and waits again if another began meanwhile. */
  private afterHold=new Set<()=>void>();
  private holdListening=false;
  private deferForHold(resume:()=>void){
    this.afterHold.add(resume);
    if(this.holdListening)return;
    this.holdListening=true;
    void awaitWriterGate().then(()=>{
      this.holdListening=false;
      const pending=[...this.afterHold];this.afterHold.clear();
      if(this.stopping)return;
      for(const run of pending){try{run();}catch(error){logSwallowed("maintenance",error);}}
    });
  }
  private readonly resumeWake=()=>{this.consolidationDue=true;this.wake();};
  private readonly resumeIndependent=()=>this.independentWork();
  private readonly resumeNotebook=()=>this.syncNotebooks();
  private readonly resumeStatusScan=()=>this.scheduleStatusScan(0);
  private readonly resumeLineageWarm=()=>this.scheduleLineageWarm(0);
  /** Worker messages that arrived during a writer hold, in arrival order: dispatched once it is released (bounded: the in-flight messages of one helper). */
  private heldMessages:Array<{child:ChildProcess;message:unknown}>=[];

  /** What the helper last said about the age order of the word table (1.0.3 lane 2, worker.ts fillAgeIndex): "" when nothing is in the way. */
  private indexNote="";
  status() {
    return {checkpointPending:checkpointDebtCount(database())>0,running:this.child!==null,ready:this.ready,indexing:this.indexing,queryCount:this.queries.size,error:this.error,errors:Object.fromEntries(this.errors),indexNote:this.overrunNote||this.indexNote};
  }

  private inferenceDeferred(jobId: string, signal: AbortSignal, result: unknown): void {
    if (!result || typeof result !== "object" || !("waitingFor" in result) || result.waitingFor !== "inference-slot") return;
    const waiter: Promise<void> = waitForMemoryInferenceIdle(signal).then(() => {
      if (!this.stopping && !signal.aborted) this.completedSource(jobId);
    }).catch(error => { if (!signal.aborted) this.swallowed("learning", "consolidation", "MEMORY_CONSOLIDATION_FAILED", error); })
      .finally(() => { this.admissionWaiters.delete(waiter); });
    this.admissionWaiters.add(waiter);
  }

  /** Notify the same derived-work hook after either capture publication path. `owner`: the owner's own save made it due (a raised
   * limit, index.ts memory configure), so it runs as that request under no background source, like an owner batch's receipts, and
   * the records it learned are indexed as the owner's saves (indexOwnerSave), not left to the paced background batches. */
  completedSource(jobId:string,owner=false){
    if(this.stopping||!this.options.onCompletedSource)return;
    const signal=this.consolidationAbort.signal;
    // Extraction is an engine call: it waits for the owner's turn, typing and an overloaded computer (owner-first.ts), never past the bound.
    const run=()=>owner?ioBudget.withoutSource(()=>this.options.onCompletedSource!(jobId,signal)).then(result=>{this.indexLearned(result);return result;})
      :ioBudget.withSource("memory-worker",()=>this.options.onCompletedSource!(jobId,signal));
    const finish=(set:Set<Promise<void>>,task:Promise<void>)=>{set.delete(task);this.wake();};
    // A run the pacing gate refused may have written nothing (not even its intent), so no poll would ever find the source again: it
    // is held for the next tick like a completion published under a turn hold.
    // q1025-idledrain (MAIN-RULING :18718 (2)): the refusal names its time and the held sources wait for it (heldRetryAt).
    const failed=(error:unknown)=>{if(isBgDeferred(error)&&!this.stopping){this.heldCompletions.add(jobId);this.heldRetryAt=Math.max(this.heldRetryAt,performance.now()+this.bgRetryDelay(error));}this.swallowed("learning","consolidation","MEMORY_CONSOLIDATION_FAILED",error);};
    if(ownerFirst.admit("memory-extract").admitted){
      const task:Promise<void>=new Promise<void>(resolve=>resolve(run().then(result=>{this.inferenceDeferred(jobId,signal,result);})))
        .then(()=>{this.clearError("consolidation");}).catch(failed)
        .finally(()=>finish(this.consolidationTasks,task));
      this.consolidationTasks.add(task);
      return;
    }
    // Waiting for the owner: tracked apart from running work. It moves into the running set only once admitted.
    const waiter:Promise<void>=ownerFirst.wait("memory-extract",signal).then(()=>{
      if(this.stopping)return;
      const task:Promise<void>=Promise.resolve().then(run)
        .then(result=>{this.inferenceDeferred(jobId,signal,result);this.clearError("consolidation");}).catch(failed)
        .finally(()=>finish(this.consolidationTasks,task));
      this.consolidationTasks.add(task);
    }).catch(error=>this.swallowed("learning","consolidation","MEMORY_CONSOLIDATION_FAILED",error))
      .finally(()=>{this.admissionWaiters.delete(waiter);});
    this.admissionWaiters.add(waiter);
  }

  /** Recovery is independent of mode, indexing, and both inference tasks. */
  private independentWork(startup=false) {
    // Runs from a timer: nothing in the sweep (a busy writer lock included) may throw out of it; the next sweep looks again.
    try{this.independentWorkOnce(startup);}
    catch(error){if(isDatabaseBusy(error))logSwallowed("maintenance",error,BUSY_RETRY_MS);else logSwallowed("maintenance",error);}
  }
  private independentWorkOnce(startup:boolean) {
    if(this.stopping)return;
    // A writer hold (a VACUUM, an index build) is in force: the counters, the maintenance and continuity passes wait for its release.
    if(writersHeldForIndexBuild()){this.deferForHold(this.resumeIndependent);return;}
    // A turn on its way to the engine comes first: the sweep comes back once it has gone out.
    if(this.turnHeld()){setTimeout(()=>this.independentWork(startup),100).unref();return;}
    // Retrieval counters reach the database here, once a minute, never on the recall path.
    try{ioBudget.withSource("memory-idle",()=>flushMemoryCounters());}catch(error){logSwallowed("maintenance",error);}
    // a refused or not yet due flush keeps its counts: with no riders' interval it is the cause of one more sweep, at the next allowed flush
    if(memoryCountersPending())this.sweepSoon(Math.max(1_000,memoryCounterFlushDelay()));
    // the figures are measured when Memory details asks for them (memv2 E6), never because of a write alone or a start (q1024-bootload)
    if(this.statusDirty){this.statusDirty=false;this.scanAsked=true;this.scheduleStatusScan(0);}
    // Maintenance and continuity (PIP reflection) yield to the owner (owner-first.ts); a deferred pass comes back with the next sweep.
    if(this.options.onMaintenance&&!this.maintenanceTask&&(startup||ownerFirst.admit("memory-maintenance").admitted)){
      this.maintenanceTask=Promise.resolve().then(()=>ioBudget.withSource("memory-idle",()=>this.options.onMaintenance!(startup,this.consolidationAbort.signal)))
        .then(()=>{this.clearError("maintenance");}).catch(error=>this.swallowed("capture","maintenance","MEMORY_MAINTENANCE_FAILED",error))
        .finally(()=>{this.maintenanceTask=null;});
    }
    if(this.options.onContinuity&&!this.continuityTask&&(this.options.continuityEligible?.()??true)&&["capture","active"].includes(memoryState().mode)&&!this.upgradeYield()&&ownerFirst.admit("memory-continuity").admitted){
      // under its own source: every statement of the pass (the sliced pending check included) is named on a slow line and a stall
      this.continuityTask=Promise.resolve().then(()=>{if(!this.stopping)return ioBudget.withSource("memory-continuity",()=>this.options.onContinuity!(this.consolidationAbort.signal));})
        .then(()=>{this.clearError("continuity");}).catch(error=>this.swallowed("reflection","continuity","MEMORY_CONTINUITY_FAILED",error))
        .finally(()=>{this.continuityTask=null;});
    }
  }

  /** Tracking was requested by the owner. It shares foreground priority and the
   * watchdog, but never waits for unrelated idle-learning byte debt. Each pass
   * stats at most four due links and writes only when a selected file changed. */
  private syncNotebooks() {
    if(this.stopping||!this.options.onNotebookSync)return;
    if(writersHeldForIndexBuild()){this.deferForHold(this.resumeNotebook);return;}
    if(this.turnHeld()||!ownerFirst.admit("owner-notebook").admitted)return;
    // 1.0.22 revokehealth item 4 (HIDDEN-COST 9): a sync the gate refused read and hashed its files for nothing; the 10 s timer waits out
    // 1, 2, 4 ... at most 12 ticks before it reads them again (so an owed sync runs again within about two minutes)
    if(this.notebookSkip>0){this.notebookSkip--;return;}
    try { ioBudget.withSource("owner-notebook",()=>this.options.onNotebookSync!()); this.notebookDone(); }
    catch(error){this.notebookFailed(error);}
  }
  /** A notebook sync got through: its backoff and its log line's count start again from the next refusal. */
  private notebookDone(){this.clearError("notebook");this.notebookSkip=0;this.notebookBackoff=0;forgetSwallowed("notebook");}
  private notebookFailed(error:unknown){
    if(isBgDeferred(error)){this.notebookBackoff=Math.min(NOTEBOOK_BACKOFF_MAX_TICKS,Math.max(1,this.notebookBackoff*2));this.notebookSkip=this.notebookBackoff;}
    this.swallowed("notebook","notebook","MEMORY_NOTEBOOK_SYNC_FAILED",error);
  }

  start() {
    if(this.started||this.halted) return;
    this.started=true;
    this.stopping=false;
    registerJobsWakeProbe();
    // unknown (the index could not be read just now) is owed: the helper reads the marker itself and says (memdel r2 High #3)
    this.scrubOwed=indexScrubOwed()!==false;
    this.asideOwed=true;
    try{this.resetPending ||= rebuildPending(database());}
    catch(error){this.resetPending=true;logSwallowed("index",error);}
    this.settleOwnAside();
    if(this.consolidationAbort.signal.aborted)this.consolidationAbort=new AbortController();
    this.bootSteps={redrive:false,release:false};this.bootRecovery(false);
    // Debt found at start lost its capture's in-process retry with the previous run: it keeps capture admission for the bounded wait.
    try{
      for(const row of database().prepare("SELECT id FROM memory_scope_bindings INDEXED BY memory_bindings_subject WHERE subject_type='system' AND subject_id='checkpoint-pending' ORDER BY rowid LIMIT ?").all(CAPTURE_CHECKPOINT_OWED_MAX)){
        const id=String(row.id);if(id.startsWith('checkpoint-debt:'))this.oweCaptureCheckpoint(id.slice('checkpoint-debt:'.length));
      }
    }catch(error){logSwallowed("capture",error);}
    // MAIN ruling 2026-11-24 (bgstarve): no relief slice starts while an owner's turn is held (a pass already running included).
    // Review of 9622ad0770: for as long as the turn is HELD (until its release, holdForTurn), not for TURN_HOLD_MAX_MS: the worker's
    // own steps resume on that timer (turnHeld), relief does not resume before the owner's turn releases.
    this.independentWork(true);
    // The 30 s sweep is kept only for lane K's riders (time-driven passes). Without one, the sweep runs on a cause (memv2 E6): a count
    // arms the counter flush (at most once a minute), an ask from Memory details the status figures (a write alone re-measures nothing).
    if(this.options.onMaintenance||this.options.onContinuity){
      this.maintenanceTimer=setInterval(()=>this.independentWork(),MEMORY_IDLE_SWEEP_MS);
      this.maintenanceTimer.unref();
    }
    this.offCounted=onMemoryCounted(()=>this.sweepSoon(memoryCounterFlushDelay()));
    // Details asked for the figures: their pass runs here, now or, inside the passes' interval, when it ends (E6)
    this.offAsked=onStatusAsked(()=>{this.scanAsked=true;this.scheduleStatusScan(0);});
    if(this.options.onNotebookSync){
      // Use the existing notebook clock for late writes. Keep the ten-second import cadence.
      let ticks = 0;
      const sweep = this.options.onNotebookSweep;
      this.notebookTimer=setInterval(()=>{
        if (sweep && !this.stopping && !writersHeldForIndexBuild()) sweep();
        if (!sweep || ++ticks % 5 === 0) this.syncNotebooks();
      },sweep ? 2_000 : 10_000);
      this.notebookTimer.unref();
    }

    // Recall finds a helper ready on the first turn after a restart; a few seconds' wait lets the app's own startup work finish first.
    this.bootWarmTimer=setTimeout(()=>{this.bootWarmTimer=null;try{this.warm();}catch(error){logSwallowed("recall",error);}},MEMORY_BOOT_WARM_MS);
    this.bootWarmTimer.unref?.();
    ioBudget.setOnMemoryWork(notifyMemoryWork);
    this.unsubscribe=onMemoryWork(()=>this.wake());
    this.offOwnerSave=onOwnerSave((id,version)=>this.indexOwnerSave(id,version));
    try {
      // H296: one clock for the claim probe and the retry timer, so a retry that falls due between them still gets one or the other.
      const now=Date.now();
      if(checkpointDebtCount(database())||hasClaimableMemoryJob(now)||this.pendingProjection()||this.scrubOwed||this.resetDueNow())this.wake();
      // nothing owed: a timer only for a row already due later (a retry_at, a lease_until); none at all for an empty queue (memv2 E6)
      // (the idle-consolidation rider, lane K, keeps its first pass one sweep after start, as the idle tick does below)
      else{const due=nextMemoryJobDelay(now);if(due!==undefined||this.options.onIdleConsolidation)this.schedule(Math.min(MEMORY_IDLE_SWEEP_MS,due??MEMORY_IDLE_SWEEP_MS));}
    }catch{this.schedule(MEMORY_IDLE_SWEEP_MS);}
  }
  /** Arrivals coalesce into the next macrotask. Capture can run beside an index
   * check, so indexing must not consume notifications for the capture queue. */
  wake() {
    if(!this.started||this.stopping)return;
    if(this.idleAsk)this.updateIdleAsk(this.idleAsk);
    // An owed start recovery was refused (the restarted server was idle, so the budget named the minute roll): an arrival is the
    // server turning active, so its one timer is moved to now instead of waiting for the roll with the dead lease in the queue.
    if(this.bootRecoveryTimer&&!this.bootRecoveryNow){clearTimeout(this.bootRecoveryTimer);this.bootRecoveryNow=true;this.bootRecoveryTimer=setTimeout(()=>{this.bootRecoveryTimer=null;this.bootRecovery();},0);this.bootRecoveryTimer.unref?.();}
    // the same for a refused failWork deferral (D5): its one timer moves to now, it does not wait for the roll with the lease held
    if(this.deferredFailureTimer&&!this.deferredFailureNow&&this.deferredFailure)this.armDeferredFailure(this.deferredFailure,0);
    if(this.ticking){this.wakeOwed=true;return;}
    if(this.work)return;
    this.requested=true;
    // An arrival owes the idle pass a look: during a run it continues after the drain gap; otherwise
    // it is due at the one-second consolidation deadline (at once if that has passed), never left for the idle sweep.
    if(this.consolidationTasks.size||this.idleTask)this.consolidationWake=true;
    else if(this.options.onIdleConsolidation)this.consolidationDue=true;
    // q1025-forgetkill (MAIN-RULING :16617 (2)): an owner deletion's owed index removals are owner work: a background refusal's minute
    // (bgRetryAt) or the pace never holds the tick back from them (after an idle restart they waited two minute rolls)
    const owner=this.ownerDeletionNow();
    this.schedule(0,owner);
  }
  /** An owner deletion's index removals are owed and no batch is out (the tick sends them; while one is out its answer wakes it). */
  private ownerDeletionNow():boolean{return !this.indexing&&this.ownerDeletionOwed();}
  /** q1026-batchfix: how long the tick waits for the background pause (bgRetryAt, the rest's refusal clock). Owed work with its own clock
   *  waits only for that clock, never behind the pause, which a refusal renewed at each try would keep up for as long as the other step kept
   *  being refused: an owed learning pass until nextConsolidationPoll, an owed index batch (no batch out, no reset waiting; H1) not at all.
   *  Neither while a reset is owed: the tick retries it on the busy step, so an owed learning pass that an extraction blocks would pull it
   *  under the pause every 250 ms (round 3); the reset waits for the pause like any other step and the learning pass with it. */
  private pauseFloorMs(now:number):number{
    if(now>=this.bgRetryAt)return 0;
    let at=this.bgRetryAt;
    if(this.consolidationDue&&this.options.onIdleConsolidation&&!this.idleTask&&!this.resetPending)at=Math.min(at,now+Math.max(0,this.nextConsolidationPoll-Date.now()));
    if(at>now&&!this.indexing&&!this.resetPending){try{if(this.pendingProjection())at=now;}catch{/* the pause stands */}}
    return Math.max(0,at-now);
  }
  private schedule(delay:number,owner=false) {
    if(!this.started||this.stopping||!Number.isFinite(delay))return;
    // (a due capture is not parked behind the background pause: capturePauseOpen; its timers are at least CAPTURE_THROUGH_GAP_MS apart)
    // one clock read: a second one made a capture due now a few microseconds negative (TimeoutNegativeWarning, q1025-logsweep)
    const captureOpen=!owner&&this.capturePauseOpen(),now=performance.now();
    const captureAt=captureOpen?Math.max(now,this.captureTimerAt+CAPTURE_THROUGH_GAP_MS):null;
    delay=captureAt===null?Math.max(delay,owner?0:this.pauseFloorMs(now)):captureAt-now;
    const at=now+delay;
    if(this.timer&&this.scheduledAt<=at)return;
    if(captureAt!==null)this.captureTimerAt=at;
    if(this.timer)clearTimeout(this.timer);
    this.scheduledAt=at;
    this.timer=setTimeout(()=>{
      this.timer=null;this.scheduledAt=Infinity;
      const requested=this.requested;this.requested=false;
      this.wakes++;
      ioBudget.withSource("memory-worker",()=>this.tick(requested));
    },delay);
    this.timer.unref();
  }
  private pendingProjection() {
    if(this.indexHeld.size)return this.pendingIndexRecords(1,false).length>0;
    return hasPendingProjection(database());
  }
  private checkpointCursor=0n;
  private startingCheckpointCursor=0;
  /** Capture-owed checkpoint debt (job id -> performance.now() deadline), see CAPTURE_CHECKPOINT_OWED_MS. */
  private captureOwedCheckpoints=new Map<string,number>();
  private captureOwedTimer:ReturnType<typeof setTimeout>|null=null;
  private oweCaptureCheckpoint(jobId:string){
    if(!this.captureOwedCheckpoints.has(jobId)&&this.captureOwedCheckpoints.size<CAPTURE_CHECKPOINT_OWED_MAX)this.captureOwedCheckpoints.set(jobId,performance.now()+CAPTURE_CHECKPOINT_OWED_MS);
    this.armCaptureOwed();
  }
  /** One timer drives the capture-owed entries while the server is idle; an active minute leaves them to ordinary recovery. */
  private armCaptureOwed(){
    if(this.captureOwedTimer||this.stopping||!this.captureOwedCheckpoints.size)return;
    this.captureOwedTimer=setTimeout(()=>{
      this.captureOwedTimer=null;
      if(this.stopping)return;
      try{
        // The capture queue owns an idle slice: a queued or leased capture goes first.
        if(ioBudget.admissionIdle()&&!this.work&&!hasClaimableMemoryJob())this.recoverCaptureOwedCheckpoints();
        else for(const [jobId,until] of [...this.captureOwedCheckpoints])if(performance.now()>until)this.captureOwedCheckpoints.delete(jobId);
      }catch(error){logSwallowed("capture",error);}
      this.armCaptureOwed();
    },CHECKPOINT_CHECK_RETRY_MS);
    this.captureOwedTimer.unref?.();
  }
  /** Up to two capture-owed checkpoints per pass, under capture admission. A refusal or a chunk of a larger debt keeps the entry
   * until its deadline; every other outcome (published, disposed, the marker gone or invalid, evidence still being checked) ends it. */
  private recoverCaptureOwedCheckpoints(){
    let visited=0;
    for(const [jobId,until] of [...this.captureOwedCheckpoints]){
      if(performance.now()>until){this.captureOwedCheckpoints.delete(jobId);continue;}
      if(visited++===2)return;
      try{
        const outcome=this.refreshCheckpoint(jobId,false,"memory-capture");
        // null is a current gate (mode, writer hold, turn hold) unless the debt itself is gone: the job's own marker, or its thread's (E3)
        const owed=outcome===null?jobOwesCheckpoint(database(),jobId):outcome.reason===CHECKPOINT_CHUNK_REASON;
        if(!owed)this.captureOwedCheckpoints.delete(jobId);
      }catch(error){
        if(isBgDeferred(error)||isDatabaseBusy(error)){logSwallowed("capture",error);return;}
        this.captureOwedCheckpoints.delete(jobId);this.swallowed("capture","checkpoint","MEMORY_CHECKPOINT_FAILED",error);
      }
    }
  }
  /** Exact point revalidation: the marker is owed data, never permission to run it. */
  private refreshCheckpoint(jobId:string,startingOnly=false,ioSource:"memory-worker"|"memory-capture"="memory-worker"):ReturnType<typeof refreshMemoryCheckpoint>|null {
    return ioBudget.withSource(ioSource,()=>{
      if(!["capture","active"].includes(memoryState().mode)||writersHeldForIndexBuild()||(!startingOnly&&this.turnHeld()))return null;
      const db=database();
      const markerOf=(id:string)=>db.prepare("SELECT scope_id,CASE WHEN octet_length(intent)<=4096 THEN intent END AS intent FROM memory_scope_bindings WHERE id=? AND subject_type='system' AND subject_id='checkpoint-pending' AND state='granted'").get('checkpoint-debt:'+id);
      let marker=markerOf(jobId);
      if(!marker){
        // a job its thread already owed for has no marker of its own (memv2 E3): the thread's marker is rolled, which covers it
        const own=db.prepare("SELECT s.scope_id,s.thread_id FROM memory_jobs j JOIN memory_sources s ON s.id=j.source_id WHERE j.id=?").get(jobId);
        const thread=typeof own?.thread_id==="string"?threadDebtMarker(db,String(own.scope_id),own.thread_id):undefined;
        if(!thread)return null;
        jobId=thread.jobId;marker=markerOf(jobId);
        if(!marker)return null;
      }
      const intent=JSON.parse(String(marker.intent));
      if(!intent||intent.jobId!==jobId||typeof intent.sourceId!=="string"||!Number.isSafeInteger(intent.revision))throw new Error("MEMORY_CHECKPOINT_DEBT_INVALID");
      const source=db.prepare("SELECT j.source_id,j.source_revision,j.status,j.stage,s.revision,s.scope_id,s.state,s.thread_id FROM memory_jobs j JOIN memory_sources s ON s.id=j.source_id WHERE j.id=?").get(jobId);
      // A thread's marker (memv2 E3: it names its thread and start) whose own job can no longer roll (forgotten, moved on, off the
      // branch) still owes the thread's other jobs: it is handed to the thread's next owed job (checkpoint-debt.ts moveSourceDebt) and
      // that one is rolled. A per-job marker is refused as before.
      const unrollable=(row:typeof source)=>!row||row.status!=="complete"||row.stage!=="capture"||row.source_id!==intent.sourceId||row.source_revision!==intent.revision||row.revision!==intent.revision||row.scope_id!==marker!.scope_id||row.state!=="active"
        ||Boolean(db.prepare("SELECT 1 FROM memory_tombstones WHERE target_type='source' AND target_id=? AND (revision IS NULL OR revision=?)").get(row.source_id,row.source_revision));
      if(unrollable(source)){
        const threadMarker=typeof intent.threadId==="string"&&Number.isSafeInteger(intent.from);
        if(!threadMarker||(source&&source.scope_id!==marker.scope_id))throw new Error("MEMORY_CHECKPOINT_SOURCE_UNAVAILABLE");
        transaction(()=>moveSourceDebt(db,String(intent.sourceId)));
        // a marker the hand-over cannot take (its job is not of the source it names) is refused, never left silent
        if(markerOf(jobId))throw new Error("MEMORY_CHECKPOINT_DEBT_INVALID");
        const next=threadDebtMarker(db,String(marker.scope_id),String(intent.threadId));
        return next&&next.jobId!==jobId?this.refreshCheckpoint(next.jobId,startingOnly,ioSource):null;
      }
      if(startingOnly&&!ownerFirst.startingThreads().includes(String(source!.thread_id)))return null;
      // The shared refresh rechecks policy, deletion, branch and lineage; its writes acquire fresh checked BG admission.
      const outcome=refreshMemoryCheckpoint(jobId);
      // (a chunk of a larger debt moved the thread marker's start even when it published nothing: a roll, not unmoved debt)
      if(outcome.status!=="deferred"||outcome.covered?.length||outcome.reason===CHECKPOINT_CHUNK_REASON)this.checkpointMoved=true;
      // evidence still being checked (a forget's pending window) drains by itself: the retry is capped at one idle sweep
      if(outcome.status==="deferred"&&outcome.reason==="evidence-checking"){
        this.checkpointChecking=true;
        // The normal walk now owns the retry for this marker. Its durable debt stays in place.
        if(!startingOnly&&ioSource==="memory-worker")this.captureOwedCheckpoints.delete(jobId);
      }
      if(outcome.status!=="deferred"){
        this.clearError("checkpoint");
        // the jobs this roll covered (consolidate.ts E3) are published too: each gets the same derived-work hook as the one asked for
        for(const id of [jobId,...outcome.covered??[]]){
          this.captureOwedCheckpoints.delete(id);
          if(startingOnly||this.turnHeld())this.heldCompletions.add(id);else this.completedSource(id);
        }
      }else{
        if(outcome.reason!=="evidence-checking")this.clearError("checkpoint");
        // a chunk of a larger debt (consolidate.ts CHECKPOINT_CHUNK_REASON) published these: the same derived-work hook as a whole roll
        for(const id of outcome.covered??[]){
          if(id===jobId)this.captureOwedCheckpoints.delete(id);
          if(startingOnly||this.turnHeld())this.heldCompletions.add(id);else this.completedSource(id);
        }
      }
      return outcome;
    });
  }
  /** A roll (or a chunk of one) since the last retry was armed. */
  private checkpointMoved=false;
  /** The I/O budget or the capture queue held the debt back since the last arm: that is not unmoved debt, the retry stays at 500 ms. */
  private checkpointHeldBack=false;
  /** Evidence still being checked was met in this walk of the markers, or in the last whole one: the back-off stops at
   * MEMORY_IDLE_SWEEP_MS (base retried at 500 ms), so debt whose check has drained is rolled within one idle sweep. */
  private checkpointChecking=false;
  private checkpointCheckingLastWalk=false;
  /** Passes of the marker walk so far, and of the last whole walk (the pass that finds the end included). */
  private checkpointWalkPasses=0;
  private checkpointLastWalkPasses=0;
  private checkpointDebtSeen=0;
  private checkpointRetryMs=CHECKPOINT_CHECK_RETRY_MS;
  /** q1026-revokestorm (M03): when the next walk pass is due (0: no debt). A tick woken by other
   * work (the index scrub, ~1/s) ran a pass every time, so debt whose evidence was being checked was rolled ~120 times a minute (real
   * store: 6.9-10.2 MiB idle minutes against 2.8-3.9 without), whatever the back-off said. */
  private checkpointDueAt=0;
  /** Debt whose evidence is being checked is walked when the back-off is due (a pass that moves debt re-arms it at 500 ms). Other debt
   * is walked at every tick, as before. */
  private checkpointPassDue():boolean{return performance.now()>=this.checkpointRetryAt&&(!(this.checkpointChecking||this.checkpointCheckingLastWalk)||performance.now()>=this.checkpointDueAt);}
  /** Arms the back-off once per pass (and, with no pass, once its due time is over: base's per-tick arm), so ticks do not stretch it. */
  private armCheckpointRetry():number|null{
    const retry=this.checkpointRetry(checkpointDebtCount(database()));
    this.checkpointDueAt=retry===null?0:performance.now()+retry;
    return retry;
  }
  /** The wait before the debt is looked at again, or null when none is owed. Unmoved debt doubles it up to CHECKPOINT_CHECK_MAX_MS. */
  private checkpointRetry(debt:number):number|null{
    if(!debt){this.checkpointRetryMs=CHECKPOINT_CHECK_RETRY_MS;this.checkpointDebtSeen=0;this.checkpointMoved=false;this.checkpointChecking=false;this.checkpointCheckingLastWalk=false;return null;}
    if(this.checkpointMoved||debt!==this.checkpointDebtSeen||this.checkpointHeldBack)this.checkpointRetryMs=CHECKPOINT_CHECK_RETRY_MS;
    // checking debt: a whole walk of the markers (two a pass, then the pass that finds the end) fits in one idle sweep, never faster
    // than base's 500 ms
    else this.checkpointRetryMs=Math.min(this.checkpointRetryMs*2,this.checkpointChecking||this.checkpointCheckingLastWalk
      ?Math.max(CHECKPOINT_CHECK_RETRY_MS,Math.floor(MEMORY_IDLE_SWEEP_MS/Math.max(2,this.checkpointWalkPasses,this.checkpointLastWalkPasses))):CHECKPOINT_CHECK_MAX_MS);
    this.checkpointMoved=false;this.checkpointHeldBack=false;this.checkpointDebtSeen=debt;
    return this.checkpointRetryMs;
  }
  private recoverCheckpoints(startingOnly=false){
    const statement=database().prepare(startingOnly
      ? "SELECT rowid,id FROM memory_scope_bindings WHERE id IN (SELECT 'checkpoint-debt:'||value FROM json_each(?)) AND subject_type='system' AND subject_id='checkpoint-pending' LIMIT 2"
      : "SELECT rowid,id FROM memory_scope_bindings INDEXED BY memory_bindings_subject WHERE subject_type='system' AND subject_id='checkpoint-pending' AND rowid>? ORDER BY rowid LIMIT 2");
    statement.setReadBigInts(true);
    // a starting thread's debt: its prompt job's own marker, or the thread's one marker (memv2 E3) when an earlier job holds it
    const starts=startingOnly?ownerFirst.startingThreads().flatMap(thread=>{
      const jobId=turnCaptureJobId(thread);if(!jobId)return [];
      const scope=database().prepare("SELECT s.scope_id FROM memory_jobs j JOIN memory_sources s ON s.id=j.source_id WHERE j.id=?").get(jobId)?.scope_id;
      return [typeof scope==="string"?threadDebtMarker(database(),scope,thread)?.jobId??jobId:jobId];
    }):[];
    const offset=this.startingCheckpointCursor%Math.max(1,starts.length);
    const page=starts.slice(offset).concat(starts.slice(0,offset)).slice(0,2);
    if(startingOnly)this.startingCheckpointCursor=(offset+page.length)%Math.max(1,starts.length);
    const rows=statement.all(startingOnly?JSON.stringify(page):this.checkpointCursor);
    // The capture queue owns an idle slice: owed derived work must not take it while a capture is queued or leased.
    if(rows.length&&!startingOnly&&ioBudget.admissionIdle()&&(this.work||hasClaimableMemoryJob())){this.checkpointHeldBack=true;return;}
    if(!startingOnly)this.checkpointWalkPasses++;
    if(!rows.length){if(!startingOnly){this.checkpointCursor=0n;this.checkpointCheckingLastWalk=this.checkpointChecking;this.checkpointChecking=false;this.checkpointLastWalkPasses=this.checkpointWalkPasses;this.checkpointWalkPasses=0;}return;}
    for(const row of rows){
      if(!startingOnly)this.checkpointCursor=row.rowid as bigint;
      try{
        const id=String(row.id);
        if(!id.startsWith('checkpoint-debt:'))throw new Error("MEMORY_CHECKPOINT_DEBT_INVALID");
        // null is a current gate (mode, writer hold, turn hold): held back, not unmoved
        if(this.refreshCheckpoint(id.slice('checkpoint-debt:'.length),startingOnly)===null)this.checkpointHeldBack=true;
      }catch(error){if(isBgDeferred(error))this.checkpointHeldBack=true;this.swallowed("capture","checkpoint","MEMORY_CHECKPOINT_FAILED",error);if(isBgDeferred(error))return;}
    }
  }
  /** The last tick found nothing to do (no job, no projection, no scrub, no reset): unless a row is due, no timer is armed for the next one
   * (memv2 E6, I1/I2). A write that means work wakes the controller (io-budget's memory-work notice, later the wake bus). */
  private tickFoundNothing=false;
  /** Details asked for figures the interval still held off: the sweep at the interval's end measures them (E6). */
  private statusDirty=false;
  private scanAsked=false;
  private sweepTimer:ReturnType<typeof setTimeout>|null=null;
  private offCounted:(()=>void)|null=null;
  private offAsked:(()=>void)|null=null;
  /** One sweep for a cause (a count, a memory write), coalesced; the riders' interval, when there is one, already runs it. */
  private sweepSoon(delay:number){
    if(this.maintenanceTimer||this.sweepTimer||this.stopping)return;
    this.sweepTimer=setTimeout(()=>{this.sweepTimer=null;this.independentWork();},Math.max(0,delay));
    this.sweepTimer.unref();
  }
  /** An index acknowledgement was lost (memv2 E6): the helper's one rolled-checkpoint walk, in place of its 5-minute re-walk. */
  private askRolledPass(){const child=this.child;if(!child||!this.ready)return;try{child.send({type:"purge-rolled"});}catch(error){logSwallowed("index",error);}}
  /** A claim, and the idle helper start for an owed capture (spawn), is the capture family whatever lane the tick runs in (a tick woken by a publication whose helper answered inside a learning pass
   * keeps that lane): unlaned it already is, so the idle gate (io-budget.ts beforeWrite) treats every claim alike (review warmkeep2 Fable 3). */
  private claimCapture<T>(claim:()=>T):T{return ioBudget.withSource("memory-capture",claim);}
  private tick(requested=false) {
    if(this.stopping) return;
    this.tickFoundNothing=false;
    if(this.heldCompletions.size&&!this.turnHeld()&&this.heldRetryDue())this.flushHeldCompletions();
    // A turn on its way to the engine comes first: a held tick reads nothing at all and comes back when the hold
    // ends (its release wakes the worker) or at its cap. Work already handed to the helper keeps its own deadline.
    if(this.turnHeld()&&!this.work&&!this.indexing){
      if(requested)this.requested=true;
      // The starting turn's own prompt capture is never held, not even by this 3 s hold (owner-first.ts startingThreads).
      // A busy writer lock is "try again next tick" (250 ms), never a throw out of this timer callback.
      let delay=Math.max(50,TURN_HOLD_MAX_MS-(performance.now()-this.turnHoldSince));
      try{this.claimTurnCritical();}
      catch(error){
        if(!isDatabaseBusy(error)){logSwallowed("capture",error);this.setError("tick","MEMORY_WORKER_UNAVAILABLE");}
        else{logSwallowed("capture",error,BUSY_RETRY_MS);delay=Math.min(delay,BUSY_RETRY_MS);}
      }
      this.schedule(delay);
      return;
    }
    this.ticking=true;
    this.wakeOwed=false;
    // A capture claimed through the background pause: this tick claims it and starts no other background work.
    const through=this.capturePauseOpen();
    let cycleWork:MemoryWork|null=null;
    let clean=true,busy=false,ownerRetryMs:number|null=null,captureRetryMs:number|null=null,admissionRetryMs:number|null=null;
    // H296: one clock per tick for every claim probe and retry timer below (a retry that becomes due during this tick still needs a timer).
    const now=Date.now();
    try {
      // :18788 (1) a finished reset's closing transaction is not behind the background room, the pacing deadline or a batch's wait
      // below; one a busy database refused is tried again at RESET_PAGE_GAP_MS (owner timer: never pushed out to the background retry).
      // An owner turn and a writer hold come first: settleOverrun starts nothing under them (the hold check below defers the tick to its release).
      if(this.resetDoneSeen!==null&&this.child&&this.settleOverrun(this.child)&&this.resetDoneSeen!==null)this.schedule(RESET_PAGE_GAP_MS,true);
      // Timeouts are independent of the pacing deadline.
      if(this.indexing){
        if(this.indexDeadline>0&&Date.now()>this.indexDeadline){this.setError("index","MEMORY_INDEX_TIMEOUT");logSwallowed("index","MEMORY_INDEX_TIMEOUT");this.killOwn(this.child);return;}
        // An index batch can wait on its checked writer throughout the start
        // hold. Capture is CPU work on a separate queue in the helper; keeping
        // it behind that batch stranded new messages and their checkpoints.
        // Keep its normal owner, writer and pacing gates while allowing one
        // capture lease beside the independently acknowledged index batch.
        if(!this.work&&this.ready&&this.child&&!this.turnHeld()&&!writersHeldForIndexBuild()
          &&["capture","active"].includes(memoryState().mode)){
          const waiting=hasClaimableMemoryJob(now);
          const admission=ownerFirst.admit("memory-worker",{only:["owner-typing","work-starting"]});
          if(waiting&&admission.admitted){
            const work=this.claimCapture(()=>claimMemoryJob(this.owner));
            if(work){this.work=work;this.deadline=Date.now()+60000;this.child.send(work);this.scheduleHeartbeat(this.child);}
          }else if(waiting)captureRetryMs=admission.admitted?Math.max(1,this.bgRetryAt-performance.now()):(admission.retryInMs??BUSY_RETRY_MS);
          else captureRetryMs=nextMemoryJobDelay(now)??null;
        }
        return;
      }
      if(this.work) {
        if(Date.now()>this.deadline) {
          // A pre-ready lease can expire while the index is still opening. Leave the start to its own watchdog.
          if(!this.ready&&this.life?.child===this.child){
            this.life.captureExpired=true;
            this.captureReadyChild=null;
          }
          this.failWork("MEMORY_WORKER_TIMEOUT");
          if(this.ready)this.killOwn(this.child);
        }
        return;
      }
      // Memory off or paused: no consolidation, claim or capture projection is owed (the next wake or idle sweep looks again), but an owner
      // deletion still is: its index removals and the scrub the index owes run in every mode (memdel r2 High #2).
      const memoryOn=["capture","active"].includes(memoryState().mode);
      this.settleOwnAside();
      if(!memoryOn){this.consolidationDue=false;if(!this.scrubOwed&&!this.retiredResetOwed()&&!hasPendingProjection(database(),true))return;}
      // A writer hold is in force: no claim, receipt write, maintenance or idle pass starts until it is released (one listener wakes the worker then).
      if(writersHeldForIndexBuild()){if(requested)this.requested=true;this.deferForHold(this.resumeWake);return;}
      // A turn between slot and send comes first: no claim, receipt write or consolidation starts until it has gone out.
      if(this.turnHeld()){if(requested)this.requested=true;
        // The starting turn's own prompt capture is never held, not even by this 3 s hold (owner-first.ts startingThreads).
        this.claimTurnCritical();return;}
      // Typing and a routine or engine start come first too (owner-first.ts; 1.0.2 bgwork): no claim, projection or idle
      // pass starts while they hold, never past the gate's bound. Running work and its deadlines are checked above.
      // (a delegated reply waiting on a check is admitted past this hold too: hurryLineage)
      const ownerHold=this.hurrying()?null:ownerFirst.admit("memory-worker",{only:["owner-typing","work-starting"]});
      if(ownerHold&&!ownerHold.admitted){
        if(requested)this.requested=true;ownerRetryMs=ownerHold.retryInMs;
        // Except what a starting turn itself depends on: its own thread's recent captures (its prompt's capture rolls
        // the thread checkpoint inside the dispatch window). Projection, idle passes and every other scope stay held.
        this.claimTurnCritical();
        return;
      }
      if(turnTraceEnabled()&&Date.now()>=this.nextBacklogTrace){
        this.nextBacklogTrace=Date.now()+5000;
        traceBacklog(Number(database().prepare("SELECT count(*) AS n FROM memory_jobs WHERE status IN ('pending','partial','deferred')").get()?.n??0));
      }
      if(memoryOn && !through && this.options.onIdleConsolidation && !this.idleTask && Date.now()>=this.nextConsolidationPoll && !this.idleHeld() && !this.idleUpgradeHeld() && this.idleTurn() && this.idleAdmitted()){
        this.nextConsolidationPoll=Date.now()+1000;
        this.consolidationWake=false;this.consolidationDue=false;this.idleBlockedSince=null;
        let worked=false;
        const task=Promise.resolve().then(()=>{
          if(this.turnHeld()||(this.work&&this.work!==cycleWork))return;
          if(this.stopping)return;
          return ioBudget.withSource("memory-idle",()=>this.options.onIdleConsolidation!(this.consolidationAbort.signal));
        // A run that did work keeps the one-second deadline: a notification inside it waits, and the drain below continues once it passes.
        }).then(result=>{worked=result===true;this.clearError("consolidation");})
          .catch(error=>this.swallowed("learning","consolidation","MEMORY_CONSOLIDATION_FAILED",error))
          .finally(()=>{
            this.idleTask=null;
            // Arrivals during a run and a run that did work both continue after the drain gap.
            if(this.consolidationWake||worked){this.consolidationWake=false;this.consolidationDue=true;this.schedule(Math.max(MEMORY_DRAIN_GAP_MS,this.nextConsolidationPoll-Date.now()));}
          });
        this.idleTask=task;
      }
      // idle-drained: an exit costs no idle allowance, so it is looked at before the room.
      // c17 (SIMPLIFY-AUDIT-1024 row 20): a search left waiting with no helper starts one whatever the start back-off says, as after a
      // planned exit; the owner's start asks no background room (memint-3 (2)). The back-off stays for starts nobody is waiting on.
      if(!this.child&&this.queries.size){this.spawnWithReset();return;}
      if(this.resetPending&&!this.applyIndexReset()&&!through){this.schedule(BUSY_RETRY_MS);return;}
      if(memoryOn&&!through&&this.checkpointPassDue()){this.recoverCheckpoints();this.armCheckpointRetry();}
      const projection=memoryOn?this.pendingProjection():hasPendingProjection(database(),true),job=memoryOn&&hasClaimableMemoryJob(now);
      // Nothing else to do: one bounded parking maintenance step (no helper is needed for it, unless the index owes a scrub).
      if(!projection&&!job&&!this.scrubOwed&&!this.stopSeen&&!this.resetDueNow()){if(memoryOn&&!through)this.maintain(false);this.tickFoundNothing=true;return;}
      // Owed work makes a helper failure visible in status.
      this.warmStart=null;
      if(!this.child) { if(Date.now()>=this.respawnAt)this.spawnWithReset();else if(this.exactRespawn)this.schedule(Math.max(50,this.respawnAt-Date.now()+5)); return; }
      if(!this.ready) {
        // A helper the controller is ending has no start left to time out: it is never failed here (see endDrainedIdleStart).
        if(!this.idleAsk&&this.workerExit?.child!==this.child&&Date.now()>this.initDeadline)this.failInit("MEMORY_WORKER_INIT_TIMEOUT");
        else if(job&&this.idleExit!==this.child&&this.captureReadyChild===this.child){
          // Opening the search index may wait for its age-gated copy reserve.
          // Capture is pure CPU over the leased text; its publication remains
          // fenced on this process's authority and native write admission.
          const work=this.claimCapture(()=>claimMemoryJob(this.owner));
          if(work){this.work=cycleWork=work;this.deadline=Date.now()+60000;this.child.send(work);this.scheduleHeartbeat(this.child);}
        }
        return;
      }
      // No cursor: every batch is read from the durable receipts, delete-pending first. Each batch is acknowledged when its rows are
      // written or removed (the scrub a forget owes is the index's own durable debt), so a batch never reselects the one before it.
      // MEMW: while a reset waits or runs, or a gate/floor answer holds, no index batch is formed (receipts stay pending).
      const child=this.child;
      const held=this.settleOverrun(child);
      // r3.2.8c M1 / r3.2.8d D5: settleOverrun may have started a planned exit (reset-exit): no batch, job or maintenance goes to that helper.
      if(!(this.child===child&&this.ready&&this.idleExit!==child))return;
      if(through){
        const work=job?this.claimCapture(()=>claimMemoryJob(this.owner)):null;
        if(work){this.work=cycleWork=work;this.deadline=Date.now()+60000;this.child.send(work);this.scheduleHeartbeat(this.child);}
        return;
      }
      // q1026-green5 W-CRASH: the owner's queued save goes first, on its own batch, so a helper that dies under it sends it again at
      // once (requeueOwnerSaves); a background batch that carried it was left to the next sweep (30 s) once pacing no longer held the tick
      if(!held&&this.ownerSaves.size){this.sendOwnerSaves();if(this.indexing||this.ownerSaves.size)return;}
      // q1026-memperf3 (A): while an owner turn is between POST and engine start, no catch-up batch starts (a batch in flight finishes,
      // the turn's release wakes the tick for the next one). Removals still go, by the same rule as indexHeldNow: delete-pending (an
      // owner's Forget, a revoke) and every record the batch sends as deleted (a deleted record, a PIP row, a rolled checkpoint). They are
      // read by themselves (projection.ts REMOVALS), so a removal sorting after a page of catch-up rows is not left behind them and no
      // held catch-up page is read only to be dropped (Fable :42541 note 1, r12 note 4).
      // The batch size stays INDEX_BATCH_RECORDS: 1,000-record catch-up batches measured 512 vs 378 MiB/min idle write on G04m (r3).
      let pendingRecords=projection&&!held?this.pendingIndexRecords(INDEX_BATCH_RECORDS,!memoryOn||(this.turnStarting()?"removals":false)):[];
      // 1.0.22 revokehealth item 8: a record that was in a failed batch goes alone, so one bad record never fails the batch beside it
      // (from its second failure: a batch that failed once, a helper that went away under it, is sent again whole. One by one, the
      // 5,000 receipts of one lost batch were 5,000 index transactions.)
      const suspect=this.indexFailures.size?pendingRecords.find(row=>(this.indexFailures.get(`${String(row.id)}\u0000${Number(row.version)}`)??0)>=2):undefined;
      if(suspect)pendingRecords=[suspect];
      const records=pendingRecords;
      if(records.length){
        {
          this.indexing=true;this.indexDeadline=Date.now()+INDEX_BATCH_MS(records.length);
          this.indexRequestId=randomUUID();
          // What each record was projected as, so its acknowledgement can be fenced against what it is when the ack lands.
          this.indexSent=new Map(records.map(r=>[`${String(r.id)}\u0000${Number(r.version)}`,String(r.state)]));
          this.indexRolled=new Set(records.filter(r=>Number(r.rolled)===1).map(r=>`${r.id}\u0000${r.version}`));this.indexTexts=sentTextDigests(records);
          this.child.send({type:"index",requestId:this.indexRequestId,records:records.map(r=>({id:String(r.id),version:Number(r.version),scopeId:String(r.scopeId),text:r.state==="deleted"?"":String(r.text),deleted:r.state==="deleted",archived:r.state!=="active",...Number(r.rolled)===1?{rolled:true}:{},ageKey:r.ageKey===null||r.ageKey===undefined?null:Number(r.ageKey)}))});
          // A queued capture predating this batch has no later arrival to wake
          // it. Revisit it after this tick's normal pacing gap.
          if(job)this.wakeOwed=true;
          if(memoryOn)this.maintain(true);return;
        }
      }
      const work=job?this.claimCapture(()=>claimMemoryJob(this.owner)):null;
      if(work) {this.work=cycleWork=work;this.deadline=Date.now()+60000;this.child.send(work);this.scheduleHeartbeat(this.child);}
      if(memoryOn)this.maintain(!!work);
    } catch(error) {
      clean=false;
      // A held write lock is "try again shortly": no error state, no attempt spent.
      if(isBgDeferred(error))admissionRetryMs=this.bgRetryDelay(error);
      else if(isDatabaseBusy(error)){busy=true;logSwallowed("capture",error,BUSY_RETRY_MS);}
      else{logSwallowed("capture",error);this.setError("tick","MEMORY_WORKER_UNAVAILABLE");}
    }
    finally {
      this.ticking=false;
      // The tick finished without throwing: its own failure is over (a lock that has since cleared does not stay on screen).
      if(clean)this.clearError("tick");
      // This cycle's own synchronous time, counted once: claim, projection selection,
      // consolidation start and maintenance are all inside it.
      // idle with nothing due: no timer (memv2 E6). Every due row below (a retry, a lease, owed debt, a park step, a reset, a
      // consolidation deadline) still arms the one timer for its own time. The idle-consolidation rider (lane K: start-up migration and
      // backfills, due skipped slices) still has time-driven steps, so while it is configured the idle tick keeps its sweep cadence.
      // q1025-idledrain: held sources that wait keep the worker's background pause up, as each tick's refused run of them did before
      // (after this tick's own steps: a capture or index relief grant clears the pause for the tick it is given in)
      if(this.heldCompletions.size&&!this.heldRetryDue())this.bgRetryAt=Math.max(this.bgRetryAt,performance.now()+this.heldRetryMs());
      let delay=this.tickFoundNothing&&!busy&&!this.options.onIdleConsolidation?Infinity:MEMORY_IDLE_SWEEP_MS;
      // q1026-kill-helperskips: a held record is sent again when its hold runs out, not left for whatever wakes the tick next
      const heldWake=this.indexHeldWakeMs();if(heldWake!==null)delay=Math.min(delay,heldWake);
      if(this.work||this.indexing){
        delay=Math.min(delay,Math.max(1,Math.min(this.work?this.deadline:Infinity,this.indexing&&this.indexDeadline>0?this.indexDeadline:Infinity)-Date.now()+1));
        if(captureRetryMs!==null)delay=Math.min(delay,Math.max(1,captureRetryMs));
      }
      else if(busy)delay=BUSY_RETRY_MS;
      else {
        try{
          delay=Math.min(delay,nextMemoryJobDelay(now)??delay);
          const retry=this.heldCompletions.size?this.heldRetryMs():performance.now()>=this.checkpointDueAt?this.armCheckpointRetry():Math.max(1,this.checkpointDueAt-performance.now());
          if(retry!==null)delay=Math.min(delay,Math.max(retry,this.heldCompletions.size?0:this.checkpointRetryAt-performance.now()));
        }catch{/* the fallback also covers a temporarily unavailable database */}
        if(parkMaintenancePending())delay=Math.min(delay,Math.max(PARK_STEP_MS,this.bgRetryAt-performance.now()));
        if(this.turnHeld())delay=Math.min(delay,Math.max(50,TURN_HOLD_MAX_MS-(performance.now()-this.turnHoldSince)));
        if(ownerRetryMs!==null)delay=Math.min(delay,Math.max(50,ownerRetryMs));
        // An earlier wake may have replaced the continuation timer: keep the owed consolidation on its deadline.
        // Once overdue, the continuation is only waiting on a deferral (the I/O budget, a run still in flight):
        // retry at the budget's next window, never sooner than PARK_STEP_MS, so the wait is not a tick storm.
        try{const wakeAt=indexResetWakeAt();if(wakeAt!==null)delay=Math.min(delay,Math.max(PARK_STEP_MS,wakeAt-Date.now()));}catch{/* the next sweep reads it */}
        if(this.consolidationDue){
          const until=this.nextConsolidationPoll-Date.now();
          delay=Math.min(delay,until>0?until:PARK_STEP_MS);
        }
      }
      this.schedule(admissionRetryMs??delay);
      if(this.wakeOwed){this.wakeOwed=false;this.wake();}
    }
  }
  /** While the owner-first gate holds background work: claim only the newest recent capture of the threads whose turns are
   * starting (owner-first.ts startingThreads), the same recent-scopes claim a turn's own catch-up uses. Nothing to claim, no
   * helper ready yet, or no starting turn: nothing happens and the hold stands. Returns whether a job was sent. */
  private claimTurnCritical():boolean{
    const threads=ownerFirst.startingThreads();
    if(!threads.length)return false;
    // Only the starting threads may publish checkpoints through the bounded debt driver while background work is held.
    if(performance.now()>=this.checkpointRetryAt)this.recoverCheckpoints(true);
    if(!this.child||this.idleExit===this.child||(!this.ready&&this.captureReadyChild!==this.child))return false;
    // The starting turn's own capture, claimed by its job id (a primary-key write: no scope search, no claim-index read, whatever
    // else is queued). A thread with no noted capture (memory off, an excluded thread, already claimed) has nothing to claim here.
    for(const thread of threads){
      const jobId=turnCaptureJobId(thread);
      if(!jobId)continue;
      if(database().prepare("SELECT 1 FROM memory_scope_bindings WHERE id=? AND subject_id='checkpoint-pending'").get('checkpoint-debt:'+jobId))continue;
      // No lock wait: a busy file means "try at the next tick", never a 50 ms stall of the loop inside a held tick.
      let work:MemoryWork|null;
      try{work=this.claimCapture(()=>claimMemoryJob(this.owner,Date.now(),undefined,{recentWithinMs:CATCH_UP_WINDOW_MS,busyMs:0,jobId}));}
      catch(error){if(isDatabaseBusy(error))return false;throw error;}
      // Retain a claimed prompt's point hint until the durable driver has acknowledged its checkpoint.
      if(!work){forgetTurnCaptureJob(thread,jobId);continue;}
      this.work=work;this.deadline=Date.now()+60000;this.child.send(work);this.scheduleHeartbeat(this.child);
      return true;
    }
    return false;
  }
  /** The idle learning lanes (consolidation, reveals, procedure review, evolution) are engine work: they yield to the
   * owner (owner-first.ts). A deferral keeps the pass owed and brings it back after the gate's jittered backoff. */
  /** Whether an idle learning pass may start now: when no extraction is running, or when extractions have kept it out
   * for IDLE_FAIR_AFTER_MS (arrivals that never leave a gap must not starve the other lanes; the pass is still gated). */
  private idleTurn(){
    if(!this.consolidationTasks.size){this.idleBlockedSince=null;return true;}
    const now=performance.now();
    this.idleBlockedSince??=now;
    if(now-this.idleBlockedSince<IDLE_FAIR_AFTER_MS){this.consolidationDue=true;return false;}
    return true;
  }
  /** A writer hold keeps the idle pass owed and brings it back when the hold is released. */
  private idleHeld(){
    if(!writersHeldForIndexBuild())return false;
    this.consolidationDue=true;this.deferForHold(this.resumeWake);
    return true;
  }
  private upgradeSince:number|null=null;
  /** Whether the idle lanes yield to the history upgrade now: while it runs, for at most UPGRADE_YIELD_MAX_MS from when they first found it. */
  private upgradeYield():boolean{
    let running=false;
    try{running=this.options.upgradeRunning?.()??false;}catch{running=false;}
    if(!running){this.upgradeSince=null;return false;}
    const now=performance.now();
    this.upgradeSince??=now;
    return now-this.upgradeSince<UPGRADE_YIELD_MAX_MS;
  }
  /** The upgrade keeps the idle pass owed and brings it back after UPGRADE_RECHECK_MS. */
  private idleUpgradeHeld(){
    if(!this.upgradeYield())return false;
    this.consolidationDue=true;this.nextConsolidationPoll=Date.now()+UPGRADE_RECHECK_MS;
    return true;
  }
  private idleAdmitted(){
    const admission=ownerFirst.admit("memory-idle");
    if(admission.admitted)return true;
    this.consolidationDue=true;
    this.nextConsolidationPoll=Date.now()+admission.retryInMs;
    return false;
  }
  private lineageWarmTimer:ReturnType<typeof setTimeout>|null=null;
  /** When the pending lineage-warm timer fires (Date.now() ms; Infinity: none pending). */
  private lineageWarmDue=Infinity;
  /** Asks for a slice of lineage warming soon (lineage-warm.ts): after a start, and when a turn reaches a thread that is not warm.
   * Idle-only like the status scan: it waits for the owner's turn, typing and load, and each slice is short. */
  wakeLineageWarm(delay=0){this.scheduleLineageWarm(delay);}
  private hurryUntil=0;
  /** A delegated reply is waiting on this memory's checks (DELEGATED-REPLY-WITHHELD.md section 4): for `ms`, lineage warming and the
   * worker's tick are admitted past owner-first (the turn hold, io budget and upgrade yield still apply, so slices stay short). */
  hurryLineage(ms:number){
    this.hurryUntil=Math.max(this.hurryUntil,performance.now()+Math.max(0,ms));
    this.scheduleLineageWarm(0);this.wake();
  }
  /** Whether a hurry is in force now. */
  hurrying():boolean{return performance.now()<this.hurryUntil;}
  private scheduleLineageWarm(delay:number){
    if(this.stopping||!this.started||!this.options.onLineageWarm)return;
    const due=Date.now()+Math.max(0,delay);
    // 1.0.18 TURNSTART r14 EARLIEST WINS: a wake sooner than the pending timer replaces it (a turn's wake is never parked behind a
    // 500 ms backoff or an admission retry); a later one never postpones an earlier. One timer at most.
    if(this.lineageWarmTimer){
      // MUTANT:earliest-wins-noop
      if(due < this.lineageWarmDue){clearTimeout(this.lineageWarmTimer);this.lineageWarmTimer=null;}
      else return;
    }
    this.lineageWarmDue=due;
    this.lineageWarmTimer=setTimeout(()=>{
      this.lineageWarmTimer=null;this.lineageWarmDue=Infinity;
      if(this.stopping)return;
      if(writersHeldForIndexBuild()){this.deferForHold(this.resumeLineageWarm);return;}
      if(this.turnHeld()||(ioBudget.backgroundRoom()<=0)){this.scheduleLineageWarm(500);return;}
      if(this.upgradeYield()){this.scheduleLineageWarm(UPGRADE_RECHECK_MS);return;}
      // a delegated reply waiting on this thread's lineage is admitted past owner-first (hurryLineage)
      const admission=this.hurrying()?{admitted:true as const}:ownerFirst.admit("memory-lineage");
      if(!admission.admitted){this.scheduleLineageWarm(Math.max(500,admission.retryInMs));return;}
      let more=false;
      try{
        // q1026-batchfix H2: a slice earns no pause; the learning pass and the index batches are never held behind its length
        more=ioBudget.withSource("memory-idle",()=>this.options.onLineageWarm!(()=>this.turnHeld()||(ioBudget.backgroundRoom()<=0)||this.upgradeYield()));
      }catch(error){this.scheduleLineageWarm(this.sliceRetryMs(error));return;}
      if(more)this.scheduleLineageWarm(50);
    },delay);
    this.lineageWarmTimer.unref();
  }
  private statusScanTimer:ReturnType<typeof setTimeout>|null=null;
  /** Health and retention figures are measured a slice at a time in the background, so opening Memory reads a stored value. */
  private scheduleStatusScan(delay:number){
    if(this.stopping||this.statusScanTimer)return;
    this.statusScanTimer=setTimeout(()=>{
      this.statusScanTimer=null;
      if(this.stopping)return;
      if(writersHeldForIndexBuild()){this.deferForHold(this.resumeStatusScan);return;}
      if(this.turnHeld()||(ioBudget.backgroundRoom()<=0)){this.scheduleStatusScan(500);return;}
      if(this.upgradeYield()){this.scheduleStatusScan(UPGRADE_RECHECK_MS);return;}
      // Idle-only (F22): the figures are for the Details line; they wait for the owner's turn, typing and load.
      const admission=ownerFirst.admit("memory-status");
      if(!admission.admitted){this.scheduleStatusScan(Math.max(500,admission.retryInMs));return;}
      // An ask inside the passes' minimum interval: these steps measure nothing, so the ask stays owed and the figures are measured when
      // the interval ends (memv2 E6: nothing else comes back for it). Read before the steps: a pass that ends now starts a new interval
      // that no ask is waiting on.
      const asked=this.scanAsked,owedWait=asked?pagedScanWaitMs():0;this.scanAsked=false;
      if(owedWait>0){this.statusDirty=true;this.sweepSoon(owedWait+1);}
      let more=false;
      try{
        more=ioBudget.withSource("memory-idle",()=>{
          const a=stepHealthScan(10),b=stepRetentionScan(10);
          return a||b;
        });
      }catch(error){if(asked&&owedWait<=0)this.scanAsked=true;this.scheduleStatusScan(this.sliceRetryMs(error));return;}
      if(more)this.scheduleStatusScan(50);
    },delay);
    this.statusScanTimer.unref();
  }
  /** The one place parking maintenance is decided, reached by every dispatch (projection batch,
   * capture job) and by an idle cycle: one bounded step when there was nothing else to do, and
   * on every 16th dispatch so a standing backlog of either kind cannot starve it. */
  private maintain(dispatched:boolean){
    if(dispatched)this.workCyclesSinceMaintenance++;
    if(writersHeldForIndexBuild()){this.deferForHold(this.resumeWake);return;}
    if((!dispatched||this.workCyclesSinceMaintenance>=16||claimSettleSweepPending())&&parkMaintenancePending()){
      this.workCyclesSinceMaintenance=0;
      parkMaintenanceStep(database());
    }
  }
  /** Run `step` on the next turn of the event loop, or after `delayMs` (not at all once the controller is stopped). A step that waits
   *  (a gate refusal names the minute's start, a busy writer a moment) runs when its own timer fires: every BgDeferred names a finite
   *  time (its 60 s default, the minute's roll, a held pass's own time) and nothing runs the step sooner (q1026-batchfix r5, Fable :33677). */
  private later(step:()=>void,delayMs=0){
    const wait=(ms:number)=>{setTimeout(run,ms).unref();};
    const run=()=>{
      if(this.stopping)return;
      // While a turn is between slot and send the step waits (for at most TURN_HOLD_MAX_MS); the job stays leased and heartbeating.
      if(this.turnHeld()){setTimeout(run,100).unref();return;}
      // While a writer hold is in force the write waits for its release (never 50 ms busy attempts for the length of a VACUUM).
      if(writersHeldForIndexBuild()){this.deferForHold(run);return;}
      const started=performance.now();
      try{ioBudget.withSource("memory-worker",step);}
      catch(error){if(isBgDeferred(error)){wait(this.bgRetryMs(error));return;}this.swallowed("capture","helper","MEMORY_WORKER_MESSAGE_FAILED",error);}
      finally{traceSlowStep("memory.worker-message.deferred",performance.now()-started);}
    };
    if(delayMs>0)wait(delayMs);else setImmediate(run);
  }
  /** The next tick after a worker message: one wake-up is asked for it (wakes coalesce into one timer). */
  private scheduleTick(){
    this.wake();
  }
  private scheduleHeartbeat(child:ChildProcess) {
    if(this.heartbeat||!this.work||this.stopping)return;
    const due=performance.now()+10000;
    const beat=()=>{
      this.heartbeat=null;
      if(this.child!==child||!this.work||this.stopping)return;
      // A beat this late means the loop was stalled past the lease. The lease is fenced by generation, so it is
      // renewed all the same unless someone took the job over (A11); the log says how late, once a minute.
      // A turn on its way to the engine comes first (TURN_HOLD_MAX_MS at most, far inside the 30 s lease).
      if(this.turnHeld()){this.heartbeat=setTimeout(beat,100);this.heartbeat.unref();return;}
      const late=performance.now()-due;
      if(late>20_000)logSwallowed("capture","MEMORY_LEASE_BEAT_LATE",60_000);
      let alive=true;
      try{alive=ioBudget.withSource("memory-capture",()=>withBusyBudget(BACKGROUND_BUSY_MS,"heartbeat",()=>heartbeatMemoryJob(this.work!,this.owner)));}
      catch(error){
        // A held lock only delays the beat: the lease has 30 s and beats every 10.
        if(!isDatabaseBusy(error)&&!isBgDeferred(error))throw error;
        logSwallowed("capture",error,10_000);
      }
      // helperkill-1024 (MEMGATE-1024-RC11 start1-helper-forced): a lease that moved is not a hung helper. An owner's save takes over
      // the capture it cites (authority.ts captureCitedSourcesNow), an edit or a forget cancels it; the helper is alive and answering.
      // The beats stop; its late answer is fenced as stale (publishMemoryWork) and settles this.work (settleStale), and a helper that
      // never answers is still ended by the work deadline. Killing it here SIGKILLed a working helper mid-write (ruling L).
      if(alive)this.scheduleHeartbeat(child);
    };
    this.heartbeat=setTimeout(beat,10000);
    this.heartbeat.unref();
  }
  private clearInitWatch(){if(this.initWatch)clearTimeout(this.initWatch);this.initWatch=null;}
  private failInit(reason:string){
    if(this.idleAsk||(this.workerExit&&this.workerExit.child===this.child)||this.failedStart===this.child)return;
    this.clearInitWatch();
    this.captureReadyChild=null;
    this.failedStart=this.child;this.backOffStart(reason);
    if(this.life?.captureExpired&&this.life.child===this.child)this.setError("capture",reason);
    this.killOwn(this.child);
  }
  /** H.1 5-6: the open-exit streak. A qualifying exit: the helper said `index-opening`, exited with a nonzero code, sent no charge and no
   * `initialised`, and was not ended by the controller, planned, or stopping. Every other exit, and `initialised`, breaks the streak. The
   * second one asks the helper-independent probe (synchronous, never waits, a read-only open of the index); only `damaged` or `unsafe`
   * writes the overrun row (the next start then carries R, kind "open"). No await anywhere: the stop path is untouched. */
  private noteHelperExit(child:ChildProcess,code:number|null){
    const life=this.life?.child===child?this.life:null;
    const qualifying=!this.stopping&&life!==null&&life.opening&&!life.charged&&!life.initialised&&!life.own&&this.idleExit!==child&&typeof code==="number"&&code!==0;
    if(!qualifying){this.openExitStreak=0;return;}
    if(++this.openExitStreak<2)return;
    const started=performance.now();
    let probe:IndexProbe="busy";
    try{probe=probeIndexFile(join(DATA_DIR,"memory-index.db"));}
    catch(error){logSwallowed("index",error,isDatabaseBusy(error)?BUSY_RETRY_MS:undefined);}
    finally{traceSlowStep("memory.index-probe",performance.now()-started);}
    if(probe!=="damaged"&&probe!=="unsafe"){this.openExitStreak=0;logSwallowed("index","MEMORY_INDEX_OPEN_NOT_DAMAGE",MEMORY_IDLE_SWEEP_MS);return;}
    try{requestIndexOpenReset();this.openExitStreak=0;}
    catch(error){logSwallowed("index",error,isDatabaseBusy(error)?BUSY_RETRY_MS:undefined);/* the streak stays at 2: the next open exit asks again */}
  }
  /** A helper that never became ready: the status shows why, and the next start waits (30 s, doubling to 30 min). */
  private backOffStart(reason:string,exit?:{code:number|null;signal:string|null}){
    if(!this.quietWarmFailure(this.child))this.setError("helper",reason);
    // The exit code and signal say why the helper died; its stderr stays out (an error message there can carry job content).
    logSwallowed("capture",reason,undefined,Date.now(),exit);this.waitBeforeNextStart();
  }
  private waitBeforeNextStart(){
    // H.1 4: a start that was refused inside the hold failed for the hold's sake, not its own: no doubling, back at the hold's end.
    if(this.child&&this.holdRefusedChild===this.child&&this.workerExit?.child!==this.child&&!this.idleAsk&&this.idleExit!==this.child&&!this.stopping){
      const holdEnd=this.chargeStartEntry.at+(this.options.startHoldMs??CHARGE_START_HOLD_MS);
      this.respawnAt=Date.now()+Math.max(0,holdEnd-performance.now());this.exactRespawn=true;
      this.schedule(Math.max(50,this.respawnAt-Date.now()));
      return;
    }
    this.initFailures++;
    // The durable retired stop can outlive a helper that died before reporting it or before closing its reset.
    if(this.initFailures===1&&readStopMarker(join(DATA_DIR,"memory-index.db"))?.reason===indexQuarantine.RETIRED_FTS_STOP){
      this.respawnAt=Date.now();
      this.schedule(0);
      return;
    }
    this.respawnAt=Date.now()+Math.min(30*60_000,MEMORY_IDLE_SWEEP_MS*2**(this.initFailures-1));
  }
  /** A helper only a warm asked for, with no search waiting on it: its failure goes to the log, not the status. */
  private quietWarmFailure(child:ChildProcess|null){return child!==null&&child===this.warmStart&&this.queries.size===0;}
  private clearHeartbeat(){if(this.heartbeat)clearTimeout(this.heartbeat);this.heartbeat=null;}
  /** The helper's writes as an io-budget source, from the counts it reports (noteWorkerIo). Earlier builds read the index file
   * and its log from here, which missed every write cycle that ended between two samples: a merge, then a truncation, leaves the
   * log at zero and the file the same size (1.0.3 rehearsal 2, 240 MB/min unseen). */
  private registerWorkerBytes(){
    if(!this.unregisterBytes)this.unregisterBytes=ioBudget.registerByteSource("memory-worker",()=>this.workerBytes,{child:true});
  }
  /** A helper's cumulative counts, fsWrite blocks and index WAL bytes (worker.ts reportIo): the larger growth of the two since the last
   * report is charged (the same writes, seen twice; on win32 the blocks read 0 and the WAL bytes decide). Each helper counts from zero,
   * so its first report is charged whole: the baseline is the reporting helper's own (a new one starts at zero), and a count that fell
   * is a new process's too. A count that is missing or not finite is left out; a report with neither charges nothing. */
  private noteWorkerIo(child:unknown,blocks:unknown,bytes:unknown){
    const valid=(n:unknown):n is number=>typeof n==="number"&&Number.isFinite(n)&&n>=0;
    const b=valid(blocks)?blocks:undefined,w=valid(bytes)?bytes:undefined;
    if(b===undefined&&w===undefined)return;
    if(child!==this.workerBlocksChild||(b!==undefined&&b<this.workerBlocks)||(w!==undefined&&w<this.workerWalBytes)){this.workerBlocksChild=child;this.workerBlocks=0;this.workerWalBytes=0;}
    this.workerBytes+=this.spendChargeCredit(Math.max(b===undefined?0:(b-this.workerBlocks)*BLOCK_BYTES,w===undefined?0:w-this.workerWalBytes));
    if(b!==undefined)this.workerBlocks=b;
    if(w!==undefined)this.workerWalBytes=w;
    // IPC reports are transaction boundaries too: periodic writers share the
    // allowance now, rather than discovering a helper's storm at the minute tick.
    ioBudget.sampleByteSource("memory-worker");
  }
  private workerBlocksChild:unknown=null;
  private workerWalBytes=0;
  private acceptChildIo(child:ChildProcess,message:Record<string,unknown>):void{
    if(this.childIo?.child!==child||this.childIo.last||message.generation!==this.childIo.receipts.generation)return;
    if(message.final===true&&message.outcome!==undefined&&message.outcome!=="clean"&&message.outcome!=="sealed"){
      markIoMeterUnknown();
      return;
    }
    const receipt=this.childIo.receipts.accept(message);
    if(!receipt)return;
    const last=receipt.final?String(message.outcome??"final"):typeof message.reason==="string"&&message.outcome===`unsealed:${message.reason}`?message.outcome:undefined;
    if(last){
      this.childIo.last=last;
      const exit=this.exitState(child);
      exit.terminalAt??=Date.now();
      this.armExitWatch(exit);
    }
    try{this.noteWorkerIo(child,receipt.blocks,receipt.bytes);}
    catch(error){markIoMeterUnknown();logSwallowed("index",error);}
    if(receipt.final)try{child.send({type:"io-final-ack",generation:this.childIo.receipts.generation,sequence:message.sequence});}catch{/* receipt already accepted */}
  }
  /** MEMW r3.2.8 3.1.4: while the row is 'requested' the readers are drained before the helper that carries R starts (a scan of the old
   * set must not hold the file through trigger A's rename). */
  private spawnWithReset(){
    let requested=false;
    // The first read of the reset row writes it. An idle start is made for owed captures, so that write is capture work too.
    try{requested=(ioBudget.admissionIdle()?ioBudget.withSource("memory-capture",indexResetRequested):indexResetRequested())!==null;}catch(error){logSwallowed("index",error,isDatabaseBusy(error)?BUSY_RETRY_MS:undefined);this.schedule(BUSY_RETRY_MS);return;}
    if(!requested||memoryIndexScansActive()===0){this.spawn();return;}
    this.runResetDrain(()=>{
      if(this.child||this.stopping)return;
      // (q1024-memsearch-fable: the start waited for the readers, and one drain serves every start asked for meanwhile (the tick's, a
      // waiting search's, the owner's save), so it is decided again now, from what is owed now and not from who asked first: the owner
      // may have paused memory meanwhile. Paused or off: a waiting search is answered as the helper having left, and a helper starts
      // only for the owner's own save or deletion, the two things the tick and the save route start one for in every mode.)
      const on=this.searchStartAllowed();
      if(!on)this.rejectWaitingSearches();
      if(on||this.ownerSaves.size>0||this.ownerDeletionOwed())this.spawn();
    });
  }
  /** Index work an owner deletion left (its removals, or the scrub the index owes): the tick starts a helper for it in every mode. A
   * read that fails says no: the next tick looks again. */
  private ownerDeletionOwed():boolean{
    try{return this.scrubOwed||this.retiredResetOwed()||hasPendingProjection(database(),true);}
    catch(error){logSwallowed("index",error,isDatabaseBusy(error)?BUSY_RETRY_MS:undefined);return false;}
  }
  /** A reset is deletion work, owed in every mode, only while the index it replaces still holds deleted words: a retired word index (left by
   * a step back to 1.0.25), or a stopped file that owes its deletion scrub. Any other reset waits for memory to be on (ASTRA High on
   * 289189c9d4). Seen from the reported stop, the stop marker on disk, the reset's own set-aside record (a cut after the rename), or the
   * stopped file itself. */
  private retiredResetOwed():boolean{
    if(this.stopSeen?.reason===indexQuarantine.RETIRED_FTS_STOP)return true;
    try{
      if(!indexResetPending())return false;
      const path=join(DATA_DIR,"memory-index.db");
      return readStopMarker(path)?.reason===indexQuarantine.RETIRED_FTS_STOP||indexQuarantine.readResetAside(path)!==null||indexQuarantine.indexFileOwesDeletion(path);
    }catch(error){logSwallowed("index",error,isDatabaseBusy(error)?BUSY_RETRY_MS:undefined);return false;}
  }
  private rejectWaitingSearches(){for(const pending of this.queries.values()){pending.cleanup();pending.reject(new Error("MEMORY_WORKER_EXITED"));}this.queries.clear();}
  /** H.1 4 / H.2 3: a start that carries R waits until the controller is OPEN_RESERVE_MIN_AGE_MS old, so its open can use the reserve; only
   * while the hold is in force (past it, or at startHoldMs 0, it starts at once). 0 when no wait is owed. */
  private resetSpawnWaitMs():number{
    const age=performance.now()-this.chargeStartEntry.at;
    if(age>=OPEN_RESERVE_MIN_AGE_MS||age>=(this.options.startHoldMs??CHARGE_START_HOLD_MS))return 0;
    try{if(indexResetRequested()===null)return 0;}catch{return 0;}
    return OPEN_RESERVE_MIN_AGE_MS-age+1;
  }
  /** MAIN-RULING 2026-11-22T19:35Z idle-relaunch: no capture waits on the owner returning. While the owner is idle the controller starts
   * the helper by itself only when a capture is owed, on a capture-sourced boot grant inside the idle allowance. The queue is the durable
   * memory_jobs table, so a restart before the drain loses nothing.
   * MAIN-RULING 2026-11-22T20:47:34Z idle-retry (b): one LIVE helper per idle window, not one attempt. A start that fails while idle is
   * tried again inside the same window on the existing start backoff (respawnAt: 30 s, doubling, capped at 30 min; the tick that finds
   * no helper and the backoff passed makes the start, as it does with the owner present). Each retry counts
   * against the idle write allowance: a retry's boot grant, and every grant of an idle start that died before it was ready, is taken out
   * of the owed-capture term (ioBudget.countAgainstIdle), so a crash loop is bounded by the backoff and by the idle minute. The owner
   * wins: an idle retry is made only while the server is idle (a start made with the owner present is the ordinary one, behind the turn
   * hold and the owner-first gate), so the retries stop when the idle window ends. */
  /** The helper started by the idle rule above, until it is ready: its index open is admitted as capture work. */
  private idleStartChild:ChildProcess|null=null;
  /** q1025-forgetkill: the helper spawn() started only for an owner deletion's owed index removals (no owner waiting): its open is owner work. */
  /** q1024-memsearch-fable (MAIN-RULING memint-3 (2)): the owner's own memory work never asks the io-budget, the bg-grant or any
   *  background admission. "The owner is waiting" is a live fact, never a sticky flag: a search is queued, the owner's own save waits
   *  for its index insert, or a turn or draft announced itself inside the last OWNER_WAIT_MS (warmForIntent). The boot warm timer, a
   *  capture and a retry after a failed start are not the owner: they keep the background budget. */
  private ownerWaitUntil=0;
  private offOwnerSave:(()=>void)|null=null;
  private ownerWaiting():boolean{return this.queries.size>0||(this.indexing&&this.ownerSaveBatch!==null&&this.ownerSaveBatch===this.indexRequestId)||Date.now()<this.ownerWaitUntil;}
  /** A ticket for the owner's own work. It is not asked of the ledger and reserves nothing there (settling it is a no-op); the helper's
   *  native byte cap still bounds each write to it. */
  private ownerTicket(bytes:number):AdmissionTicket{return Object.freeze({bytes,debtBytes:0,expiresAt:ioMeterWallTime()+60_000,minute:-1,cls:"FGCOPY" as const,observed:0});}
  /** The owner began to wait on a helper that holds a refused ask (its open, or the batch ahead of the owner's save): the ask is made
   *  again now instead of at the minute's roll (worker.ts "grant-retry"). */
  private ownerNudge(){
    const child=this.child;
    if(!child||this.stopping||this.idleExit===child)return;
    // only a helper that has begun its index open can hold a refused ask (before `init` it reads no other message)
    try{if(this.life?.child===child&&(this.life.opening||this.ready)&&child.connected!==false)child.send({type:"grant-retry"});}catch{/* the helper is going away: the next start is the owner's */}
  }
  /** MAIN-RULING memint-3 (3): the owner's own saved memory is indexed at save time. Records the owner just saved (authority.ts
   *  applyMemoryApproval -> jobs.ts notifyOwnerSave), until their one small index batch is sent; that batch goes to the helper at once,
   *  outside the tick: no turn hold, no pacing, no 60 s start hold, no admission. */
  private ownerSaves=new Map<string,{id:string;version:number;tries?:number}>();
  /** The saves the batch in flight was sent for. The helper commits a batch in groups and its last answer names only the last group
   *  (the tick sends the still-pending rest again on its own); a save that answer does not name is queued again here, at most
   *  OWNER_SAVE_TRIES times, so no save of a large batch is left to the background batches. */
  private ownerSaveTaken:Array<[string,{id:string;version:number;tries?:number}]>=[];
  /** The index batch in flight that carries the owner's save (its requestId). */
  private ownerSaveBatch:string|null=null;
  /** The receipt stage of the batch in flight, asked again now (a save was queued behind it). */
  private receiptsKick:(()=>void)|null=null;
  /** The batch that carried the owner's saves ended without the helper's answer (the helper went away, the index reported a failure,
   *  or the send itself failed): its saves are queued again, each at most OWNER_SAVE_TRIES times, and go to the next ready helper at
   *  once. Without this they were left to the background batches (precheck r4 High). */
  private requeueOwnerSaves(){
    const taken=this.ownerSaveTaken;this.ownerSaveTaken=[];this.ownerSaveBatch=null;
    // (OPUS r6 M1: also with none taken: a save queued behind a background batch that failed goes now, not at the 30 s sweep)
    if(this.stopping)return;
    for(const [key,ref] of taken)if((ref.tries??0)<OWNER_SAVE_TRIES&&!this.ownerSaves.has(key))this.ownerSaves.set(key,{...ref,tries:(ref.tries??0)+1});
    if(this.ownerSaves.size){this.ownerWaitUntil=Date.now()+OWNER_WAIT_MS;this.later(()=>this.sendOwnerSaves());}
  }
  /** The records a consolidation run learned (its candidateIds), each at every version whose index receipt is still pending. */
  private indexLearned(result:unknown){
    const ids=result&&typeof result==="object"&&"candidateIds" in result&&Array.isArray(result.candidateIds)?result.candidateIds:[];
    try{for(const id of ids)for(const row of database().prepare("SELECT record_version FROM memory_projection_receipts WHERE record_id=?").all(String(id)))this.indexOwnerSave(String(id),Number(row.record_version));}
    catch(error){logSwallowed("index",error);/* the receipts stay pending: the tick's own batches index them */}
  }
  indexOwnerSave(id:string,version:number){
    if(this.stopping||!this.started)return;
    // (no cap and no eviction: an entry is one id and version, there is one per approval the owner made, and every one of them is owed)
    this.ownerSaves.set(`${id}\u0000${version}`,{id,version});this.ownerWaitUntil=Date.now()+OWNER_WAIT_MS;
    this.later(()=>this.sendOwnerSaves());
  }
  private sendOwnerSaves(){
    if(this.stopping||!this.ownerSaves.size)return;
    let grantId:string|null=null;
    try{
      if(!this.child){if(Date.now()>=this.respawnAt)this.spawnWithReset();return;}
      const child=this.child;
      // a batch ahead of it, or the open: the helper's refused ask is made again now and answered as the owner's
      if(!this.ready||this.indexing||this.idleExit===child){this.ownerNudge();this.receiptsKick?.();return;}
      if(this.settleOverrun(child)||!(this.child===child&&this.ready&&this.idleExit!==child))return;
      const taken=[...this.ownerSaves.entries()].slice(0,16);
      // (a record no longer pending was indexed by a batch that carried it, or withdrawn: nothing is owed for it; saves past the
      // sixteen of one batch stay queued and go with the next one, as soon as this one is acknowledged. OPUS r6 M2: they leave the
      // queue before the read, so a read that throws leaves them to the tick's own batches, never holds the tick behind them)
      for(const [key] of taken)this.ownerSaves.delete(key);
      const records=taken.flatMap(([,ref])=>pendingProjectionRecord(database(),ref.id,ref.version));
      if(!records.length){if(this.ownerSaves.size)this.later(()=>this.sendOwnerSaves());return;}
      const page=ioMeterPageSize(),frames=indexStepFrames(4096,page),maximum=commitCeiling(frames,4096,page)+checkpointCeiling(frames,4096,page)+4*page;
      const grant=this.ownerTicket(maximum);grantId=randomUUID();this.helperGrants.set(grantId,grant);
      this.indexing=true;this.indexDeadline=Date.now()+INDEX_BATCH_MS(1);
      this.indexRequestId=this.ownerSaveBatch=randomUUID();this.ownerSaveTaken=taken;
      this.indexSent=new Map(records.map(r=>[`${String(r.id)}\u0000${Number(r.version)}`,String(r.state)]));
      this.indexRolled=new Set(records.filter(r=>Number(r.rolled)===1).map(r=>`${r.id}\u0000${r.version}`));this.indexTexts=sentTextDigests(records);
      child.send({type:"index",grant:{...grant,id:grantId,stepBytes:maximum,purpose:"bg"},requestId:this.indexRequestId,records:records.map(r=>({id:String(r.id),version:Number(r.version),scopeId:String(r.scopeId),text:r.state==="deleted"?"":String(r.text),deleted:r.state==="deleted",archived:r.state!=="active",...Number(r.rolled)===1?{rolled:true}:{},ageKey:r.ageKey===null||r.ageKey===undefined?null:Number(r.ageKey)}))});
    }catch(error){
      // the record stays pending in its receipt: the tick's own batches carry it, as before
      // (a send that failed after the batch was marked in flight: nothing is in flight, and its saves are queued again; the ticket
      // made for it went to no helper, so no settle will ever name it: it is dropped here, not kept until the helper exits)
      if(grantId!==null)this.helperGrants.delete(grantId);
      if(this.ownerSaveBatch!==null&&this.ownerSaveBatch===this.indexRequestId){this.indexing=false;this.indexRequestId=null;}
      // (only a batch that was taken: a throw before the dequeue would otherwise resend itself at once, forever: OPUS r7 Medium)
      if(this.ownerSaveTaken.length)this.requeueOwnerSaves();logSwallowed("index",error);
    }
  }
  /** A capture this controller could claim now: memory is on, no roster hold is in force, and a capture-stage job is due (looked for with no row limit: a backlog of other due rows ahead of it hides nothing). A read
   * that fails (a locked database) says no: the start waits for the next look, it is never made on a guess. */
  private idleCaptureOwed():boolean{
    try{return ["capture","active"].includes(memoryState().mode)&&hasClaimableMemoryJob()&&hasDueCaptureJob();}catch{return false;}
  }
  /** 1.0.24 catchup (MAIN 2026-11-30T18:47:51Z; Astra acct8 on 8dc2b774aa): the index catch-up is in the relief queue (its records waited
   *  BG_MAX_DEFERRAL_MS). While idle it needs a helper as an owed capture does: none leaves on an idle exit, and on the minute the index
   *  holds the relief grant (which also serves the helper's index open) one is started. */
  private idleIndexOwed():boolean{try{return this.indexing||(["capture","active"].includes(memoryState().mode)&&this.pendingProjection());}catch{return false;}}
  /** The helper the idle rule started, ended by the controller because the queue drained before it could initialise (its exit is planned, not a failed start). */
  private idleDrainEnd:ChildProcess|null=null;
  /** The helper whose index step the controller has refused: its index object exists (the refusal is what its open returns on), so its
   * exit can seal and send a final receipt. Before that (init not sent yet, or the open still under way) an exit's receipt is not final. */
  private heardAt=0;
  private progressAt=0;
  private progressCounts:{seq?:number;blocks?:number;bytes?:number}={};
  private beatWrite=false;
  private lastGrantRequest:string|undefined;
  private lastWalDrain:boolean|undefined;
  /** While idle, no start is made before this (wall clock): one start-backoff step after a drained helper was ended. Idle starts only; a start made for the owner never reads it. */
  /** MAIN-RULING 2026-11-22T22:47:40Z idle-drained: a drained idle helper (no owed capture, nothing in flight) exits; the controller
   * ends it, and no index step is opened to reach an idle exit. A helper the idle rule started lands the owed captures without its
   * index (the open needs more than an idle minute admits, and stays closed while idle). Once nothing is owed and nothing is in flight
   * it has no more to do while the owner is away, so the controller ends it: no process stays up for the idle window, no index byte is
   * written, the exit costs no idle allowance, and it does not count as a failed start (initFailures and respawnAt are untouched). The
   * next owed capture gets a fresh helper on the start backoff: while idle, not before one backoff step (30 s) after its exit, so
   * captures that arrive one by one cost at most two starts a minute. The owner's return starts a helper as it always has. */
  private askIdleExit(child:ChildProcess){
    this.idleExit=child;this.captureReadyChild=null;this.ready=false;this.modelReady=false;
    this.clearInitWatch();
    this.idleAsk={child,nextAsk:Date.now()};
    this.updateIdleAsk(this.idleAsk);
  }
  private updateIdleAsk(ask:IdleAsk){
    if(this.idleAsk!==ask)return;
    clearTimeout(ask.timer);
    const child=ask.child;
    if(this.child!==child||this.stopping||this.workerExit?.child===child){this.idleAsk=null;return;}
    const now=Date.now();
    // 1.0.24 catchup (Astra acct9 on 2106cfbe8b): an exit begun before the index entered the relief queue is cut short like one with a capture owed
    let needed=this.queries.size>0||this.idleCaptureOwed()||this.idleIndexOwed();
    if(!needed)try{needed=!ioBudget.admissionIdle();}catch{/* wait for the next readable idle state */}
    ask.neededSince=needed?ask.neededSince??now:undefined;
    const stopAt=ask.neededSince===undefined?Infinity:ask.neededSince+MEMORY_WORKER_INIT_MS;
    if(now>=stopAt){
      this.idleAsk=null;
      this.closeChild(child,MEMORY_IDLE_SWEEP_MS);
      return;
    }
    if(now>=ask.nextAsk){
      ask.nextAsk=now+MEMORY_IDLE_DRAIN_EXIT_MS;
      try{child.send({type:"idle-exit"});}catch{/* the exit event releases the slot */}
    }
    ask.timer=setTimeout(()=>this.updateIdleAsk(ask),Math.min(ask.nextAsk,stopAt)-now);
    ask.timer.unref?.();
  }
  private exitState(child:ChildProcess):WorkerExit{
    if(this.workerExit?.child===child)return this.workerExit;
    let resolve!:()=>void;
    const done=new Promise<void>(finish=>{resolve=finish;});
    return this.workerExit={child,quiet:MEMORY_IDLE_SWEEP_MS,done,resolve};
  }
  private closeChild(child:ChildProcess,quiet:number,halt=false):Promise<void>{
    const exit=this.exitState(child);
    exit.quiet=Math.min(exit.quiet,quiet);
    if(quiet===MEMORY_WORKER_STOP_GRACE_MS){
      // Quit must join this worker before the server deadline even if checkpoints finish or a standalone Stop is already underway.
      if(serverQuitting())exit.stopDeadline=Math.min(exit.stopDeadline??Infinity,performance.now()+MEMORY_WORKER_STOP_GRACE_MS);
      else exit.stopDeadline??=performance.now()+MEMORY_WORKER_STOP_LIMIT_MS;
    }
    if(halt)exit.haltQuietSince??=Date.now();
    if(exit.stopAt===undefined&&exit.terminalAt===undefined){
      exit.stopAt=Date.now();
      exit.reset=!halt&&this.idleExit===child&&!this.idleAsk&&quiet===MEMORY_WORKER_STOP_GRACE_MS;
      this.sampleExitDisk(exit,exit.stopAt);
      if(!exit.reset)try{
        if(quiet!==MEMORY_WORKER_STOP_GRACE_MS||child.pid!==undefined||this.childIo?.receipts.negotiated)child.send({type:"io-stop",...!halt&&this.stopping&&this.child===child&&this.indexing&&this.indexRequestId?{batch:this.indexRequestId}:{}});
        // W-B5: this helper was not told io-stop (no pid and no receipts negotiated: a start that never became a process), so no orderly FINAL
        // write is coming: its close keeps the plain grace. A helper told io-stop keeps the write liveness bound while a grant is open (idle W2).
        else{exit.untold=true;if(child.connected!==false)child.disconnect();}
      }catch{/* the watch also covers a lost channel */}
    }
    this.armExitWatch(exit);
    return exit.done;
  }
  /** W5 (base c7831998e5 stop letGo): a kill not seen to land by the kill wait, on a helper no exit handler releases, is let go here:
   * its WAL reader is released, its receipts end and it is dropped, so the close (and a stop waiting on it) always ends. */
  private letGo(exit:WorkerExit){
    const child=exit.child;
    clearTimeout(exit.timer);this.workerExit=null;this.releaseWalReaderOf(child);
    if(this.child===child){
      if(this.childIo?.child===child){this.childIo.receipts.exit();this.childIo=null;}
      clearTimeout(this.idleAsk?.timer);this.idleAsk=null;this.releaseChild=null;
      this.clearHeartbeat();this.failWork(this.stopping?"MEMORY_WORKER_STOPPED":"MEMORY_WORKER_EXITED");this.child=null;this.ready=false;this.indexing=false;this.modelReady=false;this.idleExit=null;this.warmStart=null;this.clearInitWatch();
    }
    exit.resolve();
  }
  private sampleExitDisk(exit:WorkerExit,now:number){
    const path=join(DATA_DIR,"memory-index.db");
    const files=[path,path+"-wal"].map(path=>{
      try{const stat=statSync(path,{bigint:true});return `${stat.size}:${stat.mtimeNs}`;}catch{return "";}
    });
    let writes:bigint|undefined;
    if(process.platform==="linux"&&exit.child.pid)try{
      const value=/^write_bytes:\s+(\d+)$/m.exec(readFileSync(`/proc/${exit.child.pid}/io`,"utf8"))?.[1];
      if(value!==undefined)writes=BigInt(value);
    }catch{/* file stats still cover visible index writes */}
    const prev=exit.disk;
    if(prev&&(files.some((file,i)=>file!==""&&file!==prev.files[i])
      ||(writes!==undefined&&prev.writes!==undefined&&writes>prev.writes))){
      this.progressAt=now;
      exit.diskProgressAt=now;
    }
    exit.disk={at:now,files,writes};
  }
  private armExitWatch(exit=this.workerExit){
    if(!exit)return;
    // W5: a close whose helper is no longer the controller's (let go, or replaced) waits on nothing: its stop must not hang on it.
    if(this.child!==exit.child){clearTimeout(exit.timer);if(this.workerExit===exit)this.workerExit=null;exit.resolve();return;}
    clearTimeout(exit.timer);
    const now=Date.now();
    let deadline:number,wake=Infinity;
    if(exit.killAt!==undefined)deadline=exit.killAt+MEMORY_WORKER_KILL_WAIT_MS;
    else if(exit.terminalAt!==undefined)deadline=exit.terminalAt+MEMORY_WORKER_EXIT_WAIT_MS;
    else if(exit.stopAt!==undefined&&exit.disk){
      if(now-exit.disk.at>=MEMORY_WORKER_EXIT_DISK_MS)this.sampleExitDisk(exit,now);
      // Desktop Quit must finish the helper inside the owning server's shorter shutdown allowance.
      const checkpoint=!exit.untold&&!serverQuitting()&&this.checkpointInFlight;
      const writing=!exit.untold&&(this.helperGrants.size>0||this.beatWrite);
      // A blocked synchronous writer can only signal liveness through disk progress.
      const heard=Math.max(exit.stopAt,this.heardAt,writing||checkpoint?exit.diskProgressAt??0:0);
      const quiet=writing?MEMORY_WORKER_INIT_MS:checkpoint?CHECKPOINT_STOP_QUIET_MS:exit.quiet;
      deadline=Math.min(heard+quiet,Math.max(exit.stopAt,this.progressAt)+MEMORY_WORKER_INIT_MS);
      if(!checkpoint&&exit.haltQuietSince!==undefined)deadline=Math.min(deadline,exit.haltQuietSince+MEMORY_WORKER_STOP_GRACE_MS);
      if((writing||checkpoint)&&now>=deadline&&now>exit.disk.at){
        this.sampleExitDisk(exit,now);
        if(exit.diskProgressAt===now){this.armExitWatch(exit);return;}
      }
      wake=exit.disk.at+MEMORY_WORKER_EXIT_DISK_MS;
    }else return;
    if(exit.stopDeadline!==undefined&&exit.killAt===undefined)deadline=Math.min(deadline,now+exit.stopDeadline-performance.now());
    if(now>=deadline){
      // W5: a stop's helper whose kill is not seen to land is let go (base stop letGo): no exit happened, so no failed start is counted
      // and the next start is not held back. Outside a stop the exit handler releases it as an unseen SIGKILL exit (idle).
      if(exit.killAt!==undefined){if(!this.stopping)this.releaseChild?.(null,"SIGKILL");if(this.workerExit===exit)this.letGo(exit);return;}
      exit.killAt=now;
      try{this.killOwn(exit.child);}catch(error){logSwallowed("capture",error);}
      this.armExitWatch(exit);
      return;
    }
    exit.timer=setTimeout(()=>this.armExitWatch(exit),Math.min(deadline,wake)-now);
    if(!this.stopping)exit.timer.unref?.();
  }

  private modelManifest(){
    const manifestFile=join(SERVER_ROOT,"memory-model-manifest.json");
    return this.options.manifest??JSON.parse(readFileSync(existsSync(manifestFile)?manifestFile:join(SERVER_ROOT,"..","shared","memory-model-manifest.json"),"utf8"));
  }
  private spawn() {
    const idle=ioBudget.admissionIdle();
    // q1024-memsearch-fable (MAIN-RULING memint-3 (2)): a start the owner is waiting on (a search, the owner's own save, a turn or draft
    // about to search) is the owner's, never background work. It asks no admission: not the owed-capture rule, the idle rest or the
    // minute's background room. On the real store the 23,076-capture backlog had spent every minute's room, the start was refused until
    // the minute rolled and recall fell back to keywords for the whole turn. Every other start keeps its budget, as before.
    // q1025-forgetkill (MAIN-RULING :16617 (2)): index removals an owner deletion left (a Forget whose process ended before the helper
    // took them, then an idle start) are the owner's work too, so the forgotten words leave memory-index.db without waiting for a busy minute
    const waiting=this.ownerWaiting(),owner=waiting||this.ownerDeletionOwed();
    if(idle&&!owner&&!this.idleCaptureOwed()&&!this.idleIndexOwed()){this.schedule(ioBudget.nextAdmissionMs());return;}
    const wait=this.resetSpawnWaitMs();
    if(wait>0){this.schedule(wait);return;}
    this.exactRespawn=false;
    this.registerWorkerBytes();
    this.initDeadline=Date.now()+MEMORY_WORKER_INIT_MS;this.captureReadyChild=null;this.idleExited=false;this.modelReady=false;this.warmSent=false;
    // The helper may rebuild or rename a damaged index while it starts. q1024-recallreader (QUESTION q1024-recallhydra FABLE-DESIGN): the
    // main process's reader was shut here at every start, for the whole start, and on the owner's store every turn recall inside a start
    // came back empty (index=blocked). It is shut at the fork now only when this start is known to replace the file (startHoldsReader). A
    // plain start leaves it open, and a helper that then finds a damaged set asks first (answerSetAside) and renames only once this
    // process holds no handle on it.
    if(this.startHoldsReader(idle&&!owner))blockMemoryIndexReader(idle&&!owner?"fork-idle":"fork");
    // The bundled model's own verification (once per process) still runs, for its adoption (model-location.ts verifiedHook); init never waits for it.
    try{if(!this.options.modelDirectory&&bundledModelDirectory())void resolveMemoryModelDirectory(this.modelManifest(),{dataDir:DATA_DIR}).catch(()=>{});}catch{/* "ready" reads it again and fails the start as before */}
    const generation=randomUUID();
    let child:ChildProcess;
    try{
      // Resolve relative temp paths before the helper switches to SERVER_ROOT.
      const tempEnv:NodeJS.ProcessEnv={};
      for(const key of ["TEMP","TMP","TMPDIR"]){
        const value=process.env[key];
        if(value)tempEnv[key]=isAbsolute(value)?value:resolve(value);
      }
      child=fork(SPAWNED_PROXIES.memoryWorker,[],withHideInherit({execArgv:["--experimental-strip-types"],stdio:["ignore","pipe","pipe","ipc"],
      // The helper protects its cwd from meter copies. The launcher's home can contain Windows TEMP.
      cwd:SERVER_ROOT,
      env:{...tempEnv,ELECTRON_RUN_AS_NODE:"1",
        MURAGE_IO_GENERATION:generation,
        ...(process.env.NODE_ENV==="test"?{NODE_ENV:"test",MURAGE_ENGINE_EXCLUSION_PATH:process.env.MURAGE_ENGINE_EXCLUSION_PATH}:{}),
        ...(process.env.MURAGE_RESOURCES_PATH?{MURAGE_RESOURCES_PATH:process.env.MURAGE_RESOURCES_PATH}:{}),
        ...(process.env.OMB_RESOURCES_PATH?{OMB_RESOURCES_PATH:process.env.OMB_RESOURCES_PATH}:{}),
        ...(process.env.MURAGE_PACKAGED?{MURAGE_PACKAGED:process.env.MURAGE_PACKAGED}:{}),
        // The helper loads the server's config, which reads the home directory as it loads: it gets the server's own data
        // directory and home, or an account with no home entry cannot start a helper at all (RED2C).
        MURAGE_DATA_DIR:DATA_DIR,...(process.env.HOME?{HOME:process.env.HOME}:{}),...(process.env.USERPROFILE?{USERPROFILE:process.env.USERPROFILE}:{}),...(process.env.MURAGE_MEMORY_BACKEND==="wasm"?{MURAGE_MEMORY_BACKEND:"wasm"}:{}),...(process.env.SystemRoot?{SystemRoot:process.env.SystemRoot}:{})}}));
    }catch(error){
      // idle-retry: a fork that throws while idle is a failed idle start like any other: the next one waits on the start backoff
      // (30 s, doubling), it is not made again at the next tick. Recall is not left shut out by the start that never was. A start a
      // waiting search asked for is the owner's and keeps its own handling.
      if(idle&&!this.queries.size){this.unblockUnlessResetRequested();this.waitBeforeNextStart();}
      throw error;
    }
    this.heardAt=0;this.progressAt=0;this.progressCounts={};this.beatWrite=false;this.checkpointInFlight=false;this.lastGrantRequest=undefined;this.lastWalDrain=undefined;
    this.unjoined.add(child);child.once("exit",()=>{this.unjoined.delete(child);});
    this.child=child;this.life={child,opening:false,charged:false,initialised:false,own:false};this.idleStartChild=idle&&!owner?child:null;
    this.childIo={child,receipts:new ChildIoReceipts(generation,markIoMeterUnknown)};
    // The tick checks this deadline only when work is owed. With nothing owed (a warm at boot) a helper stuck starting would leave recall shut out for good.
    // One sweep later than the deadline, so when work is owed the tick still decides, on its own timing.
    this.clearInitWatch();
    this.initWatch=setTimeout(()=>{this.initWatch=null;if(this.child===child&&!this.ready&&!this.stopping)this.failInit("MEMORY_WORKER_INIT_TIMEOUT");},MEMORY_WORKER_INIT_MS+MEMORY_IDLE_SWEEP_MS);
    this.initWatch.unref?.();
    // What the helper prints when it swallows a failure reaches the log (rate limited), not the void.
    for(const stream of [child.stderr,child.stdout]){
      const forward=makeStderrForwarder();
      stream?.setEncoding("utf8");
      stream?.on("data",chunk=>{
        if(this.child===child){this.heardAt=Date.now();this.armExitWatch();}
        forward(String(chunk));
      });
    }
    child.on("message", (message: unknown)=>this.receiveWorkerMessage(child,message));
    let pipeClosed=false;
    const gone=(code:number|null=null,signal:string|null=null)=>{this.releaseWalReaderOf(child);if(this.child===child){
      const exit=this.workerExit?.child===child?this.workerExit:null;
      const last=this.childIo?.child===child?this.childIo.last:undefined;
      const final=this.childIo?.child===child&&this.childIo.receipts.final;
      const orderlyUnsealed=last?.startsWith("unsealed:")&&code===0&&signal===null;
      const closing=Boolean(exit||this.idleAsk);
      if(closing&&!exit?.reset&&!final&&!orderlyUnsealed&&this.failedStart!==child)this.backOffStart("MEMORY_WORKER_EXIT_NOT_FINAL",{code,signal});
      clearTimeout(this.idleAsk?.timer);this.idleAsk=null;
      if(exit){clearTimeout(exit.timer);this.workerExit=null;exit.resolve();}
      this.releaseChild=null;
      if(this.childIo?.child===child){this.childIo.receipts.exit();this.childIo=null;}
      // failInit has already counted its own kill. An unsolicited pre-ready exit still backs off, with the pipe death reported separately.
      if(!closing&&!this.ready&&!this.stopping&&this.idleExit!==child&&this.failedStart!==child)this.backOffStart(pipeClosed?"MEMORY_WORKER_EXITED":"MEMORY_WORKER_START_FAILED",{code,signal});
      // idle-retry: an idle start that died before it was ready captured nothing: what it was granted counts against the idle allowance.
      const failedIdleStart=this.idleStartChild===child&&(closing?!final&&!orderlyUnsealed:!this.ready&&!this.stopping&&this.idleExit!==child);
      for(const ticket of this.helperGrants.values()){if(failedIdleStart)ioBudget.countAgainstIdle(ticket);ioBudget.settle(ticket,ticket.bytes);}
      this.helperGrants.clear();
      this.failedStart=null;this.warmStart=null;this.clearInitWatch();
      this.noteHelperExit(child,code);
      this.unblockUnlessResetRequested();setIndexWriterDrain(false);setWalCheckpointRequester(null);setScrubRewriteFinisher(null);this.settleCheckpoints(false);
      if(this.startReset?.child===child)this.startReset=null;
      // A helper that goes away because Murage is quitting says nothing about the job it held: it reschedules without spending an attempt.
      this.modelReady=false;const planned=this.idleExit===child;this.idleExit=null;if(planned&&!this.stopping&&this.idleDrainEnd!==child)this.idleExited=true;
      // The rest before the next idle start is counted from the exit, not from the ask: a helper that leaves late does not use it up.
      if(this.idleDrainEnd===child)this.idleDrainEnd=null;
      if(this.indexing&&!closing&&!planned&&!this.stopping)this.indexBatchFailed();
      this.clearHeartbeat();this.failWork(this.stopping?"MEMORY_WORKER_STOPPED":"MEMORY_WORKER_EXITED");this.child=null;this.ready=false;this.indexing=false;
      // q1024-memsearch-fable: the owner's saves this helper held unanswered go to the next helper at save-time priority
      this.requeueOwnerSaves();
      // Design 3.1: a helper that went away may have left work no trigger will announce again; the open-time probes run once more.
      if(!this.stopping)probeWakes("helper-restart");
      // A planned exit (idle or reset-exit) loses no search that was never sent: it waits for the next helper. One already sent to this
      // helper is rejected now (r3.2.8c M3), so the search's own fallback answers inside its deadline.
      if(planned&&!this.stopping)for(const [requestId,pending] of this.queries)if(pending.sent){this.queries.delete(requestId);pending.cleanup();pending.reject(new Error("MEMORY_WORKER_EXITED"));}
      // (q1024-memsearch-fable, ASTRA n4:9374: paused means paused here too. A search that was waiting when the owner paused memory starts
      // no helper: it is answered below as the helper having left, and its own fallback replies.)
      // memremove-b R7 (MAIN-RULING simplify, ASTRA d9e9c11bde): a search waiting on a planned exit never reads the start back-off; the
      // drain decides again what is owed (q1024-memsearch-fable).
      if(planned&&!this.stopping&&this.queries.size&&this.searchStartAllowed())this.spawnWithReset();
      else this.rejectWaitingSearches();
      let delay=MEMORY_IDLE_SWEEP_MS;
      if(!this.stopping)try{delay=Math.min(delay,nextMemoryJobDelay()??delay);}catch{/* the lease remains recoverable by the fallback */}
      // A record that arrived while the helper was leaving was seen by a tick that found no ready helper and did nothing: look again now.
      if(planned&&!this.stopping)delay=0;
      this.schedule(delay);
    }};
    this.releaseChild=gone;
    child.on("exit",gone);
    // A process that never started has no exit to wait for.
    child.on("error",error=>{
      if(PIPE_GONE.has(causeOf(error))){
        logSwallowed("capture","MEMORY_WORKER_PIPE_CLOSED");
        if(this.child!==child)return;
        // Before the first lease or readiness, losing the init pipe ends the start itself.
        if(!this.ready&&!this.work&&!this.stopping&&!this.idleAsk&&this.workerExit?.child!==child&&this.idleExit!==child)this.failInit("MEMORY_WORKER_START_FAILED");
        else{pipeClosed=true;this.killOwn(child);}
        return;
      }
      if(!this.quietWarmFailure(child))this.setError("helper","MEMORY_WORKER_START_FAILED");
      logSwallowed("capture",error);
      if(child.pid===undefined){this.unjoined.delete(child);gone();}
    });
  }
  /** A message from the helper. While a writer hold is in force, a message whose handling writes is queued (in order) and dispatched once
   * the hold is released; the read-only ones (search results, checkpoint answers, the hello) are not held, so a search never waits on a VACUUM. */
  private settleHelperGrant(message:unknown):void {
    const receipt=message as {id?:string;used?:unknown};
    const ticket=typeof receipt.id==="string"?this.helperGrants.get(receipt.id):undefined;
    if(ticket&&Number.isSafeInteger(receipt.used)&&Number(receipt.used)>=0&&Number(receipt.used)<=ticket.bytes){
      ioBudget.settle(ticket,Number(receipt.used));this.helperGrants.delete(receipt.id!);
    }
  }
  private receiveWorkerMessage(child:ChildProcess,message:unknown){
    if(this.child!==child)return;
    const now=Date.now();
    this.heardAt=now;
    const event=message as Record<string,unknown>|null;
    const type=event?.type;
    if(type==="index-checkpoint-done"){
      if(this.checkpointInFlight){
        this.progressAt=now;
        if(this.workerExit?.haltQuietSince!==undefined)this.workerExit.haltQuietSince=now;
      }
      this.checkpointInFlight=false;
      this.armExitWatch();
      return;
    }
    if(type==="io-closing"){
      this.beatWrite=event?.write===true||event?.inFlight===true;
      this.noteExitProgress(event?.seq,event?.blocks,event?.walBytes,now);
      this.armExitWatch();
      return;
    }
    this.noteExitProgress(undefined,event?.fsWriteBlocks,event?.ioBytes,now);
    if(type==="bg-grant-request"){
      const request=`${String(event?.purpose)}:${String(event?.ceiling)}:${event?.replan===true}`;
      if(request!==this.lastGrantRequest){this.lastGrantRequest=request;this.progressAt=now;}
    }else if(type==="wal-drain"){
      const draining=event?.on===true;
      if(draining!==this.lastWalDrain){this.lastWalDrain=draining;this.progressAt=now;}
    }else if(type==="bg-grant-settle"){
      if(typeof event?.used==="number"&&event.used>0)this.progressAt=now;
    }else if(type!=="io"&&type!=="charge")this.progressAt=now;
    try{
      if(type==="bg-grant-settle"){this.settleHelperGrant(message);return;}
      if(event?.ioProtocol===1){
        this.acceptChildIo(child,event);
        if(type==="io")return;
      }
      const request=type==="bg-grant-request"||type==="charge"||type==="wal-drain"||type==="index-setaside-request";
      if(this.stopping&&!request)return;
      if(!HOLD_EXEMPT_MESSAGES.has(String(type))&&(this.heldMessages.length||writersHeldForIndexBuild())){
        this.heldMessages.push({child,message});
        if(this.heldMessages.length===1)this.deferForHold(this.drainHeldMessages);
        return;
      }
      this.dispatchWorkerMessage(child,message);
    }finally{this.armExitWatch();}
  }
  private noteExitProgress(seq:unknown,blocks:unknown,bytes:unknown,now:number){
    for(const [key,value] of [["seq",seq],["blocks",blocks],["bytes",bytes]] as const){
      if(typeof value==="number"&&Number.isSafeInteger(value)&&value>=0&&this.progressCounts[key]!==value){
        this.progressCounts[key]=value;
        this.progressAt=now;
      }
    }
  }
  private readonly drainHeldMessages=()=>{
    if(writersHeldForIndexBuild()){this.deferForHold(this.drainHeldMessages);return;}
    const queued=this.heldMessages.splice(0);
    for(const {child,message} of queued)if(!this.stopping&&this.child===child)this.dispatchWorkerMessage(child,message);
  };
  private dispatchWorkerMessage(child:ChildProcess,message:unknown){
    ioBudget.withSource("memory-worker",()=>{
      if(this.child!==child)return;
      const handlerStart=performance.now();
      // A message handler that cannot finish (the database stayed locked past its wait) is logged and retried by the next tick; it must never
      // reach the process as an uncaught exception, which ended a whole server.
      try{this.onWorkerMessage(child,message);}
      catch(error){this.swallowed("capture","helper","MEMORY_WORKER_MESSAGE_FAILED",error);this.schedule(BUSY_RETRY_MS);}
      finally{traceSlowStep("memory.worker-message",performance.now()-handlerStart);}
    });
  }
  private helperGrants=new Map<string,AdmissionTicket>();
  /** idle W1a: the index batch (sent before the stop, not yet answered) whose one named write ask a stopping helper has been granted. */
  /** B5 hook (E-owned; memv2-D): unregisters the running helper's WAL reader entry. */
  private walReader:(()=>void)|null=null;
  /** gone() order (E-owned; memv2-D, MAIN-RULING 21:16:33Z): the child whose entry walReader removes; an older child's late exit leaves a
   * newer helper's entry registered. */
  private walReaderOf:ChildProcess|null=null;
  private releaseWalReaderOf(child:ChildProcess){if(this.walReaderOf===child)this.walReader?.();}
  private onWorkerMessage(child:ChildProcess,message:unknown){
    {
      if(!message||typeof message!=="object")return;
      const event=message as {type?:string;result?:unknown;requestId?:string;reset?:boolean;records?:Array<{id:string;version:number;deleted:boolean}>;embeddingStatus?:string;scrubOwed?:boolean;fsWriteBlocks?:unknown;ioBytes?:unknown};
      if(this.failedStart===child&&(event.type==="ready"||event.type==="initialised"))return;
      const versioned=(message as {ioProtocol?:unknown}).ioProtocol===1;
      // the helper's own write counts ride on its index acknowledgements and its maintenance reports (worker.ts reportIo)
      if(!versioned&&("fsWriteBlocks" in event||"ioBytes" in event))this.noteWorkerIo(child,event.fsWriteBlocks,event.ioBytes);
      if(event.type==="bg-grant-settle"){this.settleHelperGrant(message);return;}
      if(event.type==="io")return;
      // r3.2.2 D1: a checkpoint charge, granted or refused in this handler turn; the helper runs the checkpoint only on a grant. The ack
      // names the charge's (helperRunId, fileId, attempt) (r3.2.6 A2'): the helper accepts an ack only for its outstanding charge.
      if(event.type==="charge"){
        const charge=event as {fileId?:unknown;attempt?:unknown;bytes?:unknown;helperRunId?:unknown;opening?:unknown;purpose?:unknown;checkpoint?:unknown};
        if(this.life?.child===child)this.life.charged=true;
        let granted=false;
        try{granted=this.answerCharge(child,charge);}catch(error){logSwallowed("index",error);}
        try{
          child.send({type:"charge-ack",fileId:charge.fileId,attempt:charge.attempt,granted,helperRunId:charge.helperRunId});
          // A charged synchronous checkpoint cannot report its own liveness.
          if(granted&&charge.checkpoint===true)this.checkpointInFlight=true;
        }catch{/* the helper is gone; a grant stays debited */}
        return;
      }
      // H.1 6: the helper is about to open the index (a no-op marker; the streak reads it at exit)
      if(event.type==="index-opening"){if(this.life?.child===child)this.life.opening=true;return;}
      if(event.type==="ready"){
        if(this.idleExit===child)return;
        this.captureReadyChild=child;
        this.wake();
        const manifest=this.modelManifest();
        const init=(modelDirectory:string,extra:{fallbackModelDirectory?:string;strictModelRoot?:boolean}={})=>{if(child.connected===false||this.child!==child||this.stopping||this.idleExit===child)return;
          // r3.2.8 3.1.4: R is read from the durable row before the helper's first open; a row that cannot be read is a failed start.
          let reset:IndexResetRequest|null,expectEntries=false;
          try{
            reset=indexResetRequested();
            if(!reset){
              // The previous helper may have created the file and exited before reporting the rebuild.
              const db=database();
              if(existsSync(join(DATA_DIR,"memory-index.db"))){
                if(!this.resetPending&&rebuildPending(db))this.resetPending=this.resetTryOwed=true;
                // Only an outstanding replay explains an empty index beside indexed receipts.
                expectEntries=!this.resetPending&&hasIndexedReceipts(db);
              }else if(writersHeldForIndexBuild()&&hasIndexedReceipts(db)){
                this.deferForHold(()=>init(modelDirectory,extra));return;
              }else markRebuildPending(db);
            }
          }catch(error){
            logSwallowed("index",error);this.failInit("MEMORY_WORKER_START_FAILED");return;
          }
          this.startReset=reset?{child,resetId:reset.resetId}:null;
          const send=()=>{child.send({type:"init",...reset?{reset}:{expectEntries},segmentGateOwed:this.batchHold?.reason==="segment-gate",authorityPath:join(DATA_DIR,"messages.db"),indexPath:join(DATA_DIR,"memory-index.db"),modelDirectory,manifest,...this.options.wasmIdleExitMs!==undefined?{wasmIdleExitMs:this.options.wasmIdleExitMs}:{},...extra});};
          // q1024-recallreader: a plain start left the reader open, and the row may have become 'requested' since the fork. An init that
          // carries R is sent only once this process holds no handle on the set (the helper's trigger A renames it): shut the reader, and
          // if a scan is still running, wait for the drain. Not drained: a failed start (the respawn drains first, spawnWithReset).
          if(reset){
            blockMemoryIndexReader("init-reset");
            if(memoryIndexScansActive()>0){
              void drainMemoryIndexReaders(RESET_DRAIN_MAX_MS,"init-reset").then(verdict=>{
                if(child.connected===false||this.child!==child||this.stopping||this.idleExit===child)return;
                if(verdict!=="drained"){logSwallowed("index","MEMORY_INDEX_READER_STUCK");this.failInit("MEMORY_WORKER_START_FAILED");return;}
                send();
              },error=>{logSwallowed("index",error);if(this.child===child&&!this.stopping)this.failInit("MEMORY_WORKER_START_FAILED");});
              return;
            }
          }
          send();};
        // The app's own copy wins once verified; otherwise the user's downloaded copy path (never modified here). The helper verifies every file
        // before it loads it and falls back to the downloaded copy (embeddings.ts loadFrom), so init does not wait for this process's own hash
        // (q1024-memspeed: on the first start after a launch that wait was 1.3-2 s of the owner's first answer).
        const bundled=this.options.modelDirectory?null:bundledModelDirectory();
        if(!bundled){init(this.options.modelDirectory??join(DATA_DIR,"memory-model"));return;}
        init(bundled,{fallbackModelDirectory:join(DATA_DIR,"memory-model"),strictModelRoot:true});
        return;
      }
      // MEMW: the helper's durable stop (index-stop), its gate clearing, and its drain of every reader snapshot (1.11)
      if(event.type==="index-stop"){const stop=(event as Partial<IndexStopMessage>).stop;if(stop&&typeof stop.fileId==="string"&&typeof stop.seq==="number")this.stopSeen=stop;this.settleOverrun(child);return;}
      if(event.type==="gate-clear"){if(this.batchHold?.reason==="segment-gate"||this.batchHold?.reason==="age-blocked")this.batchHold=null;this.scheduleTick();return;}
      if(event.type==="index-setaside-request"){this.answerSetAside(child,(event as {requestId?:unknown}).requestId);return;}
      if(event.type==="wal-drain"){setIndexWriterDrain((event as {on?:unknown}).on===true);try{child.send({type:"wal-drain-ack",requestId:(event as {requestId?:unknown}).requestId});}catch{/* the helper is gone; its exit clears the drain */}return;}
      if(event.type==="model-ready"){if(this.child===child)this.modelReady=true;return;}
      // The helper's own deletion-scrub debt: messages arrive in order, so the newest says whether any is left.
      if(event.type==="scrub-done"){this.scrubOwed=false;if(this.asideOwed)this.scheduleTick();return;}
      if(event.type==="initialised"){
        if(this.life?.child===child)this.life.initialised=true;
        // B5 hook (E-owned; added by memv2-D per MAIN-RULING 18:59Z): the helper is a WAL reader memory owns. At the half gate it is told
        // to end its read snapshot ("wal-release", answered "wal-release-ack"); one that has not within 5 s is ended (its exit respawns it).
        this.walReader?.();
        {let released:(()=>void)|null=null;const ack=(m:unknown)=>{if((m as {type?:unknown}|null)?.type==="wal-release-ack"){const done=released;released=null;done?.();}};
        child.on("message",ack);
        const off=registerWalReader({name:"memory helper",memory:true,release:done=>{released=done;try{child.send({type:"wal-release"});}catch{released=null;done();}},restart:()=>this.killOwn(child)});
        this.walReaderOf=child;this.walReader=()=>{off();child.off("message",ack);this.walReader=null;this.walReaderOf=null;};}
        this.openExitStreak=0;
        // MEMW: every initialised carries the helper's stop and the reset it finished (R10 fields)
        const init=event as {resetDone?:unknown;walOverStop?:IndexStopReport|null;gateClear?:unknown};
        const carried=this.startReset?.child===child?this.startReset.resetId:null;
        // r3.2.8 3.3.1: only an initialised from the start that carried R, with resetDone = R and no stop, completes R.
        const finished=carried!==null&&init.resetDone===carried&&!init.walOverStop;
        if(finished){this.resetDoneSeen=carried;this.asideOwed=true;}
        if(init.walOverStop&&typeof init.walOverStop.fileId==="string"&&typeof init.walOverStop.seq==="number")this.stopSeen=init.walOverStop;
        if(this.batchHold?.reason==="merge-floor"||((this.batchHold?.reason==="segment-gate"||this.batchHold?.reason==="age-blocked")&&init.gateClear===true))this.batchHold=null;
        this.scrubOwed=event.scrubOwed===true;
        // The index was rebuilt: every record is owed to it again. If the database is locked just now the owing is kept and applied by the next tick
        // (before any indexing starts), not lost and not thrown into the message handler.
        if(event.reset&&carried===null)this.resetPending=this.resetTryOwed=true;
        // r3.2.8 3.1.6: a start that carried R and did not finish it is a failed start (backoff; the respawn carries R; readers stay blocked).
        if(carried!==null&&!finished){this.failInit("MEMORY_INDEX_RESET_FAILED");return;}
        this.settleOverrun(child);
        // r3.2.8c M1: the marker unlink failed and this helper was sent reset-exit: it never becomes ready.
        if(this.idleExit===child)return;
        // A turn on its way to the engine comes first: the next tick applies the owing (resetPending) instead.
        if(!this.turnHeld())this.applyIndexReset();
        // The helper removed the copies it could when it opened the index; any it could not are looked for again from the next tick.
        this.ready=true;this.initFailures=0;this.warmStart=null;this.clearInitWatch();this.clearError("helper");this.unblockUnlessResetRequested();setWalCheckpointRequester(()=>this.requestCheckpoint());setScrubRewriteFinisher(()=>this.requestFinishRewrite());
        for(const [requestId,pending] of this.queries)if(!pending.sent){pending.sent=true;try{pending.requestedAt=queryClockMs();sendSearch(m=>child.send(m),requestId,pending.input);}catch{this.queries.delete(requestId);pending.cleanup();pending.reject(new Error("MEMORY_QUERY_REFUSED"));logSwallowed("recall","MEMORY_QUERY_REFUSED");}}
        if(this.warmOwed){this.warmOwed=false;this.requestWarm(child);}
        if(this.ownerSaves.size)this.later(()=>this.sendOwnerSaves());
        this.scheduleTick();return;
      }
      if(event.type==="idle-exit-request"){
        // Granted only when nothing is owed to or by this helper; from then on the controller treats it as gone (searches wait, nothing is sent).
        // idle-relaunch: while idle with a capture still owed it stays, so the queue drains before the helper idles again (a start made later would be one more boot inside the idle allowance).
        if(this.child===child&&this.ready&&!this.queries.size&&!this.indexing&&!this.work&&!this.checkpoints.size&&!(ioBudget.admissionIdle()&&(this.idleCaptureOwed()||this.idleIndexOwed()))){
          this.askIdleExit(child);
        }
        return;
      }
      if(event.type==="checkpoint-result"&&event.requestId){const done=this.checkpoints.get(event.requestId);if(done){this.checkpoints.delete(event.requestId);done((event as {ok?:boolean}).ok===true);}return;}
      if(event.type==="scope-set-needed"&&event.requestId){
        const pending=this.queries.get(event.requestId);
        if(!pending?.sent)return;
        try{
          const view=pending.input.view;
          const scopeSet=!pending.resent&&view?scopeSetWire(view):undefined;
          if(!scopeSet||[scopeSet.scopes,scopeSet.lineage,scopeSet.personScopes].some(ids=>ids.length>SCOPE_SET_MAX))throw new Error("MEMORY_QUERY_REFUSED");
          pending.resent=true;pending.requestedAt=queryClockMs();
          sendSearch(m=>child.send(m),event.requestId,{...pending.input,scopeSet});
        }catch{
          this.queries.delete(event.requestId);
          pending.cleanup();
          pending.reject(new Error("MEMORY_QUERY_REFUSED"));
        }
        return;
      }
      if(event.type==="query-result"&&event.requestId){const pending=this.queries.get(event.requestId);if(pending){this.queries.delete(event.requestId);pending.cleanup();const result=event.result as MemorySearchResult;
        // A queued search may have waited for a new worker or a scope resend before dispatch.
        if(result)result.sentAtMs=queryReplyMs(result.sentAtMs,pending.requestedAt);
        pending.resolve(result);}return;}
      if(event.type==="index-result"){
        if(typeof event.scrubOwed==="boolean")this.scrubOwed=event.scrubOwed;
        if(event.requestId!==this.indexRequestId)return;
        for(const key of this.indexSent.keys())this.indexFailures.delete(key);
        // The helper has answered; its deadline cannot expire while our checked receipts wait for admission.
        this.indexDeadline=0;
        // A batch the helper answered failed lists only its committed records; the rest keep their pending receipts (1.8 R2, R3).
        const failed=(event as {failed?:unknown}).failed;
        if(failed==="segment-gate"||failed==="age-blocked"||failed==="merge-floor")this.batchHold={reason:failed,until:Date.now()+(failed==="merge-floor"?INDEX_MERGE_FLOOR_REASK_MS:MEMORY_IDLE_SWEEP_MS)};
        // The receipt writes (a synchronous transaction, one fsync) run on the next turn of the event loop, not
        // inside the IPC handler: `indexing` stays set until they are done, so no tick starts other work meanwhile.
        // They are written in slices of at most WORKER_SLICE_MS of row work, each its own transaction (every row's update is
        // fenced on its own), with a turn of the event loop between slices, so a large batch never holds the loop.
        // Receipt updates commute; key order keeps the pending index pages together and avoids repeated dirtying.
        const records=[...(event.records??[])].sort((a,b)=>a.id<b.id?-1:a.id>b.id?1:a.version-b.version),embeddingStatus=event.embeddingStatus,requestId=event.requestId,sent=this.indexSent,texts=this.indexTexts,rolled=this.indexRolled;
        // memv2 lane A (A10): before each transaction the writer waits until the recall applier and every view build in flight are
        // within RECALL_PRODUCER_ROOM journal rows; the applier's own commit settles that wait (no timer). A transaction journals one
        // 'receipts' range row per 256 receipts (at most 8 for a full slice).
        let next=0;const receiptRows=RECEIPT_PAGE_ROWS;
        // q1024-memsearch-fable (MAIN-RULING memint-3 (2)(3)): the receipts of the batch that carries the owner's own save are the owner's
        // write, as the save itself was: written under no background source, never parked until the capture backlog leaves room.
        // The same holds for a batch the owner's save is queued behind: its receipts are what the save waits on (the save is sent when
        // they are written), so from the moment a save is queued they are written the same way, and asked again at once (receiptsKick).
        // q1025-forgetkill (MAIN-RULING :16617 (2)): so are the receipts of a batch of an owner deletion's removals (every record sent
        // deleted, none rolled): on an idle start the background room stayed empty, the words had left the index and the receipts stayed delete-pending
        const ownerDeletion=sent.size>0&&rolled.size===0&&[...sent.values()].every(state=>state==="deleted");
        const ownerBatch=():boolean=>(this.ownerSaveBatch!==null&&this.ownerSaveBatch===requestId)||this.ownerSaves.size>0||ownerDeletion;
        const writeReceipts=():void=>ownerBatch()?ioBudget.withoutSource(receiptsStep):receiptsStep();
        this.receiptsKick=()=>{if(this.indexRequestId===requestId)this.later(writeReceipts);};
        const receiptsStep=():void=>{
          if(this.indexRequestId!==requestId)return;
          const started=performance.now(),from=next;
          let rowsDoneAt=started,rowCpuMs=0;
          const reportCpu=workerSliceTestHooks.rowWorkCpuMs;
          try{
            withStatementReuse(()=>{
              try{
                transaction(()=>{
                  const cpuStart=reportCpu?process.threadCpuUsage():null;
                  try{
                    while(next<records.length){
                      const chunkStarted=performance.now(),chunk=records.slice(next,Math.min(next+256,from+receiptRows));
                      const deleted:Array<[string,number,number]>=[],live:Array<[string,number,unknown]>=[];
                      for(const row of chunk){
                        const key=`${row.id}\u0000${row.version}`;
                        if(row.deleted)deleted.push([row.id,row.version,rolled.has(key)?0:1]);
                        else{const was=sent.get(key);if(was!==undefined)live.push([row.id,row.version,was]);}
                      }
                      next+=chunk.length;
                      // H207c: a live record whose text changed since it was sent (a Forget's scrub) keeps its pending receipt: it is sent again
                      if(live.length&&texts.size){
                        const now=new Map(database().prepare("SELECT r.id,r.version,r.text FROM json_each(?) j JOIN memory_records r ON r.id=json_extract(j.value,'$[0]') AND r.version=json_extract(j.value,'$[1]')").all(JSON.stringify(live)).map(row=>[`${String(row.id)}\u0000${Number(row.version)}`,textDigest(row.text)]));
                        for(let i=live.length-1;i>=0;i--){const key=`${live[i]![0]}\u0000${live[i]![1]}`,was=texts.get(key);if(was!==undefined&&now.get(key)!==was)live.splice(i,1);}
                      }
                      // Bound JSON pages keep the same point fences without a prepare/run for every row.
                      // One recall change row stands for the chunk's receipt range when it holds at most 256 receipts: FIX3-DESIGN, recall-view-schema.ts coverReceiptChanges.
                      coverReceiptChanges(database(),[...deleted,...live].map(m=>[String(m[0]),Number(m[1])] as const),()=>{
                      if(deleted.length)database().prepare(`UPDATE memory_projection_receipts SET lexical_status='deleted',embedding_status='deleted' FROM json_each(?) j WHERE record_id=json_extract(j.value,'$[0]') AND record_version=json_extract(j.value,'$[1]') AND EXISTS(SELECT 1 FROM memory_records r WHERE r.id=record_id AND r.version=record_version AND (((r.state='deleted' OR (r.state='superseded' AND r.text='' AND lexical_status='delete-pending')) AND json_extract(j.value,'$[2]')=1) OR (r.state!='deleted' AND lexical_status!='delete-pending' AND ${rolledCheckpointSql("r")})))`).run(JSON.stringify(deleted));
                      if(live.length)database().prepare(`UPDATE memory_projection_receipts SET lexical_status='indexed',embedding_status=? FROM json_each(?) j WHERE record_id=json_extract(j.value,'$[0]') AND record_version=json_extract(j.value,'$[1]') AND lexical_status!='delete-pending' AND EXISTS(SELECT 1 FROM memory_records r WHERE r.id=record_id AND r.version=record_version AND r.state=json_extract(j.value,'$[2]') AND r.kind NOT IN ${PIP_ALL_KINDS_SQL} AND NOT ${rolledCheckpointSql("r")})`).run(embeddingStatus==="indexed"?"indexed":"unavailable",JSON.stringify(live));
                      });
                      const now=performance.now();
                      if(next-from>=receiptRows||now-started+(now-chunkStarted)>=WORKER_SLICE_MS)break;
                    }
                  }finally{
                    rowsDoneAt=performance.now();
                    if(cpuStart){const used=process.threadCpuUsage(cpuStart);rowCpuMs=(used.user+used.system)/1000;}
                  }
                });
              }
              // BEGIN can be busy before row work starts; that attempt still gets its zero sample.
              finally{reportCpu?.(rowCpuMs);}
            });
            // After the commit (its fsync included): one numbers-only line when the turn trace is on.
            traceIndexSlice(performance.now()-started,rowsDoneAt-started,next-from);
            this.clearError("index");
            // q1026-memperf M300 (DESIGN-M300-FIRSTOPEN-WAL-1026 C1): while the start's receipts are owed, the frames just committed are copied
            startupReceiptsCommitted(database(),next-from);
          }catch(error){
            next=from; // the slice rolled back
            // q1026-batchfix: a refused write is tried again at the time its refusal names (never sooner than the busy step; later()'s timer,
            // nothing runs it sooner): isDatabaseBusy counts a refusal too, and it was asked again about 4 times a second for the minute
            if(isBgDeferred(error)){const delay=Math.max(BUSY_RETRY_MS,error.retryInMs);logSwallowed("index",error,delay);this.later(writeReceipts,delay);return;}
            if(isDatabaseBusy(error)){logSwallowed("index",error,BUSY_RETRY_MS);this.later(writeReceipts,BUSY_RETRY_MS);return;}
            this.swallowed("index","index","MEMORY_INDEX_FAILED",error);
            next=records.length;
            // the helper's answer is lost: whatever it removed has no receipt, so it walks for left-behind versions once (memv2 E6)
            this.askRolledPass();
          }
          if(next<records.length){this.later(writeReceipts);return;}
          // Revocation erased these records' text in the main database after the chat's own log scrub: its log cleanup is owed again,
          // with its own bounded retries, apart from this batch.
          if(records.some(row=>row.deleted&&!rolled.has(`${row.id}\u0000${row.version}`)))void scrubWalAfterDelete().catch(()=>{});
          if(this.ownerSaveBatch===requestId){
            const named=new Set(records.map(row=>`${row.id}\u0000${row.version}`));
            for(const [key,ref] of this.ownerSaveTaken)if(!named.has(key)&&(ref.tries??0)<OWNER_SAVE_TRIES&&!this.ownerSaves.has(key))this.ownerSaves.set(key,{...ref,tries:(ref.tries??0)+1});
          }
          this.ownerSaveTaken=[];
          this.indexing=false;this.indexRequestId=null;this.ownerSaveBatch=null;this.receiptsKick=null;this.indexSent=new Map();this.indexTexts=new Map();this.indexRolled=new Set();this.scheduleTick();if(this.ownerSaves.size)this.later(()=>this.sendOwnerSaves());
        };
        this.later(writeReceipts);
        return;
      }
      // The helper's word-table age fill (worker.ts fillAgeIndex, 1.0.3 lane 2): a note for the status line, and the cutover. Neither is a work result.
      if(event.type==="index-note"){const note=(event as {note?:unknown}).note;this.indexNote=typeof note==="string"?note.slice(0,120):"";return;}
      if(event.type==="index-aged"){this.indexNote="";console.log("[memory] search index is in age order");return;}
      if(event.type==="index-error"){this.indexBatchFailed();this.setError("index","MEMORY_INDEX_FAILED");logSwallowed("index","MEMORY_INDEX_FAILED",MEMORY_IDLE_SWEEP_MS);this.askRolledPass();this.indexing=false;this.indexRequestId=null;this.requeueOwnerSaves();this.schedule(MEMORY_IDLE_SWEEP_MS);return;}
      // Work is only sent once the helper is ready, so an error before then is its initialisation failing.
      // A refused search names its request: that search fails and is logged as recall. It is not a capture result.
      // A refusal for a search that already ended (timed out, cancelled) is logged and dropped; it is never a result of the capture work.
      if(event.type==="error"&&typeof event.requestId==="string"){
        const pending=this.queries.get(event.requestId);
        logSwallowed("recall",String((event as {reason?:unknown}).reason??"INVALID_MEMORY_SEARCH"));
        if(pending){this.queries.delete(event.requestId);pending.cleanup();pending.reject(new Error("MEMORY_QUERY_REFUSED"));}
        return;
      }
      if(event.type==="error"&&!this.ready){if(this.idleDrainEnd!==child)this.failInit("MEMORY_WORKER_START_FAILED");/* a helper being ended is leaving: an error it reports on the way is not a failed start to kill it for, before its last receipt */return;}
      if(!this.work)return;
      const work=this.work;
      // Only a reply addressed to this lease may fail it through validation or clear its heartbeat.
      const reply=event.result as Partial<Pick<MemoryWork,"id"|"leaseGeneration">>|null|undefined;
      if(event.type==="result"&&(reply?.id!==work.id||reply.leaseGeneration!==work.leaseGeneration))return;
      // Publication runs after the handler returns, with the lease held until its durable debt commits.
      const deliver=()=>{
        if(this.work!==work)return;  // the work timed out or the worker exited in between
        try {
          const result=resultSchema.parse(event.result);
          this.clearHeartbeat();
          // The publication is the capture family whatever lane the helper's answer arrived in (a helper forked inside a learning pass
          // keeps that lane for its life): in a foreign lane captureForeground() is false, and after one grant refusal every retry on an
          // idle minute met the idle gate (io-budget.ts beforeWrite) with the lease held, so the next capture was never claimed.
          try { heldStep("memory.publish",()=>ioBudget.withSource("memory-capture",()=>publishMemoryWork(work,this.owner,result))); }
          catch(error) {
            // The authority moved while the worker held the job (a bot, room or
            // task changed the policy revision; a deletion; a newer source
            // revision). The result is discarded, not the job: it is requeued
            // now and runs again under the current authority on the next tick.
            // Not a worker failure, so no attempt is spent and no error is
            // reported for it.
            if(!isStaleMemoryPublication(error))throw error;
            this.settleStale(error);this.work=null;this.scheduleTick();return;
          }
          this.clearError("capture","tick");
          this.staleRequeues.delete(this.staleKey(work));
          // Capture is already durable and owes its checkpoint (the debt marker, which recoverCheckpoints also drives). Try it now
          // under the capture source; a refused byte permit or busy file retries at the next admission, never as a failed capture.
          if(result.status==="complete"){
            const refresh=(id:string,retry=false)=>{
              try{
                // The capture queue owns the next idle slice: a deferred derived refresh must not take it while a capture is queued or leased.
                if(retry&&(this.work||hasClaimableMemoryJob())){this.later(()=>refresh(id,true),ioBudget.nextAdmissionMs());return;}
                // Evidence still being checked: retried under capture admission for a bounded wait, not only on an active minute.
                if(this.refreshCheckpoint(id,false,"memory-capture")?.reason==="evidence-checking")this.oweCaptureCheckpoint(id);
              }catch(error){
                if(isBgDeferred(error)){this.later(()=>refresh(id,true),this.bgRetryDelay(error));return;}
                if(isDatabaseBusy(error)){this.later(()=>refresh(id,true),BUSY_RETRY_MS);return;}
                this.swallowed("capture","checkpoint","MEMORY_CHECKPOINT_FAILED",error);
              }
            };
            // the checkpoint is the capture family too: in the answer's lane its write (and every later() retry armed from it) met the idle gate
            refresh(work.id);
          }
        } catch(error) {
          // The write lock is held elsewhere: publish a moment later. The lease is kept alive; no attempt is spent.
          // An acknowledged byte-permit wait is not a hung helper: the lease deadline covers the wait.
          if(isBgDeferred(error)){const delay=this.bgRetryMs(error);logSwallowed("capture",error,delay);this.deadline=Date.now()+delay+60000;this.scheduleHeartbeat(child);this.later(deliver,delay);return;}
          if(isDatabaseBusy(error)){logSwallowed("capture",error,BUSY_RETRY_MS);this.scheduleHeartbeat(child);this.later(deliver,BUSY_RETRY_MS);return;}
          logSwallowed("capture",error);this.failWork("MEMORY_RESULT_REJECTED");
        }
        this.work=null;
        // The one coalesced wake also drives the debt publication committed.
        this.scheduleTick();
      };
      // Publication runs after the handler returns, with the lease held until its durable debt commits.
      this.later(deliver);
    }
  }
  private failWork(reason: string) {
    if(!this.work)return;
    this.clearHeartbeat();
    // Quitting is not a failure of the work.
    // An early capture lease must be returned without masking the helper's start failure.
    if(reason!=="MEMORY_WORKER_STOPPED"&&(reason!=="MEMORY_WORKER_EXITED"||this.ready))this.setError("capture",reason);
    try {
      const failing=this.work;
      ioBudget.withSource("memory-worker",()=>withBusyBudget(BACKGROUND_BUSY_MS,"fail-work",()=>publishMemoryWork(failing,this.owner,{id:failing.id,leaseGeneration:failing.leaseGeneration,status:"deferred",nextCursor:failing.cursor,chunks:[],reason})));
      // The deferral ends this lease cycle as a publication does: the next
      // claim starts its stale count afresh (RED2L).
      this.staleRequeues.delete(this.staleKey(this.work));
    }
    catch(error) {
      // Superseded work is deliberately not acknowledged as a deferral, but
      // the job must not sit leased with nobody working it: release the
      // holder's own lease so the next claim picks it up at once.
      if(isStaleMemoryPublication(error))this.settleStale(error,reason);
      // C4: a refused deferral is retried by ONE timer at the budget's named time (a later refusal replaces it), never left for
      // lease_until; the retry is fenced by the lease generation, so a lease that moved on in between is left alone.
      // Its own delay, not bgRetryMs (D5, as the start steps): an idle refusal names the roll, and pacing every claim to it would hold
      // the idle capture drain and the owner's next message to the roll (re-armed each minute while idle). An arrival (wake) moves
      // this one timer to now, as it does the start steps'.
      else if(isBgDeferred(error)&&!this.stopping){
        const failing=this.work,delay=this.bgRetryDelay(error);logSwallowed("capture",error,delay);
        const retry=()=>{
          if(this.deferredFailure!==retry)return;
          // a second refusal re-arms this one timer at its own named time (never later()'s bgRetryMs catch); anything else ends it
          try{withBusyBudget(BACKGROUND_BUSY_MS,"fail-work",()=>publishMemoryWork(failing,this.owner,{id:failing.id,leaseGeneration:failing.leaseGeneration,status:"deferred",nextCursor:failing.cursor,chunks:[],reason}));}
          catch(again){
            if(isBgDeferred(again)&&!this.stopping){const next=this.bgRetryDelay(again);logSwallowed("capture",again,next);this.armDeferredFailure(retry,next);return;}
            this.deferredFailure=null;if(isStaleMemoryPublication(again))return;throw again;
          }
          this.deferredFailure=null;this.staleRequeues.delete(this.staleKey(failing));this.wake();
        };
        this.deferredFailure=retry;this.armDeferredFailure(retry,delay);
      }
      // A held write lock: the lease runs out by itself and the job is claimed again with its attempts untouched.
      else logSwallowed("capture",error);
    }
    this.work=null;
  }
  private deferredFailure:(()=>void)|null=null;
  private deferredFailureTimer:ReturnType<typeof setTimeout>|null=null;
  private deferredFailureNow=false;
  /** The one timer of a refused failWork deferral (replaced, never added to); it runs the retry through later() (turn and writer holds). */
  private armDeferredFailure(retry:()=>void,delayMs:number){
    if(this.deferredFailureTimer)clearTimeout(this.deferredFailureTimer);this.deferredFailureNow=delayMs<=0;
    this.deferredFailureTimer=setTimeout(()=>{this.deferredFailureTimer=null;this.deferredFailureNow=false;if(this.deferredFailure===retry)this.later(retry);},Math.max(1,delayMs));
    this.deferredFailureTimer.unref?.();
  }
  private staleKey(work: MemoryWork) { return `${work.id}:${work.revision}`; }
  /** A publication refused as stale: requeue the holder's own live lease with
   * no attempt spent, up to STALE_MEMORY_REQUEUE_LIMIT times per job; past
   * that the job is deferred with one attempt spent (the reason of the
   * failure being settled, or MEMORY_STALE_REQUEUE_LIMIT for a refused
   * result), so the attempt cap ends a job the authority never stands still
   * for, and the row and the log say why (RED2K). */
  private settleStale(error: unknown, failReason?: string) {
    if(!this.work)return;
    const stale=error instanceof Error?error.message:String(error);
    const key=this.staleKey(this.work);
    const count=(this.staleRequeues.get(key)??0)+1;
    if(count<=STALE_MEMORY_REQUEUE_LIMIT){
      let requeued=false;
      try { requeued=requeueStaleMemoryWork(this.work,this.owner); } catch { /* the database is unavailable; the lease expires on its own */ }
      if(requeued){
        // Re-insert as the newest entry: Map.set on an existing key keeps its
        // insertion position, and the bound below evicts the oldest, which
        // used to be this live job's own counter once 256 cancelled entries
        // were left behind (RED2L).
        this.staleRequeues.delete(key);
        this.staleRequeues.set(key,count);
        if(this.staleRequeues.size>256)this.staleRequeues.delete(this.staleRequeues.keys().next().value!);
      } else this.staleRequeues.delete(key);
      console.warn(`[memory] worker result for job ${this.work.id} was ${stale} (the authority moved while the job was leased); ${requeued?`requeued for the next claim (stale requeue ${count} of ${STALE_MEMORY_REQUEUE_LIMIT})`:"lease no longer held, nothing to requeue"}`);
      return;
    }
    this.staleRequeues.delete(key);
    const reason=failReason??"MEMORY_STALE_REQUEUE_LIMIT";
    this.setError("capture",reason);
    let deferred=false;
    try { deferred=deferStaleMemoryWork(this.work,this.owner,reason); } catch { /* the database is unavailable; the lease expires on its own */ }
    console.warn(`[memory] worker result for job ${this.work.id} was ${stale} after ${STALE_MEMORY_REQUEUE_LIMIT} stale requeues (the authority kept moving while the job was leased); ${deferred?`deferred with an attempt spent (${reason})`:"lease no longer held, nothing to defer"}`);
  }
  /** Ends the helper process (all a handover needs of stop(): not its wait for the idle tasks, which may run long) and resolves once it has really
   * exited. stopping is set first so no exit respawns it. False when a kill was not seen to land within the wait. */
  async haltHelper():Promise<boolean>{
    this.halted=true;this.stopping=true;this.started=false;
    return this.endChild();
  }
  private async endChild(handled?:ChildProcess|null):Promise<boolean>{
    // every helper not seen to exit, the current one and any a stop() let go: a handover must not find an empty slot while one is alive.
    // `handled`: the helper stop() already closed through closeChild (its own grace and exit watch), not waited on a second time.
    const all=new Set(this.unjoined);if(this.child)all.add(this.child);if(handled)all.delete(handled);
    return (await Promise.all([...all].map(child=>this.endOne(child)))).every(Boolean);
  }
  private async endOne(child:ChildProcess):Promise<boolean>{
    if(child.exitCode!=null||child.signalCode!=null)return true;
    if(this.child===child&&this.childIo?.child===child&&this.childIo.receipts.negotiated){
      await this.closeChild(child,MEMORY_WORKER_STOP_GRACE_MS,true);
      return !this.unjoined.has(child);
    }
    let gone=true;
    // Past the grace the helper is ended: what it owes is durable, its index survives a kill (SQLite WAL), and every caller goes on
    // to work that must not depend on one busy helper (the rest of this stop, a change of memory mode, a Cloud home's drain).
    await new Promise<void>(resolve=>{
      let killed:ReturnType<typeof setTimeout>|undefined;
      // A kill not seen to land by the wait: the helper is let go, so the next start gets a new one and its late exit changes nothing.
      const letGo=()=>{gone=false;if(this.child===child){if(this.childIo?.child===child){this.childIo.receipts.exit();this.childIo=null;}this.clearHeartbeat();this.failWork("MEMORY_WORKER_STOPPED");this.child=null;this.ready=false;this.indexing=false;this.modelReady=false;this.idleExit=null;this.warmStart=null;this.clearInitWatch();}resolve();};
      const grace=setTimeout(()=>{child.kill("SIGKILL");killed=setTimeout(letGo,MEMORY_WORKER_KILL_WAIT_MS);},MEMORY_WORKER_STOP_GRACE_MS);
      child.once("exit",()=>{clearTimeout(grace);if(killed)clearTimeout(killed);resolve();});
      if(child.connected!==false)child.disconnect();
    });
    return gone;
  }
  async stop() {
    this.stopping=true;this.started=false;if(this.timer)clearTimeout(this.timer);this.timer=null;this.scheduledAt=Infinity;
    this.deferredFailure=null;if(this.deferredFailureTimer)clearTimeout(this.deferredFailureTimer);this.deferredFailureTimer=null;this.deferredFailureNow=false;
    this.requested=false;this.consolidationWake=false;this.captureOwedCheckpoints.clear();
    if(this.captureOwedTimer)clearTimeout(this.captureOwedTimer);this.captureOwedTimer=null;
    if(this.maintenanceTimer)clearInterval(this.maintenanceTimer);this.maintenanceTimer=null;

    if(this.sweepTimer)clearTimeout(this.sweepTimer);this.sweepTimer=null;this.offCounted?.();this.offCounted=null;this.offAsked?.();this.offAsked=null;
    if(this.notebookTimer)clearInterval(this.notebookTimer);this.notebookTimer=null;
    if(this.bootWarmTimer)clearTimeout(this.bootWarmTimer);this.bootWarmTimer=null;
    if(this.bootRecoveryTimer)clearTimeout(this.bootRecoveryTimer);this.bootRecoveryTimer=null;
    this.clearInitWatch();
    this.clearHeartbeat();
    this.unsubscribe?.();this.unsubscribe=null;this.offOwnerSave?.();this.offOwnerSave=null;this.ownerSaves.clear();
    for(const pending of this.queries.values()){pending.cleanup();pending.reject(new Error("MEMORY_WORKER_NOT_READY"));}this.queries.clear();
    this.consolidationAbort.abort();
    const child=this.child;
    const closing=child?this.closeChild(child,MEMORY_WORKER_STOP_GRACE_MS):undefined;
    await Promise.allSettled([...this.consolidationTasks,...this.admissionWaiters,this.idleTask,this.maintenanceTask,this.continuityTask,closing]);
    await this.endChild(child);
    for(const ticket of this.helperGrants.values())ioBudget.settle(ticket,ticket.bytes);this.helperGrants.clear();
    ioBudget.sampleByteSource("memory-worker");this.unregisterBytes?.();this.unregisterBytes=null;
    if(this.statusScanTimer)clearTimeout(this.statusScanTimer);this.statusScanTimer=null;
    if(this.lineageWarmTimer)clearTimeout(this.lineageWarmTimer);this.lineageWarmTimer=null;this.lineageWarmDue=Infinity;
    try{ioBudget.withSource("memory-idle",()=>flushMemoryCounters(Date.now(),true));}catch{/* counters are advisory */}
    setWalCheckpointRequester(null);setScrubRewriteFinisher(null);this.settleCheckpoints(false);
    unblockMemoryIndexReader();closeMemoryIndexReader();
  }
  /** Asks the helper to end the number scrub's rewrite of the index (MemoryIndex.finishRewrite); true when it acknowledges that it did. */
  requestFinishRewrite():Promise<boolean>{return this.requestCheckpoint(true);}
  /** Asks the helper (which owns the index writer) to truncate the write-ahead log; true when it acknowledges that it did. */
  requestCheckpoint(finishRewrite=false):Promise<boolean>{
    const child=this.child;
    if(!child||!this.ready||this.stopping)return Promise.resolve(false);
    const requestId=randomUUID();
    return new Promise<boolean>(resolve=>{
      // the whole-index merge of a finished rewrite takes longer than a checkpoint
      const timer=setTimeout(()=>{if(this.checkpoints.delete(requestId))resolve(false);},finishRewrite?FINISH_REWRITE_ACK_MS:CHECKPOINT_ACK_MS);
      timer.unref?.();
      this.checkpoints.set(requestId,ok=>{clearTimeout(timer);resolve(ok);});
      try{child.send({type:"checkpoint",requestId,...finishRewrite?{finishRewrite:true}:{}});}catch{this.checkpoints.delete(requestId);clearTimeout(timer);resolve(false);}
    });
  }
  private settleCheckpoints(ok:boolean){for(const done of this.checkpoints.values())done(ok);this.checkpoints.clear();}
  /** A search asked now would start a helper (search.ts reads the words first: the start blocks the index reader, q1024-recallhydra). */
  coldStart():boolean{return this.child===null&&!this.stopping;}
  search(input:MemorySearchInput,signal:AbortSignal):Promise<MemorySearchResult>{
    if(this.stopping)return Promise.reject(new Error("MEMORY_WORKER_NOT_READY"));
    if(signal.aborted)return Promise.reject(new Error("MEMORY_QUERY_CANCELLED"));
    const requestId=randomUUID();
    return new Promise((resolve,reject)=>{
      const abort=()=>{const pending=this.queries.get(requestId);this.queries.delete(requestId);if(this.idleAsk)this.updateIdleAsk(this.idleAsk);pending?.cleanup();if(pending?.sent)this.child?.send({type:"cancel",requestId});reject(new Error("MEMORY_QUERY_DEADLINE"));};
      signal.addEventListener("abort",abort,{once:true});
      const pending={input,sent:false,requestedAt:Infinity,resolve,reject,cleanup:()=>signal.removeEventListener("abort",abort)};
      this.queries.set(requestId,pending);
      if(this.idleAsk)this.updateIdleAsk(this.idleAsk);
      try{
        if(!this.child)this.spawnWithReset();
        else this.ownerNudge();
        if(this.ready&&this.idleExit!==this.child){pending.sent=true;pending.requestedAt=queryClockMs();sendSearch(m=>this.child!.send(m),requestId,input);}
      }catch{this.queries.delete(requestId);pending.cleanup();this.setError("helper","MEMORY_WORKER_START_FAILED");logSwallowed("recall","MEMORY_WORKER_START_FAILED");reject(new Error("MEMORY_WORKER_START_FAILED"));}
    });
  }
}
