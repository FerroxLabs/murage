import { closedAlarmStore } from "./phones/alarm-consent.ts";
import { ensureExternalRecallEpoch, ensureRecallViewSchema, finishRecallPurge, recallErasureUnfinished, forgetFromLeftoverViews, recallPendingDropped, recallPurgeOwed } from './memory/recall-view-schema.ts';
import { prepareReclaimSchema } from "./memory/root-set-reclaim.ts";
import { markForgetVacuumDone } from "./memory/root-set-compaction.ts";
import { initializeForgetTables } from "./memory/forgotten-phrases.ts";
import { initializeOwnWriteHolds } from "./own-write-holds.ts";
// Invariants of the serving thread's database work (1.0.2 rc13, STALLS-FINAL-DESIGN section 5):
// 1. No lock wait on the serving thread longer than BACKGROUND_BUSY_MS unless a person is waiting for that write (an owner request, a turn,
//    a channel delivery), and then at most DEFAULT_BUSY_MS. Every background BEGIN IMMEDIATE goes through beginBackground() or a budgeted
//    transaction(); every background autocommit write goes through withBusyBudget().
// 2. While a writer hold is in force (holdWritersForIndexBuild), no background writer starts on the serving thread; it waits on
//    awaitWriterGate() (async) and runs after. Child-worker results are queued, not dispatched, during the hold.
// 3. From server.listen on, every block over the stall threshold is logged with a named holder; the listen tick does nothing but listen and
//    gate; every post-listen job is a named step under the `startup` source.
// 4. A wait with no budget is a bug, not a tolerance: it is logged as `[sqlite] busy ... budget=none at=<caller>` (io-budget.ts).
// 5. Long writers declare themselves and bracket themselves in the log (VACUUM, CREATE INDEX): a start line, holdWritersForIndexBuild(true), an end line.
// 6. Per-pass work stays bounded: an idle visit writes at most one receipt and one mark; a slice holds the lock for at most its budget plus
//    one chunk; nothing here scales with history.
import { isBgDeferred } from "./bg-admission.ts";
import { initializeChatsPreviewStorage, prepareThreadSummaryBackfill, seedReadOnlyChatsGen, withChatsPreviewTransaction } from "./thread-summary.ts";
import { initializeTeamIdentityTables } from "./team-identities.ts";
import { chmodSync, closeSync, existsSync, openSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { type DatabaseSync, openSqlite } from "./sqlite-open.ts";
import { randomUUID } from "node:crypto";
import { DATA_DIR } from "./config.ts";
import { DatabaseShutdownError, sealForShutdown, sealedForShutdown } from "./shutdown-seal.ts";
import { MEMORY_PRE_V2_SNAPSHOT, MEMORY_PRE_V3_SNAPSHOT, MEMORY_PRE_V4_SNAPSHOT, MEMORY_SCHEMA_VERSION, lineageRepairPending, migrateMemorySchema, repairDerivedAtOpen, repairOutputRootBackfill } from "./memory/schema.ts";
import { olderBuildRevokesOwed, settleOlderBuildRevokes } from "./memory/revoke-commit.ts";
import { repairOwed, repairPage } from "./memory/s2rest-repair.ts";
import type { BlockingHeartbeat } from "./memory/blocking-heartbeat.ts";
import { writeLegacyForgetKeys } from "./memory/legacy-forget-keys.ts";
import { applyStoredLineKeysAtStart } from "./memory/restore.ts";
import { MEMORY_OPEN_HOLD, memoryOpenFailureCode, memoryOpenHoldMessage, LOW_DISK_ASIDE, noteMemoryHeldForDisk, noteRescueCopyKept, noteRescueCopyOwed, rescueCopyOnce, rescueCopyOwed, type RescueResult, setsMemoryAside, standInForUnreadableMeta } from "./memory/open-set-aside.ts";
import { setBootStep } from "./boot-progress.ts";
import { buildEagerIndexesBeforeListen, buildPreListenIndexes, deferIndexForReadOnlyStart, optionalIndexReady, preListenIndexDeferred, preListenIndexMissing } from "./memory/optional-index.ts";
import { createProgressBoard, preListenHealthPort, setActivePreListenHealth, startPreListenHealth, type PreListenHealth, type ProgressBoard } from "./memory/upgrade-health.ts";
import { UpgradeProgressTracker, nextUpgradeSeq, restampedUpgrade, upgradeCounts } from "./memory/upgrade-progress.ts";
import { unknownUpgradeState } from "../shared/upgrade-contract.mjs";
import { noteDataVersion } from "../shared/data-version-marker.mjs";
import { bootLaunchId } from "./memory/boot-nonce.ts";
import { bumpWriteEpoch, ensureWriteRevision, installWriteRevisionTriggers } from "./app-write-revision.ts";
import { connectionHoldCode, integrityPending, setConnectionHold, setIntegrityFlags } from "./memory/integrity-flags.ts";
import { memoryHeldCode } from "./memory/memory-gate.ts";
import { integrityHoldOf, integrityRunning, maxRowid, readIntegrityPass, settleSetAsideAtOpen, writeIntegrityPass } from "./memory/integrity-state.ts";
import { setSetAsidePlaceDir, syncSetAsideAtOpen } from "./memory/set-aside.ts";
import { backgroundStatus, backgroundJobsPending, upgradeOutside, startBackgroundUpgradeWork, runBackgroundUpgradeWorkToEnd, walPressureGauge, type BackgroundHandle, type BackgroundHooks } from "./memory/upgrade-background.ts";
import { memoryUpgradeReporter, upgradeNoteIsOwn } from "./memory/upgrade-status.ts";
import { initializeInbox } from "./inbox.ts";
import { verifyDerivedRows } from "./branch-index.ts"; import { ledgerDamaged } from "./memory/ledger-read.ts";
import { pendingBranchChanges } from "./memory/branch-change-flag.ts";
import { bumpMessagesVersion } from "./inbox-version.ts";
import { startupRevokeCatchupRunning } from "./memory/memory-revocation.ts";
import { inStatementReusePass, instrumentDatabase, observeConnection, rawConnection, sharedRowsStamp, ioBudget, noteBusyTimeout, startWriteTrace, writeStatementCount } from "./io-budget.ts";
import { commitNotice, detachMemoryWake, installMemoryWake, suspendMemoryWake, wakeInstalled } from "./memory/wake.ts";
import { BACKGROUND_BUSY_MS, DEFAULT_BUSY_MS, DatabaseBusyError, DiskFloorRefusal, awaitWriterGate, isLockBusy, isLowDisk, backgroundSourceNow, isDatabaseBusy, noteBusy, setBusy, writersHeldForIndexBuild } from "./db-busy.ts";
import { noteIdentityEpoch } from "./memory/provenance-stamp.ts";
import { initializeThreadSnooze } from "./thread-snooze.ts";
import { initializeHighLevelThreadMarks } from "./highlevel/thread-marks.ts";
import { initializeArtifacts } from "./artifacts.ts";
import { initializeMailboxCustody, initializeMessageTables, TURN_INDEX, TurnIndexNotReadyError } from "./message-tables.ts";
import { enterReadOnly, isReadOnly, onReadOnly, schemaStep, skippedAtStart } from "./read-only-start.ts";
import { pauseStartWriteSwitch } from "./read-only-state.ts";
import { removeDevTurnSpan } from "./installation-app-schema-downgrade.ts";
import { ensureBotReviewIndex, startTranscriptBackfill, transcriptBackfillWorking, yieldTranscriptBackfillTo } from "./transcript-backfill.ts";
import { afterCommit, txScopeBegin, txScopeEnd } from "./tx-scope.ts";
import { initializeOwnerSends } from "./send-store.ts";
import { initializeSendAttempts } from "./send-attempt-state.ts";
import { initializeVenuePosts } from "./venue-post-held.ts";
import { initializeReplySchema } from "./tts/reply-schema.ts";
import { initializeBotCalls } from "./bot-calls-schema.ts";
import { initializeAppTriggers } from "./app-trigger-store.ts";
import { initializeEventResultRoutes } from "./event-results.ts";
import { initializeRoomShares } from "./room-shares-schema.ts";
import { initializeDelegationPacks } from "./delegation-pack/schema.ts";
import { dropSearchState, nameSearchRemoval, runSearchRemoval } from "./search-removal.ts";
import { startupMark } from "./startup-trace.ts";
import { initializeProjectTables } from "./project-tables.ts";
import { upgradeRoomRequestOwed } from "./room-request-owed.ts";
import { initializeMobilePush } from "./mobile-push-store.ts";
import { initializeSharedRequestProvenance } from "./shared-provenance-schema.ts";
import { importLegacyDelegations, initializePendingDelegations, runOwnerHandoffMigration } from "./pending-delegations-schema.ts";
import { initializeProjectCardDelivery } from "./project-card-delivery-schema.ts";
import { closeCountsRead, createCountsBlock, readCountsBlock, startExactCounts, UPGRADE_COUNTS_FILE } from "./memory/upgrade-counts.ts";
import { clearOverall, overallWriter, readOverallFloor, STARTING_SHARE } from "./memory/upgrade-overall.ts";
import { backfillTurnSourceCopies, initializeTurnSourceHolds, turnSourceCopiesBackfilled } from "./turn-source-holds.ts";
import { observeLine } from "./observe.ts";
import { startWalMaintenance, stopWalMaintenance, assertWalWriteAdmission, checkedTruncate, diskFloorRefusing, STEP_BYTES } from "./wal-maintenance.ts";
import { pathIsWithin, registerTestHandle } from "./test-handle-registry.ts";

/** A random id per opened connection: every stamp, hold and verdict cache that rests on what a connection saw carries it, so nothing judged on one
 * connection is ever reused on its replacement (two fresh connections can show identical change counters). */
const connectionIds = new WeakMap<object, string>();
export function connectionId(db: object): string {
  let id = connectionIds.get(db);
  if (!id) { id = randomUUID().slice(0, 8); connectionIds.set(db, id); }
  return id;
}
const closeHooks = new Set<() => void>();
/** Runs when the connection closes (or is replaced): holders of per-connection memory clear it. */
export function onDatabaseClose(hook: () => void): void { closeHooks.add(hook); }
/** Set when the lineage repair did not finish: replay of outputs from threads not yet repaired is withheld until a later repair succeeds. */
const unrepaired = new WeakMap<object, { failures: number; nextAt: number; timer?: ReturnType<typeof setTimeout> }>();
export function ancestryUnrepaired(db: object): boolean { return unrepaired.has(db) || integrityPending(db) || memoryHeldCode(db) !== null; }
export { integrityPending };
/** Whether the integrity pass (integrity-pass.ts) has not finished on this connection: replay of earlier outputs is withheld until it has. */
export function memoryHoldCode(): string | null { return handle ? memoryHeldCode(handle) : null; }
/** The memory version of the file, or null when it has no memory tables yet. */
function memoryVersionOf(db: DatabaseSync): number | null {
  try { const row = db.prepare("SELECT schema_version FROM memory_meta WHERE id=1").get(); return row ? Number(row.schema_version) : null; } catch { return null; }
}
/** At open: what the file says is still to do, as the flags the rest of the server reads. The lineage repair is withheld from the first
 * moment it is pending (it used to run before the server listened); the integrity pass likewise, and a hold left by a finished pass stays. */
/** The flags a pass row stands for, floors included. A pass an earlier build began has no floors: they are taken now and written down once. */
function flagsOfPass(db: DatabaseSync, row: ReturnType<typeof readIntegrityPass>) {
  const running = integrityRunning(row);
  let lessonsFloor: number | null = null, feedbackFloor: number | null = null, eventsFloor: number | null = null;
  if (running && row) {
    lessonsFloor = row.lessonsFloor; feedbackFloor = row.feedbackFloor; eventsFloor = row.eventsFloor;
    if (lessonsFloor === null || feedbackFloor === null || eventsFloor === null) {
      lessonsFloor ??= maxRowid(db, "memory_lessons"); feedbackFloor ??= maxRowid(db, "memory_feedback"); eventsFloor ??= maxRowid(db, "memory_learning_events");
      try { writeIntegrityPass(db, { lessonsFloor, feedbackFloor, eventsFloor }); } catch { /* the floors still hold for this connection */ }
    }
  }
  return { pending: running, hold: integrityHoldOf(row), startedAt: running ? row!.startedAt : null, lessonsFloor, feedbackFloor, eventsFloor };
}
function loadBackgroundFlags(db: DatabaseSync): void {
  const row = readIntegrityPass(db);
  setIntegrityFlags(db, flagsOfPass(db, row));
  if (lineageRepairPending(db) && !unrepaired.has(db)) unrepaired.set(db, { failures: 0, nextAt: 0 });
}
export const REPAIR_RETRY_BASE_MS = 5_000;
export const REPAIR_RETRY_MAX_MS = 300_000;
let repairRetryBase = REPAIR_RETRY_BASE_MS;
/** Test hook: shorten the retry delay. */
export function setRepairRetryBaseMs(ms: number): void { repairRetryBase = ms; }
/** The repair hook, replaceable by a test that injects a failure. */
/** The start-up note's writer, replaceable by a test that records the order of the notes against the work. */
let reporterFactory: typeof memoryUpgradeReporter = memoryUpgradeReporter;
export function setUpgradeReporterForTest(fn: typeof memoryUpgradeReporter | null): void { reporterFactory = fn ?? memoryUpgradeReporter; }
type RepairOptions = { onProgress?: (progress: { done: number; total: number }) => void; deadline?: number };
let repairRunner: (db: DatabaseSync, options?: RepairOptions) => unknown = repairOutputRootBackfill;
export function setRepairRunnerForTest(fn: ((db: DatabaseSync, options?: RepairOptions) => unknown) | null): void { repairRunner = fn ?? repairOutputRootBackfill; }
/** The repair's share of start-up, and of each later slice (1.0.2 lineage-cold r3): what a budget does not reach is carried on after
 * listen, a slice at a time, while the threads not yet repaired stay withheld. */
export const REPAIR_STARTUP_BUDGET_MS = 1_500;
const REPAIR_SLICE_MS = 100, REPAIR_SLICE_GAP_MS = 250;
function runRepair(db: DatabaseSync, onProgress?: (progress: { done: number; total: number }) => void, budgetMs = REPAIR_STARTUP_BUDGET_MS): void {
  // a slice never starts inside another transaction: it waits for the next gap
  if (db.isTransaction) { scheduleRepairSlice(db); return; }
  try {
    const result = repairRunner(db, { ...(onProgress ? { onProgress } : {}), deadline: Date.now() + budgetMs });
    if (result && typeof result === "object" && (result as { unfinished?: boolean }).unfinished) {
      // threads past the budget stay withheld (ancestryUnrepaired) and the rest is repaired in slices
      const state = unrepaired.get(db) ?? { failures: 0, nextAt: 0 };
      unrepaired.set(db, state);
      scheduleRepairSlice(db);
      return;
    }
    const state = unrepaired.get(db);
    if (state?.timer) clearTimeout(state.timer);
    unrepaired.delete(db);
  } catch (error) {
    const state = unrepaired.get(db) ?? { failures: 0, nextAt: 0 };
    state.failures++;
    const delay = Math.min(REPAIR_RETRY_MAX_MS, repairRetryBase * 2 ** Math.min(state.failures - 1, 10));
    state.nextAt = Date.now() + delay;
    if (state.timer) clearTimeout(state.timer);
    unrepaired.set(db, state);
    console.warn(`[memory] lineage backfill repair: ${error instanceof Error ? error.message : String(error)}; replay of earlier outputs is withheld until it succeeds (retry in ${Math.round(delay / 1000)}s)`);
    state.timer = setTimeout(() => { if (handle === db) runRepair(db, undefined, REPAIR_SLICE_MS); }, delay);
    state.timer.unref?.();
  }
}
function scheduleRepairSlice(db: DatabaseSync): void {
  const state = unrepaired.get(db) ?? { failures: 0, nextAt: 0 };
  unrepaired.set(db, state);
  if (state.timer) clearTimeout(state.timer);
  state.nextAt = Date.now() + REPAIR_SLICE_GAP_MS;
  state.timer = setTimeout(() => { if (handle === db) runRepair(db, undefined, REPAIR_SLICE_MS); }, REPAIR_SLICE_GAP_MS);
  state.timer.unref?.();
}
/** Retry the repair now (also what the background timer runs). */
export function retryAncestryRepair(): void { if (handle) runRepair(handle, undefined, REPAIR_SLICE_MS); }

let background: BackgroundHandle | null = null;
/** The handle whose jobs are still running (null once its `done` settles, it is stopped, or the connection closes). */
let runningBackground: BackgroundHandle | null = null;
// Only the server opens its port; the one-time removal of an earlier search index (search-removal.ts) waits until startup writes may run.
let searchStartHold: Promise<void> | null = null;
export function holdSearchIndexUntil(ready: Promise<void> | null): void { searchStartHold = ready; }
function trackBackground(started: BackgroundHandle, closeRecovery?: () => void): BackgroundHandle {
  if (closeRecovery) void started.done.then(closeRecovery, closeRecovery);
  runningBackground = started.jobs.length ? started : null;
  if (runningBackground) void started.done.then(() => { if (runningBackground === started) runningBackground = null; }, () => { if (runningBackground === started) runningBackground = null; });
  return started;
}
/** Whether the upgrade work that reads the history (integrity pass, lineage, write-time backfill, message and search indexes) is running in
 * this process now. Idle memory work yields to it (memory/worker-controller.ts upgradeYield; rc13 real-data run: idle scans beside the upgrade
 * were 25 of the 44 stalls over 250 ms). */
export function backgroundUpgradeRunning(): boolean { return runningBackground !== null; }
/** The one reading every caller that yields to the upgrade uses: the background upgrade runs, or the transcript backfill is reading (not merely
 * waiting: stall r2 L1). The idle lanes, the claim index and the memory status all key on it, so a status reading never goes live while the
 * lanes still hold back (rc13 M2: the status keyed on the upgrade alone and read its tables live beside a running backfill). */
export function historyUpgradeRunning(deps: { upgrade?: () => boolean; backfill?: () => boolean } = {}): boolean {
  return (deps.upgrade ?? backgroundUpgradeRunning)() || (deps.backfill ?? transcriptBackfillWorking)();
}
/** The block the exact-count thread of this launch publishes into (upgrade-counts.ts). */
let launchCounts: SharedArrayBuffer | null = null;
/** The hooks that connect the background work (upgrade-background.ts) to this connection's flags. */
function backgroundHooks(db: DatabaseSync, extra: BackgroundHooks = {}): BackgroundHooks {
  return {
    stillOpen: () => handle === db,
    // the upgrade's writes are named to the I/O budget, and the work waits while the budget holds it back
    defer: () => ioBudget.backgroundRoom()<=0,
    walPressure: walPressureGauge(() => fileBytes(`${handlePath ?? ""}-wal`)),
    withSource: run => ioBudget.withSource("memory-upgrade", run),
    onIntegrity: row => { setIntegrityFlags(db, flagsOfPass(db, row)); },
    onLineage: (ok, error) => {
      if (ok) { const state = unrepaired.get(db); if (state?.timer) clearTimeout(state.timer); unrepaired.delete(db); return; }
      const state = unrepaired.get(db) ?? { failures: 0, nextAt: 0 };
      state.failures++; unrepaired.set(db, state);
      console.warn(`[memory] lineage backfill repair: ${error instanceof Error ? error.message : String(error)}; replay of earlier outputs is withheld until it succeeds`);
    },
    onError: (job, error) => { if (!isDatabaseBusy(error)) console.warn(`[memory] upgrade work (${job}): ${error instanceof Error ? error.message : String(error)}; it carries on from where it was`); },
    ...extra,
  };
}
/** Starts the upgrade work that reads the history (called by the server once it listens; see upgrade-background.ts). Slices of a few tens of
 * milliseconds, the writer gate honoured before each, slower while an owner turn is live. Resumable; a second call replaces the first. */
let lastBackgroundOptions: BackgroundHooks | null = null;
/** SR07: the owner's Set aside press runs on the server's own queue, with the hooks the server started it with (a second call replaces the first). */
export function restartBackgroundUpgrade(): BackgroundHandle | null {
  return lastBackgroundOptions ? startBackgroundUpgrade(lastBackgroundOptions) : null;
}
export function startBackgroundUpgrade(options: BackgroundHooks = {}): BackgroundHandle {
  lastBackgroundOptions = options;
  const db = database();
  // MAIN Q9: only this boot's initial transcript pass may use idle recovery admission; all other jobs remain BG.
  const recovery = ioBudget.claimBootRecovery(() => !diskFloorRefusing());
  const withSource = options.withSource;
  options = { ...options, withSource: (run, job) => job === "message-index" && recovery
    ? recovery.run(run) : withSource ? withSource(run, job) : ioBudget.withSource("memory-upgrade", run) };
  // An ordinary start (nothing left over from an upgrade): no counts thread, no progress tracker, no overall writer, no calibration read. What
  // remains is the empty queue, which a later call to this function (a restore, a data-dir switch) replaces.
  if (!backgroundJobsPending(db).length) {
    clearOverall(DATA_DIR);
    background = trackBackground(startBackgroundUpgradeWork(db, backgroundHooks(db, { admit: awaitWriterGate, ...options }), () => fileBytes(handlePath ?? "")), recovery?.close);
    return background;
  }
  // There is deliberately no checkpoint here: a synchronous wal_checkpoint(TRUNCATE) after listen blocked the first responses on a large log left by a forced
  // termination (the busy timeout limits lock waiting, not checkpoint I/O). The log is cut back off the serving thread by the checkpointer of the
  // wal3 lane (PASSIVE, with journal_size_limit=0) when it merges, and meanwhile by the idle storage sweep (maintainLineageStorage), which never waits on a lock.
  background?.stop();
  // Rates a previous upgrade measured (units per second per phase, thousandths) live beside the other cursors, not in a file of their own.
  const priorRates: Record<string, number> = {};
  try { for (const row of db.prepare("SELECT name, cursor FROM transcript_index_state WHERE name LIKE 'upgrade_rate:%'").all()) priorRates[String(row.name).slice(13)] = Number(row.cursor) / 1000; } catch { /* none measured yet */ }
  const keepRates = (rates: Record<string, number>) => {
    try { for (const [phase, rate] of Object.entries(rates)) if (rate > 0) db.prepare("INSERT OR REPLACE INTO transcript_index_state(name, done, cursor, skipped) VALUES (?, 1, ?, 0)").run(`upgrade_rate:${phase}`, Math.round(rate * 1000)); } catch { /* calibration is best effort */ }
  };
  // The launch-wide measure: the blocking stage owned the first STARTING_SHARE of it; the work here covers the rest, from where an earlier run of this same upgrade had got to.
  const floor = readOverallFloor(DATA_DIR, MEMORY_SCHEMA_VERSION);
  const writer = overallWriter(DATA_DIR, MEMORY_SCHEMA_VERSION, Date.now, floor);
  const launch = { from: STARTING_SHARE, to: 1, floor, persist: writer };
  // The exact counts: the thread of the blocking stage if this launch had one, else one started now (cached figures appear at once for a file nothing has written to since).
  if (!launchCounts && handlePath) { launchCounts = createCountsBlock(); startExactCounts(handlePath, join(DATA_DIR, UPGRADE_COUNTS_FILE), launchCounts); }
  const countsBlock = launchCounts;
  background = trackBackground(startBackgroundUpgradeWork(db, backgroundHooks(db, { admit: awaitWriterGate, priorRates, onRates: keepRates, launch, countsSource: () => readCountsBlock(countsBlock ?? undefined), outside: () => upgradeOutside(db, ancestryUnrepaired(db)), onComplete: () => clearOverall(DATA_DIR), ...options }), () => fileBytes(handlePath ?? "")), recovery?.close);
  if (!background.jobs.length) clearOverall(DATA_DIR);
  return background;
}
/** Runs every pending background job to its end in this call (a test, or a caller that cannot go on until the work is done). */
export function finishBackgroundUpgradeWorkNow(options: BackgroundHooks = {}): void {
  const db = database();
  runBackgroundUpgradeWorkToEnd(db, backgroundHooks(db, options));
}
/** The upgrade work still to do on this connection, by name. */
export function pendingBackgroundUpgradeWork(): string[] { return handle ? backgroundJobsPending(handle) : []; }
/** What /api/health says under `memoryIntegrity`. */
export function memoryIntegrityStatus() {
  // With no connection nothing is known: the old fields stay as they were shaped, and `upgrade` (the contract's reading, which screens read) says "unknown" field by field.
  if (!handle) return { pending: false, phase: "", done: 0, total: 0, hold: null, holdMessage: null, repaired: 0, replayHeld: false, integrityPending: false, progress: null, overall: null, complete: false,
    upgrade: unknownUpgradeState({ launch: bootLaunchId(), seq: nextUpgradeSeq(), source: "health" }) };
  const replayHeld = ancestryUnrepaired(handle);
  const status = backgroundStatus(handle, replayHeld);
  // `complete` is the one word that the whole upgrade is over: every proof passed, every job finished, no lineage left to repair, nothing held
  // memory set aside at open (memory/open-set-aside.ts): the health answer carries its one plain line, as it does a pass's hold
  const openHold = status.hold === null && connectionHoldCode(handle) === MEMORY_OPEN_HOLD;
  return { ...status, ...(openHold ? { hold: MEMORY_OPEN_HOLD, holdMessage: memoryOpenHoldMessage(), complete: false } : {}), replayHeld, integrityPending: integrityPending(handle), complete: status.complete && !replayHeld && !openHold, upgrade: restampedUpgrade(status.upgrade, { source: "health" }) };
}

let handle: DatabaseSync | null = null;
let handlePath: string | null = null;
/** The handle is the in-memory store of a first-ever read-only start: its file is never made, so the file check cannot keep it. */
let handleInMemory = false;
let releaseIoBudget: (() => void) | null = null;
let savepointId = 0;
// Memory can open the store during import, before the server entry point runs.
export let alarmStoreBeforeOpen: string | undefined;
let startupMarked = false; // cold-start marks fire for the first open only
let generation = 0;

/** Changes whenever a connection opens or closes, so a reader holding something built from one connection can tell it is still the
 * current one without touching the filesystem or the database. */
export function databaseGeneration(): number { return generation; }

/** Moves when a write that changed rows names the room request or team identity tables, or undefined with no connection open. The
 * shared-bot rows are built from those tables, so a reader keeps them until this moves. The counter lives where every statement on the
 * handle is already counted (io-budget.ts), so no writer announces itself and none can be missed; unrelated writes (messages, push
 * pruning that matched nothing) leave it alone. It never opens the connection or touches the filesystem. */
export function databaseSharedRowsStamp(): number | undefined { return handle ? sharedRowsStamp(handle) : undefined; }

let writesAtOpen: { db: DatabaseSync; count: number } | undefined;
/** The writing statements run on the first handle since its open finished; undefined once that handle is gone. */
export function writesSinceOpen(): number | undefined { return writesAtOpen && handle === writesAtOpen.db ? writeStatementCount(handle) - writesAtOpen.count : undefined; }
/** Code of the hold a failed wake install sets: a missing trigger could hide a wake, so memory is set aside (fail closed) until the next open. */
export const MEMORY_WAKE_HOLD = "MEMORY_WAKE_INSTALL";
function installWakeBus(db: DatabaseSync): void {
  const raw = rawConnection(db) ?? { exec: db.exec.bind(db), prepare: db.prepare.bind(db) };
  const wake = installMemoryWake(db, raw, { readOnly: isReadOnly() });
  if (wake.events) { observeConnection(db, wake.events); return; }
  if (!wake.error) return; // a read-only start: nothing installed, recall is served as before
  // M18d F4: the connection keeps one hold code; the open hold (set just before, database()) is the stricter one and is kept
  if (connectionHoldCode(db) !== MEMORY_OPEN_HOLD) setConnectionHold(db, MEMORY_WAKE_HOLD);
  // the owner is told once per open: the hold shows as "memory set aside" (memory-gate.ts), and this line names the cause
  console.error(`[memory-wake] install failed, memory is set aside until the next start: ${wake.error.message}`);
}
/** Set once the server's own connection was closed for shutdown: nothing may open messages.db again in this process. */
export { DatabaseShutdownError };
/** True once shutdown closed the connection; background timers check it and do nothing. */
export function databaseSealedForShutdown(): boolean { return sealedForShutdown(); }
export function database(): DatabaseSync {
  if (sealedForShutdown()) throw new DatabaseShutdownError();
  const file = join(DATA_DIR, "messages.db");
  // (inside a synchronous pass the file cannot be swapped, so the existence check is not repeated for each of its thousands of statements)
  if (handle && handlePath === file && (inStatementReusePass() || handleInMemory || existsSync(file))) return handle;
  closeDatabase();
  const firstOpen = !startupMarked; startupMarked = true;
  if (firstOpen) startupMark("database.begin");
  alarmStoreBeforeOpen = firstOpen ? closedAlarmStore(file) : undefined;
  const freshInstallation = !existsSync(file), openedReadOnly = isReadOnly();
  const readOnlyEmpty = freshInstallation && isReadOnly();
  if (!isReadOnly()) {
    closeSync(openSync(file, "a", 0o600));
    try { chmodSync(file, 0o600); } catch { /* matches existing platform behavior */ }
  }
  // query_only refuses statements, but only a read-only handle also prevents the last close from checkpointing a retained WAL.
  const db = openSqlite(readOnlyEmpty ? ":memory:" : file, { readOnly: isReadOnly() && !freshInstallation });
  const release = instrumentDatabase(db);
  // Whether the owner can have anything in this file, read before the first write: it was not there, or an earlier start never finished its tables.
  let neverFinished = freshInstallation;
  let memoryAside: string | null = null; // set when memory could not be opened (below): the connection then holds memory aside
  try {
    if (isReadOnly() && !freshInstallation) db.exec("PRAGMA query_only=ON");
    // secure_delete=ON for the whole connection (1.0.26 MAIN-RULING n4:25283, H117: measured ON vs FAST, no rise beyond run-to-run
    // spread), so every delete or shrink of a row holding words overwrites the freed bytes instead of leaving them for anyone reading
    // the raw file; the per-transaction ON wrappers on this connection are gone.
    // A new file frees pages back to the disk in small steps (incremental
    // vacuum, root-set-compaction.ts); it can only be chosen before the first table.
    // The wait comes before the first statement that reads the file: another connection still leaving it (a worker that opened it by
    // path, a checkpointer) may hold it for a moment, and without the wait even this first pragma fails at once with "database is locked".
    // the start-up note names the open: a large write-ahead log is replayed by the first statements below (boot-progress.ts)
    if (firstOpen) setBootStep("database.wal");
    // q1025-cut3: the start's one wait for another writer is boot-writer-wait.ts, before the first write; the old server has exited by then
    // (electron/main.mjs awaits its exit), so every statement here waits the plain DEFAULT_BUSY_MS
    db.exec(`PRAGMA busy_timeout=${DEFAULT_BUSY_MS}`);
    neverFinished ||= tablesNeverFinished(db, file);
    if (freshInstallation) db.exec("PRAGMA auto_vacuum=INCREMENTAL");
    if (!isReadOnly()) db.exec("PRAGMA journal_mode=WAL");
    db.exec("PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON; PRAGMA secure_delete=ON;");
    // The write-ahead log keeps the size of the largest transaction it ever
    // held unless told otherwise (a 3.6 GB log after the 1.0.0 upgrade). 16 MiB
    // (1.0.22 MAIN-RULING SQLITE-1022 item 1b): the first commit after a checkpoint
    // has copied the whole log restarts it and cuts the file back to 16 MiB,
    // inside an ordinary write, so no second connection ever has to take the
    // writer lock to shrink it (wal-maintenance.ts); below that the file is
    // reused in place instead of being cut and grown again on every pass. The
    // deletion scrub's nudge commits at 0, so a forget still cuts the log to
    // its own frames (nudge below).
    db.exec(`PRAGMA journal_size_limit=${JOURNAL_SIZE_LIMIT_BYTES}; PRAGMA wal_autocheckpoint=0;`);
    noteBusyTimeout(db, DEFAULT_BUSY_MS);
    // Backstop for the Inbox disk burn: a sort that outgrows the page cache must
    // spill into memory, not into a temp file opened and closed per statement.
    // cache_size is negative = KiB (32 MiB).
    db.exec("PRAGMA temp_store=MEMORY; PRAGMA cache_size=-32768;");
    // Boot tolerance, write authority from the first statement of the open: a start that is already read-only opens an existing file closed to
    // writes, so an initializer nobody held back is refused by the engine (the start ends, nothing changed) instead of changing bytes quietly.
    // The held-back ones go through schemaStep (read-only-start.ts); an absent primary store is initialized in RAM.
    const upgrade = reporterFactory(DATA_DIR, basename);
    /** The note an earlier start left of an update cut short stays through a read-only start, which finishes nothing; its own note goes as ever. */
    const noteDone = () => { if (!isReadOnly() || upgradeNoteIsOwn(DATA_DIR)) upgrade.done(); };
    // What can hold the app closed is only the memory upgrade itself (structure, migration, commit). Everything that reads the history is
    // background work that starts when the server listens (upgrade-background.ts): the proofs about memory rows, the lineage repair, the
    // root-set conversion, the open-card index, the pending browser-check table and the search index tail. Each keeps its place in the
    // file, and the feature that depends on it stays held until it is done. While the migration runs, the start-up note is kept moving by
    // a heartbeat thread and, in the real server, a responder thread answers /api/health with 503 and the progress on the server's port.
    const from = memoryVersionOf(db), owesMigration = from !== null && from !== MEMORY_SCHEMA_VERSION;
    // A migration copies and rewrites the file: a read-only start (read-only-start.ts) never begins one, whatever the disk would hold. Memory is
    // set aside for that start instead (below) and the chats open; the next start with room migrates.
    const migrating = owesMigration && !isReadOnly();
    let responder: PreListenHealth | null = null;
    if (migrating) {
      // The counter the exact counts are keyed to exists before the thread starts (it reads it in the same transaction as the figures).
      try { ensureWriteRevision(db); } catch { /* without it the figures are simply not cached */ }
      // The exact counts (messages, conversations, ...) are counted by a thread on its own read-only connection, started now; the server thread counts nothing.
      const countsBlock = createCountsBlock();
      launchCounts = countsBlock;
      startExactCounts(file, join(DATA_DIR, UPGRADE_COUNTS_FILE), countsBlock);
      const board = createProgressBoard(countsBlock);
      // The checking phase reports no count (its figures are positions in the memory tables, not messages); the exact totals come from the counting thread below, never a COUNT(*) here.
      const counts = upgradeCounts(db, fileBytes(file)); // no figures yet: they are counted exactly by the thread below
      const overallFloor = readOverallFloor(DATA_DIR, MEMORY_SCHEMA_VERSION);
      const writer = overallWriter(DATA_DIR, MEMORY_SCHEMA_VERSION, Date.now, overallFloor);
      const tracker = new UpgradeProgressTracker("starting", counts, [{ id: "checking", weight: 1, total: 0 }, ...(from! <= 3 ? [{ id: "copying", weight: 4 }] : []), { id: "migrating", weight: 3 }, { id: "settling", weight: 4 }],
        Date.now, {}, { from: 0, to: STARTING_SHARE, floor: overallFloor, persist: writer });
      tracker.setCountsSource(() => readCountsBlock(countsBlock));
      (upgrade as { attach?: (tracker: UpgradeProgressTracker, board: ProgressBoard) => void }).attach?.(tracker, board);
      const port = preListenHealthPort();
      if (port !== null) { responder = startPreListenHealth(port, board); setActivePreListenHealth(responder); }
    }
    // a page cache sized for the migration's one large transaction, for the blocking part only (the 32 MiB the connection runs with afterwards is restored below)
    if (migrating) { try { db.exec("PRAGMA cache_size=-524288"); } catch { /* the default stays */ } }
    try {
      schemaStep(db, "messages", local => initializeMessageTables(local, { defer: true }));
      schemaStep(db, "mailbox_sealed_threads", initializeMailboxCustody);
      // the hold log a turn's sources are checked against (turn-source-holds.ts): its triggers record every change from here on
      schemaStep(db, "turn_source_holds", initializeTurnSourceHolds);
      // a read-only start on an older build's file: the tables that build did not have yet read as empty
      if (owesMigration && isReadOnly()) schemaStep(db, NEWER_TABLES, local => initializeMessageTables(local, { defer: true }));
      // H100 step back: an earlier 1.0.26 build's Forget tables move into the rows 1.0.25 carries, before any reader (forgotten-phrases.ts)
      schemaStep(db, "transcript_index_state", initializeForgetTables);
      // H117 C3: a folder first created on 1.0.26 was never written at FAST by an older build, so it owes no forget VACUUM
      if (freshInstallation && !isReadOnly()) markForgetVacuumDone(db);
    }
    catch (error) { noteDone(); void responder?.close(); setActivePreListenHealth(null); throw error; } if (firstOpen) startupMark("database.tables");
    copyOpenLog(db, file);
    // the branch and line indexes name rows by rowid (a few sampled seeks): a file whose rowids moved fills them again; and memory's claim loop asks whether a
    // branch move is still being flipped: counted once here (one seek), known after
    verifyDerivedRows(db);
    pendingBranchChanges(db);
    if (firstOpen) setBootStep("database.memory");
    // Memory that meets a full disk is set aside below and the chats stay writable, so its failures do not turn the whole start read-only.
    const resumeStartSwitch = pauseStartWriteSwitch();
    try {
      // 1.0.22 q1022-startmem: memory that cannot be read, checked or migrated sets memory aside for this run instead of ending the start
      // (memory/open-set-aside.ts); memory from a newer Murage and a held lock still end it as before.
      // 1.0.27: a full disk sets memory aside too. The failed step rolled back and gave its space back, so the next start met the same step with
      // the same room and ended the same way: the app never opened until space was made.
      // SR07: a Set aside run the owner asked for in an earlier process is never carried on by a start (DESIGN-MEMHOLD-1026 section 2, the open rule)
      // DESIGN-M300-FIRSTOPEN-WAL-1026 D-A2 on a file already at this format: a purge or a checked copy an earlier start left owed finishes
      // here, before the set-aside settle and the migration, so no path that can reach a rescue copy (open-set-aside.ts) meets it. A read-only
      // start cannot fold: it ends as a read-only start that owes a migration ends. (a table the probe cannot read: the start goes on as before)
      // MAIN-RULING r264 (ii): damage the purge meets (a torn page in a leftover view) is thrown again inside the set-aside catch below, so memory
      // is set aside, the rescue copy is made and the chats open, as when the purge still ran inside the migration (1.0.25).
      let purgeFailure: { error: unknown } | null = null, viewsHeld: false | "held" | "disk" = false; // what keeps the leftover views in the file: another program, or a full disk
      const countsDoor = () => { if (launchCounts && !closeCountsRead(launchCounts)) launchCounts = null; };
      // The rescue copy is the raw file, so it is not made while leftover views that may hold forgotten words stand in it, or their erased pages
      // are only in the log (the purge's checked fold did not end). Another program or a full disk in the way: the copy is owed and the next
      // start that can makes it (below). Damage alone does not hold it back (r264 (ii)).
      const rescueCopy = (): RescueResult => {
        // a full disk damaged nothing: there is nothing to rescue, and a copy needs the room that is missing
        if (memoryAside === LOW_DISK_ASIDE) return { status: "skipped", reason: "disk full, nothing is damaged" };
        if (!viewsHeld) {
          // an older build marked its migration's erasure done at the commit, before the log was folded in: folded here if it can be. A file
          // another program reads, with nothing known to be unfinished, is copied with its log as before.
          let beat: BlockingHeartbeat | undefined;
          try { beat = upgrade.blocking("committing", from ?? undefined); } catch { /* a status write never stops a start */ }
          try { countsDoor(); checkedTruncate(db); } catch { /* copied as it is */ }
          finally { try { beat?.end(); } catch { /* as above */ } }
          return rescueCopyOnce(DATA_DIR);
        }
        noteRescueCopyOwed(DATA_DIR, viewsHeld);
        return { status: "skipped", reason: viewsHeld === "disk" ? "disk-full, made at the next start that can" : "file-held-by-another-program, made at the next start that can" };
      };
      if (from === MEMORY_SCHEMA_VERSION) {
        let owed = false;
        // a file whose pending group is gone (a 1.0.20 candidate) is owed too: it gets the group back below, before the purge that reads it
        try { owed = !isReadOnly() && recallPendingDropped(db) || recallPurgeOwed(db); }
        catch (error) { // Parked 9: on a read-only start the validator below decides
          if (!isReadOnly() && purgeMetDamage(error)) purgeFailure = { error };
          else owed = !isReadOnly(); // a lock or a full disk hid the answer: the purge asks again, so no view is left standing unseen
        }
        if (owed && isReadOnly()) { purgeFailure = { error: new DiskFloorRefusal("start-migration") }; owed = false; }
        // the derived repair (schema.ts repairDerivedAtOpen, MAIN-RULING :6822) runs before the purge, as it did inside the migration, and a
        // group it dropped comes back empty with the epoch moved (every view stale), as the migration's ensureRecallViewSchema does: the purge's
        // final step rebuilds the pending group, which would otherwise hide an out-of-shape group and keep the epoch where it was. A failure
        // here is left to the migration's own calls below, inside the set-aside catch.
        if (owed) { try { if (repairDerivedAtOpen(db) || recallPendingDropped(db)) ensureRecallViewSchema(db, { purge: false }); } catch { /* decided below */ }
          try { viewsHeld = recallPurgeInOpen(db, upgrade, from) && "held"; } catch (error) { if (!purgeSetsAside(error)) throw error; purgeFailure = { error }; viewsHeld = purgeHeldBack(error); } }
      }
      try { setSetAsidePlaceDir(DATA_DIR, db);
        if (!isReadOnly()) settleSetAsideAtOpen(db);
        if (purgeFailure) throw purgeFailure.error;
        if (owesMigration && isReadOnly()) throw new DiskFloorRefusal("start-migration");
        migrateMemorySchema(db, neverFinished ? "active" : "off", { snapshotPath: join(DATA_DIR, MEMORY_PRE_V2_SNAPSHOT), snapshotV2Path: join(DATA_DIR, MEMORY_PRE_V3_SNAPSHOT), snapshotV3Path: join(DATA_DIR, MEMORY_PRE_V4_SNAPSHOT), onPhase: event => upgrade.phase(event), onValidating: () => upgrade.checking(), onBlocking: (first, from) => upgrade.blocking(first, from) });
        // H100: the Set aside place and its rows in messages.db are made whole again, after the memory tables a rebuild checks (set-aside.ts
        // SET_ASIDE_KEY); a failure is said and never ends the start
        if (!isReadOnly()) try { syncSetAsideAtOpen(db); } catch (error) { console.error(`[startup] set-aside rows not synced: ${error instanceof Error ? error.message : String(error)}`); } }
      catch (error) {
        if (!setsMemoryAside(error, from, MEMORY_SCHEMA_VERSION)) throw error;
        try { if (db.isTransaction) db.exec("ROLLBACK"); } catch { /* the failed statement already rolled back */ }
        memoryAside = memoryOpenFailureCode(error);
        // an older format: its leftover views wait for the purge after the migration, which did not come about. They go here, before the rescue
        // copy; not removed (a held file, a full disk) holds the copy back as above, damage does not (r264 (ii))
        // (a full disk: they stay as they are, held with the memory they belong to; the log the failed step grew is folded in, so its room is free again)
        if (memoryAside === LOW_DISK_ASIDE) { if (!isReadOnly()) try { db.exec("PRAGMA wal_checkpoint(TRUNCATE)"); } catch { /* the checkpointer folds it later */ } }
        else if (migrating) try { viewsHeld = recallPurgeInOpen(db, upgrade, from, countsDoor) && "held"; } catch (error) { viewsHeld = purgeHeldBack(error); }
        setConnectionHold(db, MEMORY_OPEN_HOLD); // held from here: the index builds below leave its tables as they are
        standInForUnreadableMeta(db, MEMORY_SCHEMA_VERSION);
        const rescue: RescueResult = isReadOnly() || readOnlyEmpty ? (noteRescueCopyKept(DATA_DIR), { status: "skipped", reason: "read-only" }) : rescueCopy();
        console.error(`[startup] memory set aside: could not open memory (${memoryAside}); chats, bots and files open as usual; rescue copy ${rescue.status === "copied" ? `made (${rescue.method})` : rescue.status === "partial" ? `partial, no room for ${rescue.leftOut.length} file(s) (made again at the next start)` : `not made (${rescue.reason})`}`);
      } if (migrating) upgrade.settling(0, 4); // the note: the migration is over, what follows is the rest of the wait
      // D-A2 on a migrated (or new) file: after the migration COMMIT, outside its set-aside catch, before the settle (whose failure path also
      // rescue-copies). The open's own counts thread is waited on first (THE SIGNAL, upgrade-counts.ts closeCountsRead).
      if (from !== MEMORY_SCHEMA_VERSION && !memoryAside && !isReadOnly()) {
        try { viewsHeld = recallPurgeInOpen(db, upgrade, from, countsDoor) && "held"; }
        catch (error) { // r264 (ii), as above: damage sets memory aside, never ends the start
          if (!purgeSetsAside(error)) throw error;
          memoryAside = memoryOpenFailureCode(error); viewsHeld = purgeHeldBack(error); setConnectionHold(db, MEMORY_OPEN_HOLD); // held from here, as above
          const rescue = rescueCopy();
          console.error(`[startup] memory set aside: leftover recall views could not be removed (${memoryAside}); chats, bots and files open as usual; rescue copy ${rescue.status === "copied" ? `made (${rescue.method})` : rescue.status === "partial" ? `partial, no room for ${rescue.leftOut.length} file(s) (made again at the next start)` : `not made (${rescue.reason})`}`);
        }
      }
      // q1026-memperf M300 (DESIGN-M300-FIRSTOPEN-WAL-1026 A1): the log is copied before and after the settle, so its frames do not pile
      // onto the migration's (the checkpoint worker starts only below)
      copyOpenLog(db, file);
      // DESIGN-REVOKE-SIMPLE-1026 UPGRADE 0-6: an older build's unfinished revokes end here, in one transaction (a file with none writes
      // nothing). If it fails, memory is set aside for this run (M18d F1, below) and the next open tries again.
      // M18d F1 (DESIGN-M18d v5.2 T6b, Sean D1-D5 :33222): a failed settle sets memory aside for this run, as a failed migration does (above):
      // the settle rolled back whole, and an unsettled seed's unwalked copy would read shown to the owner's own turn. A full disk does
      // the same since 1.0.27; a busy lock still ends the start. A read-only start never settles: memory is set aside while anything is owed.
      if (!isReadOnly() && !memoryAside) {
        try { settleOlderBuildRevokes(db); }
        catch (error) {
          if (!setsMemoryAside(error, null, MEMORY_SCHEMA_VERSION)) throw error;
          memoryAside = memoryOpenFailureCode(error); setConnectionHold(db, MEMORY_OPEN_HOLD);
          const rescue = rescueCopy();
          console.error(`[startup] memory set aside: older revokes not settled (${memoryAside}); chats, bots and files open as usual; rescue copy ${rescue.status === "copied" ? `made (${rescue.method})` : rescue.status === "partial" ? `partial, no room for ${rescue.leftOut.length} file(s) (made again at the next start)` : `not made (${rescue.reason})`}`);
        }
      } else if (isReadOnly() && !readOnlyEmpty && !memoryAside) {
        let owed: boolean; try { owed = olderBuildRevokesOwed(db); } catch { owed = true; }
        if (owed) { memoryAside = "OLDER_REVOKES_UNSETTLED"; setConnectionHold(db, MEMORY_OPEN_HOLD); noteRescueCopyKept(DATA_DIR); console.error("[startup] memory set aside: older revokes not settled (OLDER_REVOKES_UNSETTLED, read-only start); chats, bots and files open as usual"); }
      }
      resumeStartSwitch();
      // M19 S2-REST (s2rest-repair.ts): only after the settle above ended every older revoke (memory not set aside), the repair's first page
      // (one chat) runs at the open; the runner tick takes the rest (memory-revocation.ts)
      if (!isReadOnly() && !memoryAside) { try { if (repairOwed(db)) repairPage(db); } catch (error) { console.error(`[startup] memory: kept-chat repair page not run (${error instanceof Error ? error.message : String(error)}); the runner tries again`); } }
      copyOpenLog(db, file);
      // 1.0.23 (MAIN-RULING 2026-11-26T22:27:29Z D2): nothing of the revoke jobs a 1.0.22 file carries is walked here. The start opens at
      // once; the paced runner ends those walks in the background in bounded slices (memory-revocation.ts, as on 1.0.22), and the owner's
      // own turn reads the durable deny rows directly, never a pending window (lineage-types.ts LineageReader.settled).
      // A migration rewrites memory tables: whatever figures an earlier launch cached are void.
      if (migrating && !memoryAside) { try { bumpWriteEpoch(db); } catch { /* as above */ } }
      // This release accepted the memory tables (and migrated them if it had to): the data folder records it as the newest writer, so an
      // older build that later refuses this data can name the version to install (shared/data-version-marker.mjs). Only ever raised; a
      // source run (no released MURAGE_APP_VERSION) and a read-only start write nothing.
      if (!isReadOnly() && !memoryAside) noteDataVersion(DATA_DIR, process.env.MURAGE_APP_VERSION); if (migrating) upgrade.settling(1, 4);
      // What the connection holds back until the background work has finished.
      // (memory set aside: what the background flags would read is the memory that failed; the hold refuses every use of it anyway)
      try { loadBackgroundFlags(db); } catch (error) { if (!memoryAside) throw error; } if (firstOpen) startupMark("database.flags");
      // The search index tail is noted here (a seek), filled in the background; the log's high-water mark is cut back while the note is
      // still up, so a long checkpoint after a big migration is never silent.
      // A read-only start writes neither the preview tables' schema nor an empty history's "filled" mark: the tables in the file are read as they are.
      if (isReadOnly()) schemaStep(db, "chats_gen", initializeChatsPreviewStorage, seedReadOnlyChatsGen); else withChatsPreviewTransaction(db, local => prepareThreadSummaryBackfill(local));
      // an earlier build's search state goes before the port opens, in one transaction, so a rollback finds no index to trust (search-removal.ts)
      const searchDropped = !isReadOnly() && !handleInMemory && dropSearchState(db, dirname(file));
      // A purge of leftover recall views (recall-view-schema.ts) left its zeroed pages only in the log: until a checkpoint copies them the
      // purged words stay readable in messages.db, and once the checkpointer's connection is open no close of this one copies them either.
      // The same holds for a dropped search queue (above) and the stored line keys (below): PURGE-START-REST, purge-start-rest-1026.test.ts.
      const checkpointErased = () => { try { db.exec("PRAGMA wal_checkpoint(TRUNCATE)"); } catch (error) { observeLine(`[sqlite] start checkpoint skipped: ${isDatabaseBusy(error) ? "busy" : "error"}`); } };
      if (migrating || searchDropped) {
        let beat: BlockingHeartbeat | undefined;
        try { if (migrating) beat = upgrade.blocking("committing", from ?? undefined); } catch { /* a status write never stops an upgrade */ }
        try { checkpointErased(); }
        finally { try { beat?.end(); } catch { /* as above */ } }
      }
      if (migrating) { try { db.exec("PRAGMA cache_size=-32768"); } catch { /* as above */ } upgrade.settling(2, 4); }
      // The room-request owed set (room-request-owed.ts) is seeded from an existing history HERE, in bounded batches under the same
      // start-up screen and extended boot clock, each batch refreshing the status note: a heavy 1.0.1 history shows progress and
      // never looks like a failed start. A failure leaves the marker at its cursor; the normal initializers below resume it.
      try { if (!isReadOnly()) upgradeRoomRequestOwed(db, (done, total) => upgrade.indexing({ done, total }), { heartbeat: () => upgrade.blocking("backfill", undefined, undefined, "indexing") }); }
      catch (error) { console.warn(`[room-requests] owed set: ${error instanceof Error ? error.message : String(error)}; the next start carries on`); }
      // The queue of handoffs a 1.0.1 build kept in delegations.json moves into its table once, under the same note (pending-delegations-schema.ts).
      try { if (!isReadOnly()) { initializePendingDelegations(db); importLegacyDelegations(db, { heartbeat: () => upgrade.blocking("backfill", undefined, undefined, "indexing") }); } }
      catch (error) { console.warn(`[delegations] queue import: ${error instanceof Error ? error.message : String(error)}; the next start carries on`); }
      // copies stored before the copy index existed join it once (one read of every row, under the start-up note and its heartbeat). Until they
      // have, a turn's own conversation is named line by line instead of as a range (steer-lineage.ts), so nothing is shown on a missing link.
      try {
        if (!isReadOnly() && !turnSourceCopiesBackfilled(db)) {
          let beat: BlockingHeartbeat | undefined;
          try { beat = upgrade.blocking("backfill", undefined, undefined, "indexing"); } catch { /* a status write never stops an upgrade */ }
          try { backfillTurnSourceCopies(db); } finally { try { beat?.end(); } catch { /* as above */ } }
        }
      } catch (error) { console.warn(`[messages] copy index: ${error instanceof Error ? error.message : String(error)}; the next start carries on`); }
      // The eager optional indexes (small partial ones readers wait on) are made here on an upgrade launch, under the same note: after listen
      // their CREATE INDEX held the write lock the serving thread then met (rc13 real-data run: 137, 179 and 302 ms). Any left over (a failure, a
      // file that was not migrating) is built after listen as before, off the serving thread.
      if (migrating) { upgrade.settling(3, 4);
        let beat: BlockingHeartbeat | undefined;
        try { beat = upgrade.blocking("backfill", undefined, undefined, "indexing"); } catch { /* a status write never stops an upgrade */ }
        try { buildEagerIndexesBeforeListen(db, { log: firstOpen }); } finally { try { beat?.end(); } catch { /* as above */ } }
      }
      // 1.0.27: a new installation makes them here too, on its empty tables. Left to the pass after listen, their builds held the write lock just as
      // the owner sent the first messages.
      else if (freshInstallation && !isReadOnly()) buildEagerIndexesBeforeListen(db, { log: firstOpen });
      // 1.0.21 cause10 v2 (FORGET-ATOMIC, MAIN-RULING 2026-11-21T15:42Z): a Forget an older build left queued owes deny keys its job never
      // wrote on a profile whose runner does not drain. Every one is keyed here, before this open returns, so nothing is served on a
      // half-forgotten profile (memory/legacy-forget-keys.ts: one transaction per batch of jobs, resumed by the next open after a kill;
      // an open with none queued is one indexed read). 1.0.24 q1024-s-data: an error sets memory aside for this run, as a failed memory
      // migration does (above): memory is not served, the Forget stays queued for the next start, and chats, bots and files open. A full
      // disk does the same. A read-only start writes nothing: its queue is keyed by the next writable start.
      if (!isReadOnly() && !memoryAside) {
        let beat: BlockingHeartbeat | undefined;
        const resumeAfterKeys = pauseStartWriteSwitch(); // as above: a full disk here sets memory aside
        try {
          writeLegacyForgetKeys(db, () => { try { beat = upgrade.blocking("backfill", undefined, undefined, "indexing"); } catch { /* a status write never stops a start */ } });
          // DESIGN-FORGETHEADINGS-1026 D11: the stored line keys reach the notebook copies here, not only at the owner's next Forget
          const changes = () => Number((db.prepare("SELECT total_changes() AS n").get() as { n: number }).n), before = changes();
          applyStoredLineKeysAtStart(db);
          if (changes() !== before) checkpointErased();
        }
        catch (error) {
          if (!setsMemoryAside(error, null, MEMORY_SCHEMA_VERSION)) throw error;
          memoryAside = memoryOpenFailureCode(error); setConnectionHold(db, MEMORY_OPEN_HOLD);
          const rescue = rescueCopy();
          console.error(`[startup] memory set aside: the forgets an earlier version left queued could not be finished (${memoryAside}); chats, bots and files open as usual; rescue copy ${rescue.status === "copied" ? `made (${rescue.method})` : rescue.status === "partial" ? `partial, no room for ${rescue.leftOut.length} file(s) (made again at the next start)` : `not made (${rescue.reason})`}`);
        }
        finally { resumeAfterKeys(); try { beat?.end(); } catch { /* as above */ } }
      }
      // a rescue copy an earlier start left owed is made now that memory opened (set aside again, the catches above already asked for it)
      // and once the log is folded in whole: what this start erased is then in no page of the copy; not possible now, it stays owed
      if (!isReadOnly() && !memoryAside && rescueCopyOwed(DATA_DIR)) {
        try { checkedTruncate(db); } catch (error) { viewsHeld ||= purgeHeldBack(error); }
        const rescue = rescueCopy();
        console.log(`[startup] the rescue copy an earlier start could not make: ${rescue.status === "skipped" ? `not made (${rescue.reason})` : rescue.status}`);
      }
      if (!isReadOnly()) removeDevTurnSpan(db);
      // The owner-pin index on every launch where it is missing (one scan, once per install): without it the first turn walked every active
      // record of its scopes for its pins (MEM-PIN-INDEX-BOOT, 1.3 to 2.0 s on the owner's data). On a slow disk that scan outlasts the shell's
      // 5-minute limit (538 s at 50 IOPS), so the build runs under the same note as the steps above; a new installation has nothing to read.
      {
        let beat: BlockingHeartbeat | undefined;
        if (!freshInstallation && !isReadOnly() && preListenIndexMissing(db)) { try { beat = upgrade.blocking("backfill", undefined, undefined, "indexing", "indexing"); } catch { /* a status write never stops a start */ } }
        if (isReadOnly() && !readOnlyEmpty) {
          // No index is built in a read-only start. Without the turn index its reader answers exactly by a slower way (message-db.ts turnRows), as for
          // an index too large to build before listen; the next start with room builds it.
          if (!optionalIndexReady(db, TURN_INDEX)) { deferIndexForReadOnlyStart(db, TURN_INDEX); console.warn("[startup] read-only start: the turn index is missing; turns are read without it"); }
          skippedAtStart.push("database.preListenIndexes");
        } else {
          try {
            try { buildPreListenIndexes(db, { log: firstOpen }); }
            catch (error) {
              // a torn page of a memory table that only this build reads: memory is set aside, as for damage met earlier in the open, and the
              // indexes the chats need are made without it. Anything else ends the start, as before.
              if (memoryAside || !ledgerDamaged(error) || !String((error as { indexTable?: string }).indexTable).startsWith("memory_")) throw error;
              memoryAside = memoryOpenFailureCode(error); setConnectionHold(db, MEMORY_OPEN_HOLD);
              const rescue = rescueCopy();
              console.error(`[startup] memory set aside: a memory index could not be made (${memoryAside}); chats, bots and files open as usual; rescue copy ${rescue.status === "copied" ? `made (${rescue.method})` : rescue.status === "partial" ? `partial, no room for ${rescue.leftOut.length} file(s) (made again at the next start)` : `not made (${rescue.reason})`}`);
              buildPreListenIndexes(db, { log: firstOpen });
            }
            if (!optionalIndexReady(db, TURN_INDEX) && !preListenIndexDeferred(db, TURN_INDEX)) throw new TurnIndexNotReadyError(); } finally { try { beat?.end(); } catch { /* as above */ } }
        }
      }
      // (a read-only start leaves it to the next start with room: only an older build's review notices are missing from the Inbox meanwhile)
      if (!isReadOnly() || readOnlyEmpty) {
        let beat: BlockingHeartbeat | undefined;
        try {
          ensureBotReviewIndex(db, {
            onStart: progress => { beat = upgrade.blocking("backfill", undefined, undefined, "indexing"); upgrade.indexing(progress); },
            onChunk: progress => upgrade.indexing(progress),
          });
        } finally { beat?.end(); }
      }
      noteDone();
    } catch (error) {
      resumeStartSwitch();
      // a full disk is not a blocked memory upgrade: it leaves no note (a note is a write, and the next start with space has nothing to resume)
      if (isLowDisk(error)) noteDone(); else upgrade.blocked(error);
      void responder?.close(); setActivePreListenHealth(null); throw error;
    } if (firstOpen) startupMark("database.noteDone");
    if (firstOpen) setBootStep("database.initializers");
    if (isReadOnly() && !readOnlyEmpty) {
      // A stopped first start can have current memory but lack the last group of tables. Supply missing shapes in RAM.
      schemaStep(db, owesMigration ? NEWER_TABLES : "room_shares", initializeTables);
      initializeOwnerSends(db); initializeOwnWriteHolds(db);
    } else {
      initializeTables(db); if (firstOpen) startupMark("database.tablesAll");
      runOwnerHandoffMigration(db);   // admission of hand-offs is held until it succeeds (pending-delegations-schema.ts)
      // Every counted write from here on moves the counter the upgrade screen's figures are keyed to (app-write-revision.ts).
      installWriteRevisionTriggers(db);
      // Reclaim's schema inventory is connection setup, not lineage work that
      // the first resumed turn must perform before its allowance is checked.
      prepareReclaimSchema(db);
    }
  } catch (error) {
    // a build or write that met a full disk (the data is untouched: the failed statement rolled back)
    if (isLowDisk(error)) console.error("[startup] low disk during start: the database could not be opened; nothing was changed");
    try { db.close(); } finally { release(); }
    // The start goes on read-only in this same process. Ending it here was no way out: the rollback gave the space back, so the next start passed the
    // start check, met the same write and ended the same way. A file whose tables were never finished holds nothing to open: that start ends naming the
    // disk, and the next start with room goes on with the file.
    if (firstOpen && !openedReadOnly && !neverFinished && isLowDisk(error)) { enterReadOnly("database.open"); return database(); }
    throw error;
  }
  connectionId(db);
  handle = db; handlePath = file; handleInMemory = readOnlyEmpty; releaseIoBudget = release; generation++;
  if (memoryAside) setConnectionHold(db, MEMORY_OPEN_HOLD);
  noteMemoryHeldForDisk(memoryAside === LOW_DISK_ASIDE);
  // Boot tolerance, write authority: in a read-only process the engine refuses every write on this connection (SQLITE_READONLY), so a writer no
  // caller guarded changes nothing. Reads, and the checkpoint that returns log space, still run.
  if (isReadOnly()) db.exec("PRAGMA query_only=ON");
  // MEMORY V2 (design 3.1, M0): the TEMP wake table, its triggers, the guards and the memo watches die with a handle, so they are
  // installed on EVERY open (first start, snapshot swap, restore, quarantine), outside any transaction and outside the background budget,
  // and the open-time probes then raise what a crash may have left. A read-only start installs nothing.
  installWakeBus(db);
  // Boot tolerance (A2): a read-only start makes no write between the end of its open and listen. The count starts here, and every write
  // in that window notes its caller, so a count over 0 names the recovery that still has to be held back.
  if (firstOpen) { writesAtOpen = { db, count: writeStatementCount(db) }; if (isReadOnly()) startWriteTrace(); }
  // After migration and before traffic: one TRUNCATE gives back a high-water WAL, then the sizes are logged.
  startupStorage(db, file, firstOpen);
  // Automatic checkpoints stay disabled through readiness and retry gaps.
  // Migration-before-listen and revoke-budget.ts's existing bounded own-debt
  // drain are separate protocols; search adds no checkpoint to either path.
  // An earlier build's search index (search.db, search_intents, an in-file messages_fts): removed once, after the port is open, in a
  // writable process only (search-removal.ts). Nothing left costs one file check and one schema lookup.
  if (!isReadOnly() && !handleInMemory) {
    nameSearchRemoval({ db, dir: dirname(file), current: () => handle === db && !isReadOnly() });
    void (searchStartHold ?? Promise.resolve()).then(runSearchRemoval)
      .catch(error => console.warn("[search-removal] earlier search index not removed yet; the next start continues:", error instanceof Error ? error.message : String(error)));
  }
  if (!isReadOnly()) startWalMaintenance(file, {
    // 1.0.21 W4 (lane D, WAL maintenance's port): the commit notice only where the wake bus observes this connection's commits
    commitNotice: () => (handle === db && wakeInstalled(db) && rawConnection(db) !== undefined ? commitNotice() : null),
    // (a read-only start writes nothing, so no automatic checkpoint can fall due: its setting is left as the open found it)
    setAutocheckpoint: pages => {
      if (handle !== db || isReadOnly()) return;
      const current = db.prepare("PRAGMA wal_autocheckpoint").get()?.wal_autocheckpoint;
      if (Number(current) !== Math.trunc(pages)) db.exec(`PRAGMA wal_autocheckpoint=${Math.trunc(pages)}`);
    },
    journalSizeLimit: () => (handle === db ? Number((db.prepare("PRAGMA journal_size_limit").get() as { journal_size_limit?: number } | undefined)?.journal_size_limit) : null),
    pinJournalSizeLimit: () => { if (handle === db) db.exec(`PRAGMA journal_size_limit=${JOURNAL_SIZE_LIMIT_BYTES}`); },
    setJournalSizeLimit: bytes => { if (handle === db) db.exec(`PRAGMA journal_size_limit=${Math.trunc(bytes)}`); },
    nudge: async () => {
      if (handle !== db || db.isTransaction) return false;
      await awaitWriterGate();
      if (handle !== db) return false;
      try {
        withBusyBudget(BACKGROUND_BUSY_MS, "wal-scrub", d => {
          // the same version written again: one page-1 frame, which restarts a fully copied log
          const version = Number((d.prepare("PRAGMA user_version").get() as { user_version?: number } | undefined)?.user_version ?? 0);
          // 1.0.22 item 1b: the settle that calls it holds journal_size_limit at 0 around it (wal-maintenance.ts scrubLimit), so the
          // restart this commit makes cuts the file to its own frames, not to the 16 MiB kept tail whose old-salt frames hold deleted text
          d.exec(`PRAGMA user_version=${Math.trunc(version)}`);
        });
        return true;
      } catch { return false; }
    },
  });
  // The derived transcript tables of an older database fill in the background
  // (bounded chunks, event loop free between them), never on the request path.
  // Its idle chunks yield while either startup writer is using the primary WAL.
  yieldTranscriptBackfillTo(() => backgroundUpgradeRunning() || startupRevokeCatchupRunning());
  if (!isReadOnly()) startTranscriptBackfill(db, () => handle === db);
  if (firstOpen) startupMark("database.open");
  bumpMessagesVersion(); // a different file (restore, data-dir switch) invalidates every memoised Inbox answer
  return db;
}

/** 16 MiB: see the comment at the pragma above (the deletion scrub's nudge commits at 0). */
export const JOURNAL_SIZE_LIMIT_BYTES = 16 * 1024 * 1024;
// The lock budgets, the busy error, the writer hold and the background begin live in db-busy.ts (a leaf module the slice runners import
// without the whole server); they are re-exported here, where the rest of the server has always found them.
export { OWNER_BUSY_MS, OWNER_SEND_QUEUE_MS, isLockBusy, retryWhileBusy, DEFAULT_BUSY_MS, BACKGROUND_BUSY_MS, backgroundSourceNow, currentBusy, DatabaseBusyError, DATABASE_BUSY_RETRY_AFTER_S, isDatabaseBusy,
  holdWritersForIndexBuild, holdWritersForRewrite, writersHeldForIndexBuild, awaitWriterGate, FOREGROUND_GATE_MAX_MS, awaitWriterGateForeground, gateWriteRequest,
  setBusy, beginBackground, beginForSource, backgroundWrite } from "./db-busy.ts";
/** Wrap a background writer (a timer tick, a sweep, a retry loop): it waits ASYNCHRONOUSLY for the revocation index build
 * to release the writer lock, then runs. A lock failure that still gets through (the build started mid-run, or another
 * process) is skipped quietly for the next tick, and any other error is logged: a background writer never becomes an
 * unhandled rejection, which would end the server. Work is not lost: periodic writers run again on their next tick and
 * one-shot callers use `requeueBusy`. */
export function guardedWriter(op: string, run: () => unknown): () => Promise<void> {
  let running = false; // a tick that is still waiting or running is not stacked on by the next one
  return async () => {
    if (running || sealedForShutdown()) return; // after the shutdown close a background writer has nothing to write to
    running = true;
    try { await awaitWriterGate(); if (sealedForShutdown()) return; await run(); }
    catch (error) {
      if (isDatabaseBusy(error)) noteBusy(op, 0);
      else console.error(`[background] ${op} failed:`, error);
    } finally { running = false; }
  };
}
export interface TransactionOptions {
  /** A fixed word naming the operation in `[sqlite]` lines. */
  op?: string;
  /** Lock wait for this call. Omitted: the handle's usual wait (1 s; background memory work takes 50 ms). With a value, a lock past it throws DatabaseBusyError. */
  busyMs?: number;
  committed?: () => void;
}
/** Run a statement-level write (no transaction of its own) under a lock budget. */
export function withBusyBudget<T>(busyMs: number, op: string, run: (db: DatabaseSync) => T): T {
  const db = database();
  setBusy(db, busyMs);
  const started = performance.now();
  try { if (op !== "wal-scrub") assertWalWriteAdmission(handlePath); return run(db); }
  catch (error) {
    if(isBgDeferred(error))throw error;
    // a refusal already typed keeps its type and op: low disk (boot steps switch to read-only on it) and the admission gate's own
    // "wal-recovery" / "wal-recovery-paused" (bootdesign2-probes R6). Only a raw lock error is re-labelled with this op.
    if (error instanceof DatabaseBusyError) throw error;
    if (isDatabaseBusy(error)) { const waited = performance.now() - started; noteBusy(op, waited); throw new DatabaseBusyError(op, waited); }
    throw error;
  } finally { try { setBusy(db, DEFAULT_BUSY_MS); } catch { /* handle closed */ } }
}

/** Synchronous callbacks only; no transaction may remain open across a promise. */
export function transaction<T>(operation: (db: DatabaseSync) => T, options: TransactionOptions = {}): T {
  const db = database();
  const nested = db.isTransaction;
  if (!nested) assertWalWriteAdmission(handlePath);
  const point = `memory_tx_${++savepointId}`;
  if (!nested) noteIdentityEpoch(db);
  // a background source, or the process's own writer hold in force (a CREATE INDEX, the VACUUM holds the lock for the whole build): the background
  // budget, never the owner's 1 s on the serving thread (invariants 1 and 2; owner writes were gated before the hold, gateWriteRequest)
  const busyMs = options.busyMs ?? (backgroundSourceNow() || writersHeldForIndexBuild() ? BACKGROUND_BUSY_MS : undefined);
  const budgeted = !nested && busyMs !== undefined;
  if (budgeted) setBusy(db, busyMs!);
  const waitStart = performance.now();
  try {
    try { db.exec(nested ? `SAVEPOINT ${point}` : "BEGIN IMMEDIATE"); }
    catch (error) {
      if(isBgDeferred(error))throw error;
      if (budgeted && isDatabaseBusy(error)) {
        const waited = performance.now() - waitStart, op = options.op ?? "transaction";
        noteBusy(op, waited);
        throw new DatabaseBusyError(op, waited);
      }
      throw error;
    }
    if (budgeted) { try { setBusy(db, DEFAULT_BUSY_MS); } catch { /* restored by the finally */ } }
    txScopeBegin();
    try {
      const result = operation(db);
      if (result && typeof (result as {then?: unknown}).then === "function") throw new Error("ASYNC_DATABASE_TRANSACTION");
      db.exec(nested ? `RELEASE ${point}` : "COMMIT");
      if (options.committed) {
        if (nested) afterCommit(options.committed);
        else options.committed();
      }
      txScopeEnd(true);
      return result;
    } catch (error) { try { if(db.isTransaction)db.exec(nested ? `ROLLBACK TO ${point}; RELEASE ${point}` : "ROLLBACK"); } finally { txScopeEnd(false); } throw error; }
  } finally {
    if (budgeted) { try { setBusy(db, DEFAULT_BUSY_MS); } catch { /* handle closed */ } }
  }
}

function megabytes(bytes: number) { return Math.round(bytes / 1048576); }
function fileBytes(path: string) { try { return statSync(path).size; } catch { return 0; } }
/** q1026-memperf M300 (DESIGN-M300-FIRSTOPEN-WAL-1026 A1): during the open, before the checkpoint worker exists, the opening connection
 * copies its own log (PASSIVE: it never waits on a reader) when the file is over one step, so the next transaction restarts the log
 * instead of appending to it. One stat when it is not; a copy held back or failing is one counts-only line and never ends the open. */
/** DESIGN-M300-FIRSTOPEN-WAL-1026 D-A2 (recall-view-schema.ts finishRecallPurge) under its own "committing" beat, so the upgrade screen keeps
 * moving through the chunks and the checked folds. Another program holding the file over the fold's whole wait (WAL_CHECKPOINT_INCOMPLETE) does
 * not end the start (MAIN-RULING r264 (iii), r280): the purge stays owed and the next start carries on. No reader takes a word from a leftover
 * view (every reader goes by scope: oneindex.ts), and while they stand any change of a record's words deletes that record's words from them,
 * those of records blank already going first (forgetFromLeftoverViews; too many of those: the start ends). Any other throw is the caller's:
 * damage sets memory aside (purgeMetDamage), the rest ends the start. True: views may still stand (a held file). */
function recallPurgeInOpen(db: DatabaseSync, upgrade: ReturnType<typeof memoryUpgradeReporter>, from: number | null, beforeFirst?: () => void): boolean {
  let beat: BlockingHeartbeat | undefined;
  try { beat = upgrade.blocking("committing", from ?? undefined); } catch { /* a status write never stops an upgrade */ }
  try { finishRecallPurge(db, { beforeFirst }); return false; }
  catch (error) {
    const held = error as { code?: unknown; cause?: unknown } | null;
    if (held?.code !== "WAL_CHECKPOINT_INCOMPLETE" || !(held.cause === undefined || isLockBusy(held.cause))) throw error;
    let safe: boolean;
    try { safe = forgetFromLeftoverViews(db); } catch (met) { throw Object.assign(met as Error, { fileHeld: recallErasureUnfinished(db) }); } // damage behind the lock
    if (!safe) throw error;
    console.warn("[startup] leftover recall views not all removed: another program is using the database; the next start carries on");
    return true;
  } finally { try { beat?.end(); } catch { /* as above */ } }
}
/** The name schemaStep logs for whatever tables an older build's file lacks. */
const NEWER_TABLES = "(newer than this file)";
/** Whether no start ever finished this file's tables: the last one initializeTables makes is not there. A file from a version before that table is the
 * owner's: it has an older memory version, or messages, or the owner's bots stand beside it (a folder from before there was a memory, no message in
 * it). One that cannot be read counts as the owner's too. */
function tablesNeverFinished(db: DatabaseSync, file: string): boolean {
  const has = (name: string) => db.prepare("SELECT 1 FROM main.sqlite_schema WHERE type='table' AND name=?").get(name) !== undefined;
  return !has("room_shares") && (memoryVersionOf(db) ?? MEMORY_SCHEMA_VERSION) === MEMORY_SCHEMA_VERSION
    && !(has("messages") && (existsSync(join(dirname(file), "bots.json")) || db.prepare("SELECT 1 FROM main.messages LIMIT 1").get() !== undefined));
}
/** The tables of the features beside the messages and memory, made on every open. */
function initializeTables(db: DatabaseSync): void {
  initializeInbox(db);
  initializeThreadSnooze(db);
  initializeHighLevelThreadMarks(db);
  initializeArtifacts(db);
  initializeProjectTables(db); initializeTeamIdentityTables(db); ensureExternalRecallEpoch(db); initializeMobilePush(db); initializeSharedRequestProvenance(db); initializeProjectCardDelivery(db); initializeOwnerSends(db); initializeSendAttempts(db); initializePendingDelegations(db); initializeDelegationPacks(db); initializeBotCalls(db); initializeReplySchema(db); initializeAppTriggers(db); initializeEventResultRoutes(db); initializeOwnWriteHolds(db); initializeVenuePosts(db); initializeRoomShares(db);
}
/** Whether a failed purge met damage (MAIN-RULING r264 (ii): memory is set aside and the chats open) and not a writer's lock or a full disk. checkedTruncate names every unfinished fold WAL_CHECKPOINT_INCOMPLETE and keeps SQLite's own error, if there
 * was one, as the cause. */
function purgeMetDamage(error: unknown): boolean {
  const held = error as { code?: unknown; cause?: unknown } | null, met = held?.code === "WAL_CHECKPOINT_INCOMPLETE" ? held.cause : error;
  return met !== undefined && !isLowDisk(met) && setsMemoryAside(met, null, MEMORY_SCHEMA_VERSION);
}
/** Whether a failed purge sets memory aside: damage, or a full disk (its views stay held with the memory they belong to). A lock ends the start. */
function purgeSetsAside(error: unknown): boolean { return purgeMetDamage(error) || isLowDisk(error); }
/** What holds the raw rescue copy back after a failed purge or fold: another program or a full disk, never damage alone (r264 (ii)). */
function purgeHeldBack(error: unknown): false | "held" | "disk" {
  if (purgeMetDamage(error)) return (error as { fileHeld?: boolean } | null)?.fileHeld ? "held" : false;
  return isLowDisk(error) ? "disk" : "held";
}
function copyOpenLog(db: DatabaseSync, file: string): void {
  if (isReadOnly() || db.isTransaction || fileBytes(`${file}-wal`) <= STEP_BYTES) return;
  try { db.exec("PRAGMA wal_checkpoint(PASSIVE)"); } catch (error) { observeLine(`[sqlite] open checkpoint skipped: ${isDatabaseBusy(error) ? "busy" : "error"}`); }
}
/** `[sqlite] storage file= wal= freelist=` (megabytes). */
export function storageLine(db: DatabaseSync, file: string): string {
  let freelist = 0;
  try {
    const pages = Number(db.prepare("PRAGMA freelist_count").get()?.freelist_count ?? 0), size = Number(db.prepare("PRAGMA page_size").get()?.page_size ?? 4096);
    freelist = pages * size;
  } catch { /* closed or busy: report 0 */ }
  return `[sqlite] storage file=${megabytes(fileBytes(file))} wal=${megabytes(fileBytes(`${file}-wal`))} freelist=${megabytes(freelist)}`;
}
/** 1.0.9 Sentinel: the open messages.db's storage figures for a sealed stats generation (server/health/stats-publisher.ts).
 *  Short metadata reads on the ALREADY-OPEN connection plus two file sizes: no new connection, no row count, no
 *  checkpoint. Unknown values are null, never zero. Null when no database is open. */
export function storageObservation(now = Date.now()): { role: "messages"; sampled_at: number; page_size: number | null; page_count: number | null; freelist_pages: number | null; db_bytes: number | null; wal_bytes: number | null; pending_revocations: null; oldest_pending_at: null } | null {
  const db = handle, file = handlePath;
  if (!db || !file) return null;
  const pragma = (name: string): number | null => {
    try { const value = Number((db.prepare(`PRAGMA ${name}`).get() as Record<string, unknown> | undefined)?.[name]); return Number.isFinite(value) && value >= 0 ? value : null; } catch { return null; }
  };
  const size = (path: string): number | null => { try { return statSync(path).size; } catch { return null; } };
  return {
    role: "messages", sampled_at: now, page_size: pragma("page_size"), page_count: pragma("page_count"), freelist_pages: pragma("freelist_count"),
    db_bytes: size(file), wal_bytes: size(`${file}-wal`) ?? 0, pending_revocations: null, oldest_pending_at: null,
  };
}
let storageTimer: ReturnType<typeof setInterval> | undefined;
const WAL_REPORT_BYTES = 256 * 1024 * 1024;
function startupStorage(db: DatabaseSync, file: string, log: boolean) {
  // No checkpoint here: a migration cuts the log back under its own start-up note (above), and the background storage sweep
  // (maintainLineageStorage) no longer truncates on the serving thread (automatic checkpoints, then the wal3 lane's off-thread maintenance), so opening never waits on a large checkpoint with no note up.
  if (log) observeLine(storageLine(db, file));
  if (storageTimer) clearInterval(storageTimer);
  storageTimer = setInterval(() => {
    if (handle !== db || fileBytes(`${file}-wal`) <= WAL_REPORT_BYTES) return;
    observeLine(storageLine(db, file));
  }, 3_600_000);
  storageTimer.unref();
}

// A boot step that meets low disk turns the process read-only after the open: the live connection is closed to writes at that moment.
onReadOnly(() => { if (handle) { suspendMemoryWake(handle); try { handle.exec("PRAGMA query_only=ON"); } catch { /* handle closed: the next open sets it */ } } });

export function closeDatabase() {
  launchCounts = null; // a new connection counts again (or reads the cache)
  background?.stop(); background = null; runningBackground = null;
  if (storageTimer) { clearInterval(storageTimer); storageTimer = undefined; }
  if (handle) { const state = unrepaired.get(handle); if (state?.timer) clearTimeout(state.timer); unrepaired.delete(handle); }
  for (const hook of closeHooks) { try { hook(); } catch { /* idempotent shutdown */ } }
  if (handle) { observeConnection(handle, null); detachMemoryWake(handle); }
  try { handle?.close(); } catch { /* idempotent shutdown */ }
  // After the server connection has closed, so the checkpointer's is the last one and not this one.
  void stopWalMaintenance();
  // After the handle closes, so dropping the shm descriptor cannot release a lock SQLite still holds.
  try { releaseIoBudget?.(); } catch { /* idempotent shutdown */ }
  handle = null; handlePath = null; handleInMemory = false; releaseIoBudget = null; generation++;
}
/** The shutdown close: closes the connection and refuses every later open, so a timer that fires afterwards cannot reopen the file. */
export function closeDatabaseForShutdown() {
  sealForShutdown();
  closeDatabase();
  // A timer this file does not know of may still ask for the database in the handover window (the lane SITES.md). Its refusal is expected and
  // absorbed from here on; anything else is raised again exactly as without this listener (server-child-crash.mjs: observe, never swallow a fault).
  if (!absorbingLateRefusals) { absorbingLateRefusals = true; process.on("uncaughtException", absorbLateRefusal); }
}
let absorbingLateRefusals = false;
function absorbLateRefusal(error: unknown): void {
  if (error instanceof DatabaseShutdownError) { console.warn("[shutdown] a timer asked for the database after it closed; refused"); return; }
  process.off("uncaughtException", absorbLateRefusal); absorbingLateRefusals = false;
  // A foreign fault still needs a failing exit status if the loop has already drained.
  if (!process.exitCode) process.exitCode = 1;
  process.nextTick(() => { throw error; });
}
// Under vitest only: lets test cleanup close this copy of the module even after vi.resetModules() made it a stranger.
registerTestHandle("close", dir => { if (dir === undefined || (handlePath && pathIsWithin(handlePath, dir))) closeDatabase(); });
