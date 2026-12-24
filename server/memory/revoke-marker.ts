// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Write-time privacy, S3: the marker (DESIGN-WRITETIME 3, Opus section 4). One owner action commits a revoke (revoke-commit.ts): its
// direct marks, a memory_revoke_jobs row, its root nodes in memory_revoke_frontier and the pending window (memory_deny_pending('*'),
// memory_deny_pending_scope('*')). This module walks the rest in short resumable slices, run by memory-revocation.ts's runner:
//   flow   closure over memory_thread_flow (threads and `scope:` nodes) from the root's threads and scopes: one pending row per reached
//          thread or scope, since(X) = min over in-edges of max(edge.first_lsn, since(from)). Cost follows threads and flow rows.
//   mark   the exact walk. Per frontier node (memory_revoke_frontier, seq > 0, oldest first):
//            line(T, l)     deny_line, then range(T, l)
//            range(T, a)    once per thread per revoke (memory_revoke_reached): deny_range(T, a, now); out-carries with parent_lsn >= a
//                           (point carries only from generated lines or a itself), captures of generated lines (and a) as source
//                           nodes, the thread's sessions begun before the range's cap and used after a as deny_session
//            source(s)      deny_memory; its message line; records resting on it (memory_evidence_by_source); copies brought in from
//                           it (memory_source_origins); receipts citing it (memory_disclosure_refs)
//            record(r, v)   deny_memory (not for a soft root: archive, correct, revise only withdraw what was shown); the forgotten
//                           record's own supporting sources (forget root only, never a room's notes); derived records; citing receipts
//            receipt(b)     its session denied; its output lines (its own state stays the bookkeeping job's, revocation.ts)
//            session, scope deny_session; a denied scope's records
//   hold   waits while the forget's bookkeeping job still has a phase readers depend on (imports: copies admitted in the hash window)
//   tidy   the revoke's visited rows and pending rows go, a page at a time; deny_generation moves; the job is done
//   undo   (undoRevoke) every mark, pending row, frontier and visited row of the revoke goes by its `_revoke` index, a page at a time
// Every unknown stays withheld: a node that does not parse fails the slice (the job stays, its pending rows with it), and the pending
// window lasts until the last mark is written. Writes and slices are serialised by the single writer, so inheritance at write
// (revoke-commit.ts inheritMarks) and the walk never both miss an edge.
import type { DatabaseSync, StatementSync } from "node:sqlite";
import { optionalIndexReady } from "./optional-index.ts";
import { SEEDING_FOLD_SQL, ACTIVE_FLOW_SQL } from "./settle-queries.ts";
import { moveTableMemo, raise } from "./revoke-wake.ts";
import { onWake as onCommitWake, WAKE_PRIORITY } from "./wake.ts";
import { accountedPrepare, chargeReleaseWork } from "./release-budget.ts";
import { currentLsn, takeCommitLsn } from "./lineage-write.ts";
import { runningAppVersion } from "./app-version.ts";
import { threadIdOf, threadNo } from "./thread-no.ts";
import { FLIP_DRAIN_MAX, receiptStart } from "./receipt-outputs.ts";
import { COALESCED_AUDIENCE, MOVED_MARK } from "./deleted-chat-reply.ts";
import { AUDIENCE_COALESCED, CONSUMED_REF_KINDS, COVER_REVOKE, decodeCarryChild, decodeNode, DENY_RANGE_COALESCE, encodeNode, MARKER_SLICE_ROWS, objectCarryThread, PENDING_ALL_SCOPES, PENDING_ALL_THREADS, UNKNOWN_LSN, WALKER_REVOKE, type FrontierNode, type MemoryRefKind } from "./lineage-types.ts";
import { LATE_REVOKE } from "./late-revoke.ts";
import { siblingKeeps } from "./forget-siblings.ts";

export { PENDING_ALL_SCOPES };
/** Whether every writer records its memory_thread_flow edges: S1's line, session and record writers (thread -> thread, scope -> thread,
 * thread -> scope), the v10 memory_flow_* triggers (capture, evidence, derivations, bring-in, a record or source moving scope) and U1 for
 * the history before the upgrade. index.ts sets it at start. With it, the flow closure reaches every thread and scope a revoke can taint, so
 * the flow phase ends the '*' pending rows at once; without it (or while the upgrade certificate is not ready: U1 has not written the old
 * edges yet) they stay until the revoke's last mark (fail closed: every generated line written since the root, and every memory object of
 * unknown or later creation, reads "checking" for that time). */
let scopeFlowEdgesRecorded = false;
export function setScopeFlowEdgesRecorded(value: boolean): void { scopeFlowEdgesRecorded = value; }

const statements = new WeakMap<DatabaseSync, Map<string, StatementSync>>();
export function st(db: DatabaseSync, sql: string): StatementSync {
  let held = statements.get(db);
  if (!held) statements.set(db, held = new Map());
  let statement = held.get(sql);
  if (!statement) { statement = accountedPrepare(db, sql); if (held.size < 256) held.set(sql, statement); }
  return statement;
}
const writetime = new WeakMap<DatabaseSync, boolean>();
/** Whether this file holds the v10 write-time tables (a file below v10, an archive or an offline copy does not: nothing to mark). */
export function hasWritetime(db: DatabaseSync): boolean {
  const known = writetime.get(db);
  if (known) return true;
  const has = Boolean(accountedPrepare(db, "SELECT 1 FROM sqlite_schema WHERE type='table' AND name='memory_revoke_jobs'").get());
  if (has) writetime.set(db, true); // (only a positive answer is kept: a migration may add the tables later on this connection)
  return has;
}
const hasTable = (db: DatabaseSync, name: string) => Boolean(st(db, "SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(name));
const foldTable = new WeakMap<DatabaseSync, boolean>();
/** Whether this file holds the revoke fold's map (schema.ts REVOKE_LATE_SQL; only a positive answer is kept). */
export function hasFoldMap(db: DatabaseSync): boolean {
  if (foldTable.get(db)) return true;
  const has = hasTable(db, "memory_revoke_fold");
  if (has) foldTable.set(db, true);
  return has;
}
/** The revoke id that now carries `revokeId`'s work: the fold bulk it was folded into, or itself (1.0.3 revoke fold, F1.6). One seek; the map
 * is one hop (a fold bulk is never folded), so no chain is followed. Applied at every entry that takes a revoke id from a mark row or a
 * caller (inheritance, enqueueReceipts, holds). */
export function resolveRevoke(db: DatabaseSync, revokeId: number): number {
  if (!(revokeId > 0) || !hasFoldMap(db)) return revokeId;
  const to = st(db, "SELECT bulk_id FROM memory_revoke_fold WHERE old_id=?").get(revokeId)?.bulk_id;
  return to === undefined || to === null ? revokeId : Number(to);
}
/** Whether undoing `revokeId` is refused (1.0.3 REVOKE-FOLD-DESIGN F1.7, r4 A2): it was folded (a map row), it is a fold bulk (a map
 * destination, whatever its job row now is, or a root with cause "fold"), or it is listed in a seeding fold bulk's cohort and not yet
 * enrolled. Read before the job row, so a pruned or recreated fold bulk is refused too. */
export function foldRefusesUndo(db: DatabaseSync, revokeId: number): boolean {
  // an audience-only revoke is never undone (DRAIN-104 2.5, Sean): another audience job may have skipped what it walked (its cover rows), so
  // its marks stand for every job that relied on them. Owner undo (unhide, restore) runs on content revokes only.
  if (st(db, "SELECT 1 AS x FROM memory_revoke_audience WHERE revoke_id=?").get(revokeId)) return true;
  if (hasFoldMap(db) && st(db, "SELECT 1 AS x FROM memory_revoke_fold WHERE old_id=?1 OR bulk_id=?1 LIMIT 1").get(revokeId)) return true;
  const job = st(db, "SELECT kind,root FROM memory_revoke_jobs WHERE revoke_id=?").get(revokeId);
  if (job && isFoldBulk(db, revokeId, String(job.root))) return true;
  // a conversation deletion joins the cover (SELF-OVERLOAD-105 item 1): another deletion may have skipped what it walked, so its marks
  // stand for every job that relied on them; the conversation is gone, there is nothing an undo would restore the revoke for. A finished
  // deletion's row is pruned (pruneFinished), so its id is kept under DELETION_DONE_REVOKE (Astra 105 review, finding 1).
  if (job && isDeletionJob({ kind: String(job.kind), root: String(job.root) })) return true;
  if (st(db, `SELECT 1 AS x FROM memory_revoke_reached WHERE revoke_id=${DELETION_DONE_REVOKE} AND thread_id=?`).get(`${DELETION_DONE_PREFIX}${revokeId}`)) return true;
  return Boolean(st(db, `SELECT 1 AS x FROM memory_revoke_jobs j, json_each(CASE WHEN json_valid(j.root) THEN j.root ELSE '{}' END,'$.cohort.ids') e
    WHERE j.state='seeding' AND j.kind='bulk' AND e.value=? LIMIT 1`).get(revokeId));
}
/** Whether `revokeId` is a fold bulk: its root says so, or (after its job row was pruned and perhaps recreated by inheritance) it is the
 * destination of a fold map row (REVOKE-FOLD-DESIGN r4 A2). */
export function isFoldBulk(db: DatabaseSync, revokeId: number, root?: string): boolean {
  if (root !== undefined) { try { if (JSON.parse(root)?.cause === "fold") return true; } catch { /* unreadable root: the map decides */ } }
  return hasFoldMap(db) && Boolean(st(db, "SELECT 1 AS x FROM memory_revoke_fold WHERE bulk_id=? LIMIT 1").get(revokeId));
}

/** A fold bulk whose closure the fold certified (revoke-fold.ts: root.narrow) and that is not back from 1.0.2 (root.reupgraded). */
function certifiedFold(root: string): boolean {
  try { const r = JSON.parse(root); return r?.cause === "fold" && r.narrow === 1 && !r.reupgraded; } catch { return false; }
}
/** A single record forget whose supporting-source read did not complete (READER-PRIVACY-104 R2, over FORGET_SEED_ROWS) or that no
 * 1.0.6 commit certified: its flow seeds may miss a source's scope or capture thread, so it keeps its `*` windows to its tidy. */
function uncertifiedRecordForget(job: JobRow): boolean {
  if (job.kind !== "memory") return false;
  try { const r = JSON.parse(job.root); return r?.cause === "forget" && r?.ref?.kind === "record" && r.seeded !== 1; } catch { return true; }
}

/** 'folded' (1.0.3 revoke fold, revoke-fold.ts): the job's work was copied into a fold bulk; no slice serves it, and the bulk's tidy
 * deletes its row. 'seeding': a bulk revoke whose roots are still being added (revoke-commit.ts openBulkRevoke). */
export type JobState = "active" | "undoing" | "done" | "undone" | "folded" | "seeding";
export type JobPhase = "flow" | "mark" | "hold" | "tidy" | "undo" | "done";
type JobRow = { revoke_id: number; kind: string; root: string; root_lsn: number; started_lsn: number; phase: JobPhase; cursor: string; state: JobState };
type Budget = { rows: number; deadline: number; over?: () => boolean; prune?: () => number; lateBuildAttempted?: true };
const spend = (budget: Budget, n: number) => { budget.rows -= Math.max(1, n); };
const exhausted = (budget: Budget) => budget.rows <= 0 || performance.now() >= budget.deadline || Boolean(budget.over?.());
/** Rows this connection changed so far (inserts, updates and deletes, trigger writes included): the marker's write meter. */
export const totalChanges = (db: DatabaseSync): number => Number(st(db, "SELECT total_changes() AS n").get()?.n ?? 0);
/** Rows one step reads. A step that enqueues a node per row (several statements each) reads at most a quarter of MARKER_SLICE_ROWS, so
 * one step stays well inside a slice: the deadline is checked between steps. */
const page = (budget: Budget) => Math.max(1, Math.min(MARKER_SLICE_ROWS / 4, budget.rows));

export function bumpDenyGeneration(db: DatabaseSync): void {
  st(db, "UPDATE memory_lineage_lsn_meta SET value=value+1 WHERE key='deny_generation'").run();
  // MEMORY V2 V14: a turn waiting under a window wakes on this, never on a poll (fence-pending.ts). Delivered in a microtask, after the
  // caller's synchronous transaction; a rolled-back bump is a spurious wake and the waiter's exact check still decides.
  if (!windowWakeTestHooks.muteGeneration) raise(WINDOW_WAKE);
}
/** Test seam (mutant): the generation moves without its wake. Never set outside a test. */
export const windowWakeTestHooks = { muteGeneration: false };
/** The wake topic of every waiter under a pending window (V14): raised when the deny generation moves or a pending row is deleted. */
export const WINDOW_WAKE = "window";
// Lane W's wake bus raises `window` after every COMMIT that inserted or deleted a pending row on the main connection (wake.ts
// WAKE_TRIGGERS), whoever wrote it. The waiters of V14 hear it as the same wake and re-read their own rows. Owner of the bus: lane W;
// of this subscriber: lane C.
onCommitWake(WINDOW_WAKE, () => { raise(WINDOW_WAKE); }, { priority: WAKE_PRIORITY.owner, name: "window-waiters" });

// ---- MEMORY V2 V10: per-job backoff. A job whose step throws rolls its slice back and, before this, was the next slice's first candidate
// again whenever its class is served oldest first (every flow phase, every undoing job): one bad job stopped the whole queue. It now sits
// out a deadline (1 s, doubling to 60 s, cleared by its first step that completes) while the selectors pass over it. Process state only: a
// restart tries every job again. Nothing is skipped for good and no window closes early: the job keeps its pending rows until its own walk
// is proven (P4), so what it holds reads "checking" for as long as it fails, exactly as before.
export const JOB_BACKOFF = { firstMs: 1_000, capMs: 60_000 };
// 1.0.22 revokehealth: a job that only ever throws (an unreadable frontier node, say) backed off to 60 s and was tried forever, its readers at
// "checking" for good and told to the console only. After JOB_QUARANTINE_AFTER failures in a row it is quarantined: state 'quarantined', out
// of every selector, its pending rows kept. A reader reads what such a row covers as withheld, never shown and never "checking" (deny-read.ts),
// so nothing it covers comes back and no turn waits on it; the owner is told (memory-revocation.ts revokeHealthNotices). Only 'active' jobs.
export const JOB_QUARANTINE_AFTER = 10;
const jobBackoff = new WeakMap<DatabaseSync, Map<number, { until: number; delay: number; count: number }>>();
/** The jobs of `db` quarantined now (caller's transaction): those that failed JOB_QUARANTINE_AFTER times in a row. Returns their ids. */
export function quarantineFailingJobs(db: DatabaseSync): number[] {
  const map = jobBackoff.get(db), done: number[] = [];
  if (!map) return done;
  for (const [revokeId, held] of map) {
    if (held.count < JOB_QUARANTINE_AFTER) continue;
    // the low-water mark first: a job whose mark cannot be stored (no scope row to hang it on) is not quarantined; it stays active
    // and reads "checking" as before (fail closed), and is tried again at the next failure
    if (!lowerQuarantineLow(db, revokeId)) continue;
    if (st(db, "UPDATE memory_revoke_jobs SET state='quarantined' WHERE revoke_id=? AND state='active'").run(revokeId).changes) {
      done.push(revokeId);
      writeQuarantineStamp(db, revokeId, runningAppVersion());
    }
    map.delete(revokeId);
  }
  if (done.length) bumpDenyGeneration(db);
  return done;
}
// MAIN-RULING REVOKEHEALTH-1022 (17:23Z): a quarantined job records the app version that quarantined it; the first start on a NEWER version
// retries it once (it fails again: re-quarantined under the new version). Never a retry loop within one version: a start on the same version
// (or an unknown one) leaves it quarantined. The stamp rows (below) are version stamps only; the job row and its pending rows are the data.
// 1.0.22 f2boot (F2BOOT CAUSE ba9aa2e979): the stamps are rows of memory_scope_bindings, never a table of their own. A table the schema
// does not list (the first cut made memory_revoke_quarantine at every listen) is refused by validateMemorySchema at the NEXT open, so the
// second start of a data folder ended before listen, and a rollback to 1.0.21 would have refused the file too. A stamp is one system row,
// id QUARANTINE_STAMP + revoke_id, intent {"version"}; its subject is the park lane's 'parked-reconcile', a subject every shipped build
// already treats as bookkeeping (authority-epoch.ts NOISY: a stamp grants and removes nothing, so writing one moves no epoch) and that is
// only ever read by its own id (park.ts). No scope yet, or no readable version: no stamp is written, which reads as "not proven older".
const QUARANTINE_STAMP = "memory-revoke-quarantine:", QUARANTINE_STAMP_END = "memory-revoke-quarantine;";
// 1.0.22 scale (Astra/Opus/Fable eaa1ced165 High): the readers' held window past 256 pending rows on a key (deny-read.ts rawPending) is a
// stored low-water mark, never a read over the jobs or the queue. One more system row of the same kind, id QUARANTINE_LOW (it sorts below
// the per-job stamp range, so the stamp sweep never touches it), intent {"t","s"}: the lowest since_lsn of any quarantined job's rows in
// memory_deny_pending (t) and memory_deny_pending_scope (s); a key absent = that table has none. Owner of both sides: the marker
// (this file) writes it, deny-read.ts reads it. It only ever moves DOWN while the process runs (a job entering quarantine, in that
// job's transaction: one seek per table on the revoke_id index, the work of one job) and is recomputed exactly at a start
// (refreshQuarantineLow), so a job that left quarantine can leave the mark lower than needed until then, never higher.
export const QUARANTINE_LOW = "memory-revoke-quarantine-low";
type QuarantineLow = { t?: number; s?: number };
function jobLow(db: DatabaseSync, revokeId: number): QuarantineLow {
  const low = (table: string) => { const v = st(db, `SELECT min(since_lsn) AS s FROM ${table} WHERE revoke_id=?`).get(revokeId)?.s; return v == null ? undefined : Number(v); };
  return { t: low("memory_deny_pending"), s: low("memory_deny_pending_scope") };
}
const lower = (a: number | undefined, b: number | undefined) => a === undefined ? b : b === undefined ? a : Math.min(a, b);
const readQuarantineLow = (db: DatabaseSync): string | null => { const v = st(db, "SELECT intent FROM memory_scope_bindings WHERE id=?").get(QUARANTINE_LOW)?.intent; return v == null ? null : String(v); };
function storeQuarantineLow(db: DatabaseSync, low: QuarantineLow): boolean {
  const had = readQuarantineLow(db);
  if (low.t === undefined && low.s === undefined) {
    if (had !== null) { st(db, "DELETE FROM memory_scope_bindings WHERE id=?").run(QUARANTINE_LOW); moveTableMemo("windows"); }
    return true;
  }
  const scope = st(db, "SELECT id FROM memory_scopes LIMIT 1").get()?.id;
  if (scope == null) return false;
  const intent = JSON.stringify(low);
  if (had === intent) return true;
  st(db, "INSERT INTO memory_scope_bindings VALUES(?,?,'system','parked-reconcile',0,'granted',?) ON CONFLICT(id) DO UPDATE SET intent=excluded.intent").run(QUARANTINE_LOW, scope, intent);
  // 1.0.23 scalefin2 (Astra a482cd6d07): the readers memoise the mark with their pending read under the windows version, which watches
  // the jobs and pending tables, not this row. A mark that moves with no such write beside it (a start's recompute) moves the version here.
  moveTableMemo("windows");
  return true;
}
const storedLow = (db: DatabaseSync): QuarantineLow => {
  const num = (v: unknown) => typeof v === "number" && Number.isFinite(v) ? v : undefined;
  try { const had = JSON.parse(readQuarantineLow(db) ?? "{}") ?? {}; return { t: num(had.t), s: num(had.s) }; } catch { return { t: 0, s: 0 }; }
};
/** 1.0.23 scalefin2 (Astra a482cd6d07 High): true while a start's recompute of the mark is owed and has failed (memory-revocation.ts
 * retryQuarantinedAtStart tries it again). The stored mark is then not proven to cover every quarantined job, so a reader past the limit
 * holds from lsn 0 (deny-read.ts keyWindows) until the recompute lands: fail closed, and no statement of its own. */
export const quarantineLowTrust = { unproven: false };
/** 1.0.23 scalefin2 (Fable/Opus a482cd6d07 H1): a pending row written under a job that is ALREADY quarantined (a denied write under it,
 * revoke-commit.ts inheritMarks) lowers the mark in that write's transaction: one seek of the mark row, never a walk. Where the mark
 * cannot be stored the job goes back to active ("checking", fail closed), as refreshQuarantineLow does. */
function coverQuarantinedRow(db: DatabaseSync, revokeId: number, scope: boolean, since: number): void {
  const had = storedLow(db);
  if (storeQuarantineLow(db, scope ? { t: had.t, s: lower(had.s, since) } : { t: lower(had.t, since), s: had.s })) return;
  st(db, "UPDATE memory_revoke_jobs SET state='active' WHERE revoke_id=? AND state='quarantined'").run(revokeId);
  bumpDenyGeneration(db);
}
/** Lowers the stored mark to cover job `revokeId` (caller's transaction, before the job turns quarantined). False: it could not be stored. */
function lowerQuarantineLow(db: DatabaseSync, revokeId: number): boolean {
  const job = jobLow(db, revokeId);
  if (job.t === undefined && job.s === undefined) return true;
  const had = storedLow(db);
  return storeQuarantineLow(db, { t: lower(had.t, job.t), s: lower(had.s, job.s) });
}
/** At a start (caller's transaction): the mark recomputed from the jobs quarantined now, so it rises or goes once they left. Where it
 * cannot be stored (no scope row) the quarantined jobs that have rows go back to active: "checking", never unmarked (fail closed). */
export function refreshQuarantineLow(db: DatabaseSync): void {
  const ids = st(db, "SELECT revoke_id AS id FROM memory_revoke_jobs WHERE state='quarantined'").all().map(row => Number(row.id));
  const lows = ids.map(id => jobLow(db, id));
  if (storeQuarantineLow(db, lows.reduce<QuarantineLow>((all, job) => ({ t: lower(all.t, job.t), s: lower(all.s, job.s) }), {}))) return;
  ids.forEach((id, i) => { if (lows[i].t !== undefined || lows[i].s !== undefined) st(db, "UPDATE memory_revoke_jobs SET state='active' WHERE revoke_id=? AND state='quarantined'").run(id); });
  bumpDenyGeneration(db);
}
export function writeQuarantineStamp(db: DatabaseSync, revokeId: number, version: string | null): void {
  if (!version) { st(db, "DELETE FROM memory_scope_bindings WHERE id=?").run(QUARANTINE_STAMP + revokeId); return; }
  const scope = st(db, "SELECT id FROM memory_scopes LIMIT 1").get()?.id;
  if (scope == null) return;
  st(db, "INSERT INTO memory_scope_bindings VALUES(?,?,'system','parked-reconcile',0,'granted',?) ON CONFLICT(id) DO UPDATE SET intent=excluded.intent").run(QUARANTINE_STAMP + revokeId, scope, JSON.stringify({ version }));
}
/** The version that quarantined job `revokeId` (its stamp), or null when it has none. */
export function quarantineStamp(db: DatabaseSync, revokeId: number): string | null {
  const version = st(db, "SELECT json_extract(intent,'$.version') AS version FROM memory_scope_bindings WHERE id=?").get(QUARANTINE_STAMP + revokeId)?.version;
  return typeof version === "string" ? version : null;
}
/** Whether `running` is a newer build than `stamp` (numeric major.minor.patch; a release is newer than its own prerelease). A version
 * either side cannot be read as one is never newer: the job stays quarantined (fail closed, what it covers stays withheld). */
export function isNewerAppVersion(running: string, stamp: string): boolean {
  const core = (v: string) => /^v?(\d+)\.(\d+)\.(\d+)(-\S+)?$/.exec(v.trim());
  const a = core(running), b = core(stamp);
  if (!a || !b) return false;
  for (let i = 1; i <= 3; i++) if (Number(a[i]) !== Number(b[i])) return Number(a[i]) > Number(b[i]);
  return !a[4] && !!b[4];
}
/** At a start (caller's transaction): every quarantined job stamped by an older version than `version` goes back to 'active' once, its
 * stamp moved to `version` so a second start of this version does not retry it again. A start on the same, an older (a downgrade) or an
 * unreadable version leaves it quarantined with its stamp. A job with no stamp (quarantined while the running version could not be read)
 * is not proven older: it stays quarantined and takes `version` as its stamp, so only a start on a newer version retries it (Astra
 * d2e7ff4df4 High; fail closed). Returns the ids put back. */
export function retryQuarantinedOnNewVersion(db: DatabaseSync, version: string | null = runningAppVersion()): number[] {
  if (!version) { refreshQuarantineLow(db); return []; }
  const rows = st(db, "SELECT revoke_id AS id FROM memory_revoke_jobs WHERE state='quarantined'").all().map(row => ({ id: Number(row.id), stamp: quarantineStamp(db, Number(row.id)) })).filter(row => row.stamp !== version);
  for (const row of rows) if (row.stamp == null) writeQuarantineStamp(db, row.id, version);
  const ids = rows.filter(row => row.stamp != null && isNewerAppVersion(version, String(row.stamp))).map(row => Number(row.id));
  for (const id of ids) {
    st(db, "UPDATE memory_revoke_jobs SET state='active' WHERE revoke_id=? AND state='quarantined'").run(id);
    writeQuarantineStamp(db, id, version);
  }
  st(db, "DELETE FROM memory_scope_bindings WHERE id>=? AND id<? AND CAST(substr(id,?) AS INTEGER) NOT IN (SELECT revoke_id FROM memory_revoke_jobs WHERE state IN ('quarantined','active'))").run(QUARANTINE_STAMP, QUARANTINE_STAMP_END, QUARANTINE_STAMP.length + 1);
  refreshQuarantineLow(db);
  if (ids.length) bumpDenyGeneration(db);
  return ids;
}
/** Whether a start's pass (retryQuarantinedOnNewVersion) has anything to read or write: a quarantined job, a stamp or a stored mark (the
 * mark row sorts just below the stamp range, so one range covers both).
 * None of them: the pass would change nothing, so the start takes no write lock for it (nothing owed = no statement). One bounded read. */
export function quarantineStartOwed(db: DatabaseSync): boolean {
  return Boolean(st(db, "SELECT 1 FROM memory_revoke_jobs WHERE state='quarantined' UNION ALL SELECT 1 FROM memory_scope_bindings WHERE id>=?1 AND id<?2 LIMIT 1").get(QUARANTINE_LOW, QUARANTINE_STAMP_END));
}
/** How many revoke jobs are quarantined (the owner notice). One bounded read. */
export function quarantinedRevokeCount(db: DatabaseSync): number {
  return Number(st(db, "SELECT count(*) AS n FROM (SELECT 1 FROM memory_revoke_jobs WHERE state='quarantined' LIMIT 1000)").get()?.n ?? 0);
}
let jobFailures = 0;
/** Steps that threw and were charged to their job (the runner reads it to tell a job's failure from its own). */
export const revokeJobFailures = (): number => jobFailures;
/** q1024-orphanprobe: how many times this process deleted a revoke job row whose pending row still stood (a tidy or prune that left
 * one: the only way a pending row loses its job in this process). The runner's orphan look (memory-revocation.ts) is owed again exactly
 * when this moves; it is no longer run on every slice. `which`: the WHERE of the DELETE about to run, over memory_revoke_jobs j, with
 * the same arguments: one read, in the deleting transaction, of whether a row about to go has a pending row (two indexed point reads a
 * candidate row, first hit ends it). The DELETE itself runs unchanged through .run() (io-budget.ts counts and stamps a write by its
 * `changes`). Counted before the delete and before any COMMIT: a delete that fails or is rolled back costs one look for nothing, never
 * a missed one. A read that fails counts too (fail closed). */
let orphansMade = 0;
export const revokeOrphansMade = (): number => orphansMade;
const PENDING_STANDS = "(EXISTS (SELECT 1 FROM memory_deny_pending p WHERE p.revoke_id=j.revoke_id) OR EXISTS (SELECT 1 FROM memory_deny_pending_scope p WHERE p.revoke_id=j.revoke_id))";
export function noteRevokeJobRowsGoing(db: DatabaseSync, which: string, ...args: Array<string | number>): void {
  try { if (st(db, `SELECT 1 FROM memory_revoke_jobs j WHERE ${which} AND ${PENDING_STANDS} LIMIT 1`).get(...args)) orphansMade++; }
  catch { orphansMade++; }
}
const backedOff = (db: DatabaseSync, revokeId: number): boolean => { const held = jobBackoff.get(db)?.get(revokeId); return held !== undefined && Date.now() < held.until; };
/** When the earliest job now sitting out may run again (wall clock ms; Infinity: none sits out). The runner arms its deadline there. */
export function revokeBackoffDueMs(db: DatabaseSync): number {
  let due = Number.POSITIVE_INFINITY;
  const now = Date.now(), map = jobBackoff.get(db);
  if (map) for (const held of map.values()) if (held.until > now) due = Math.min(due, held.until);
  return due;
}
/** Test hook: forget every backoff of `db`. */
export function resetRevokeBackoff(db: DatabaseSync): void { jobBackoff.delete(db); }
function served(db: DatabaseSync, revokeId: number, run: () => Step): Step {
  try {
    const step = run();
    if (step === "progress") jobBackoff.get(db)?.delete(revokeId);
    else { const held = jobBackoff.get(db)?.get(revokeId); if (held) held.count = 0; }
    return step;
  } catch (error) {
    let map = jobBackoff.get(db);
    if (!map) jobBackoff.set(db, map = new Map());
    const prior = map.get(revokeId);
    const delay = Math.min(JOB_BACKOFF.capMs, prior ? prior.delay * 2 : JOB_BACKOFF.firstMs);
    map.set(revokeId, { until: Date.now() + delay, delay, count: (prior?.count ?? 0) + 1 });
    jobFailures++;
    throw error;
  }
}
/** Next frontier seq of a revoke (exact nodes are positive, oldest first). */
function nextSeq(db: DatabaseSync, revokeId: number): number {
  const last = st(db, "SELECT seq FROM memory_revoke_frontier WHERE revoke_id=? ORDER BY seq DESC LIMIT 1").get(revokeId)?.seq;
  return Math.max(0, Number(last ?? 0)) + 1;
}
export function enqueueNode(db: DatabaseSync, revokeId: number, node: FrontierNode): void {
  st(db, "INSERT INTO memory_revoke_frontier(revoke_id,seq,node) VALUES(?,?,?)").run(revokeId, nextSeq(db, revokeId), encodeNode(node));
}
function enqueueNodes(db: DatabaseSync, revokeId: number, nodes: readonly FrontierNode[]): void {
  if (!nodes.length) return;
  let seq = nextSeq(db, revokeId);
  const insert = st(db, "INSERT INTO memory_revoke_frontier(revoke_id,seq,node) VALUES(?,?,?)");
  for (const node of nodes) insert.run(revokeId, seq++, encodeNode(node));
}
/** The flow phase's queue lives in the same table at negative seqs (breadth first: the one nearest zero goes first). */
function pushFlow(db: DatabaseSync, revokeId: number, node: string, since: number): void {
  const first = st(db, "SELECT seq FROM memory_revoke_frontier WHERE revoke_id=? ORDER BY seq LIMIT 1").get(revokeId)?.seq;
  const seq = Math.min(0, Number(first ?? 0)) - 1;
  st(db, "INSERT INTO memory_revoke_frontier(revoke_id,seq,node) VALUES(?,?,?)").run(revokeId, seq, JSON.stringify({ node, since }));
}
/** One written slot per write scope (WARM C-R1): every memory_deny_pending row a transaction writes carries written_lsn = ONE lsn taken with
 * takeCommitLsn in that transaction, lazily, on its first row (the startedLsn pattern of inheritMarks). The writers of a transaction run
 * inside withWriteSlot; a call outside any scope takes a slot of its own (still an upper bound of the write, never lower). The slot is
 * taken in the row's own transaction, so a rollback removes both. */
const writeSlots = new WeakMap<DatabaseSync, { slot?: number }>();
export function withWriteSlot<T>(db: DatabaseSync, run: () => T): T {
  if (writeSlots.has(db)) return run();
  writeSlots.set(db, {});
  try { return run(); } finally { writeSlots.delete(db); }
}
/** A writer that has just taken its own commit slot in the scope's transaction shares it (commitRevoke): no second lsn. */
export function seedWriteSlot(db: DatabaseSync, slot: number): void {
  const scope = writeSlots.get(db);
  if (scope && scope.slot === undefined) scope.slot = slot;
}
/** The write scope's slot (taken on first use); inheritMarks shares it with its inherit slot, so one transaction takes one lsn. */
export function writeSlot(db: DatabaseSync): number {
  const scope = writeSlots.get(db);
  return scope ? scope.slot ??= takeCommitLsn(db) : takeCommitLsn(db);
}
/** A carried slot (WARM C-R3 fold carry): the source row's written_lsn (null = an older build's row, read as Infinity) and late flag. */
export interface PendingCarry { readonly slot: number | null; readonly late?: boolean; readonly origin?: number | null; readonly hold?: boolean }
/** WARM C-R3 SLOT IDEMPOTENCE [R2.2-A5]: an inheritance whose every edge row was already present (a duplicate write of an unchanged child,
 * carryOnto in lineage-write.ts) is NOT newly recorded exposure: a row that already covers the hold keeps its slot as it is, whatever the
 * ref's verdict, and a late attach is not re-raised. Set by inheritMarks for the length of one call. */
const reapplied = new WeakSet<DatabaseSync>();
export function withReapplied<T>(db: DatabaseSync, on: boolean, run: () => T): T {
  if (!on || reapplied.has(db)) return run();
  reapplied.add(db);
  try { return run(); } finally { reapplied.delete(db); }
}
/** The two results of a pending write, kept apart (WARM C-R3 [R2.2-A5]): `positional` = a row was inserted where no earlier row covered it
 * (today's boolean: seedFlow and the fold copy enqueue flow work on it only); `slotRaised` = a row's written_lsn or late_attach changed, or a
 * row was written beside a covering row only for its slot. A slot raise never enqueues work. */
export interface PendingWrite { readonly positional: boolean; readonly slotRaised: boolean }
/** Pending row for a thread or `scope:` node of a revoke, kept at the smallest since. True when it was new or moved earlier.
 * A thread row at or before the revoke's commit (started_lsn) holds only lines of turns begun before the commit (deny-read.ts
 * pendingWindows); a row after it (an inherit hold for a line derived after the commit) holds every line from its since. So an earlier row
 * covers a later one only on the same side of the commit: a post-commit hold is kept beside the revoke's own window, never folded into it. */
export function markPending(db: DatabaseSync, revokeId: number, node: string, since: number, carry?: PendingCarry): boolean {
  return markPendingRow(db, revokeId, node, since, carry).positional;
}
/** WARM C-R1/C-R3: a thread row carries written_lsn (one slot per write scope, or the carried one) and late_attach. A conflict on the
 * primary key keeps the GREATER slot (NULL counts as greatest, fail closed) and ORs late_attach. An earlier covering row swallows the new one
 * only when its slot is >= the new one (NULL = greatest) AND (the new row is not late OR the covering row is late); for a row at or before
 * the commit that is not late the slot never matters to a reader (its bound is the cap, deny-read.ts sessionBound), so today's cover holds.
 * The scope table keeps today's rule (no slot column, C-R1 [R2.1-4]). */
export function markPendingRow(db: DatabaseSync, revokeId: number, node: string, since: number, carry?: PendingCarry): PendingWrite {
  const job = st(db, "SELECT started_lsn,state FROM memory_revoke_jobs WHERE revoke_id=?").get(revokeId);
  const write = writePendingRow(db, revokeId, node, since, carry, job);
  // 1.0.23 scalefin2: a row written under an already quarantined job lowers the stored low-water mark in this transaction
  if (job?.state === "quarantined" && (write.positional || write.slotRaised)) coverQuarantinedRow(db, revokeId, node.startsWith("scope:"), since);
  return write;
}
function writePendingRow(db: DatabaseSync, revokeId: number, node: string, since: number, carry: PendingCarry | undefined, job: Record<string, unknown> | undefined): PendingWrite {
  const scope = node.startsWith("scope:");
  const table = scope ? "memory_deny_pending_scope" : "memory_deny_pending", column = scope ? "scope_id" : "thread_id";
  const key = scope ? node.slice("scope:".length) : node;
  const started = scope ? undefined : job?.started_lsn;
  const after = started !== undefined && started !== null && since > Number(started);
  const held = after
    ? st(db, `SELECT min(since_lsn) AS s FROM ${table} WHERE ${column}=? AND revoke_id=? AND since_lsn>?`).get(key, revokeId, Number(started))?.s
    : st(db, `SELECT min(since_lsn) AS s FROM ${table} WHERE ${column}=? AND revoke_id=?`).get(key, revokeId)?.s;
  const covered = held !== null && held !== undefined && Number(held) <= since;
  if (scope) {
    if (covered) return { positional: false, slotRaised: false };
    st(db, `INSERT OR IGNORE INTO ${table}(${column},since_lsn,revoke_id) VALUES(?,?,?)`).run(key, since, revokeId);
    return { positional: true, slotRaised: false };
  }
  const late = carry?.late === true || carry?.hold === true; // F2: a row is late iff late_attach = 1 OR late_hold = 1
  // a row at or before the commit that is not late reads the cap whatever its slot: an earlier row covers it as today, no slot is taken
  const slotMatters = after || late || started === undefined || started === null;
  if (covered && !slotMatters) return { positional: false, slotRaised: false };
  // C-R3 SLOT IDEMPOTENCE: a reapplied (not newly recorded) hold under a covering row leaves that row's slot as it is
  if (covered && reapplied.has(db)) return { positional: false, slotRaised: false };
  if (covered) {
    // the covering rows on this side of the commit with since <= the new since: the new row is swallowed only by one whose slot reaches it
    const slot = carry ? carry.slot : writeSlot(db);
    const cover = st(db, `SELECT 1 AS x FROM memory_deny_pending WHERE thread_id=? AND revoke_id=? AND since_lsn<=?${after ? " AND since_lsn>?" : ""} AND (written_lsn IS NULL OR (? IS NOT NULL AND written_lsn>=?)) AND (late_attach=1 OR late_hold=1 OR ?=0) LIMIT 1`)
      .get(...(after ? [key, revokeId, since, Number(started)] : [key, revokeId, since]), slot, slot, late ? 1 : 0);
    // F2: an origin write is never swallowed, so its origin_lsn merges (max of non-NULL) at its own key
    if (cover && (carry?.origin === undefined || carry.origin === null)) return { positional: false, slotRaised: false };
    return { positional: false, slotRaised: upsertPending(db, key, since, revokeId, slot, carry) };
  }
  const slot = carry ? carry.slot : writeSlot(db);
  upsertPending(db, key, since, revokeId, slot, carry);
  return { positional: true, slotRaised: true };
}
/** INSERT, or on the primary key merge each column independently (WARM r3.5 F2): written_lsn = the greater (NULL greatest), late_attach =
 * OR, origin_lsn = max of non-NULL, late_hold = OR. A closure write (hold) sets only late_hold and written_lsn and never clears or changes
 * late_attach / origin_lsn. True when the row was written or changed. */
function upsertPending(db: DatabaseSync, key: string, since: number, revokeId: number, slot: number | null, carry?: PendingCarry): boolean {
  const late = carry?.late === true ? 1 : 0, hold = carry?.hold === true ? 1 : 0;
  const origin = late && carry?.origin !== undefined ? carry.origin : null;
  const before = totalChanges(db);
  st(db, `INSERT INTO memory_deny_pending(thread_id,since_lsn,revoke_id,written_lsn,late_attach,origin_lsn,late_hold) VALUES(?,?,?,?,?,?,?)
    ON CONFLICT(thread_id,since_lsn,revoke_id) DO UPDATE SET
      written_lsn=CASE WHEN memory_deny_pending.written_lsn IS NULL OR excluded.written_lsn IS NULL THEN NULL ELSE max(memory_deny_pending.written_lsn,excluded.written_lsn) END,
      late_attach=max(memory_deny_pending.late_attach,excluded.late_attach),
      origin_lsn=CASE WHEN memory_deny_pending.origin_lsn IS NULL THEN excluded.origin_lsn WHEN excluded.origin_lsn IS NULL THEN memory_deny_pending.origin_lsn ELSE max(memory_deny_pending.origin_lsn,excluded.origin_lsn) END,
      late_hold=max(memory_deny_pending.late_hold,excluded.late_hold)
    WHERE (memory_deny_pending.written_lsn IS NOT NULL AND (excluded.written_lsn IS NULL OR excluded.written_lsn>memory_deny_pending.written_lsn))
      OR memory_deny_pending.late_attach<excluded.late_attach OR memory_deny_pending.late_hold<excluded.late_hold
      OR (excluded.origin_lsn IS NOT NULL AND (memory_deny_pending.origin_lsn IS NULL OR excluded.origin_lsn>memory_deny_pending.origin_lsn))`).run(key, since, revokeId, slot, late, origin, hold);
  return totalChanges(db) > before;
}
/** Seeds the flow closure at a thread or `scope:` node (commit and inheritance). */
export function seedFlow(db: DatabaseSync, revokeId: number, node: string, since: number, carry?: PendingCarry): void {
  if (markPending(db, revokeId, node, since, carry)) pushFlow(db, revokeId, node, since);
}
/** A stored line's position: lsn, generated (it has a turn_lsn) and turn_lsn; undefined when it has no lineage row. */
export function lineOf(db: DatabaseSync, threadId: string, messageId: string): { lsn: number; generated: number; turn_lsn: number | null } | undefined {
  const no = threadNo(db, threadId);
  if (no === null) return undefined;
  const row = st(db, "SELECT lsn,turn_lsn FROM memory_line_lineage WHERE thread_no=? AND message_id=?").get(no, messageId);
  return row ? { lsn: Number(row.lsn), generated: row.turn_lsn === null ? 0 : 1, turn_lsn: row.turn_lsn === null ? null : Number(row.turn_lsn) } : undefined;
}

/** deny_range(T, from, until, R), merging a thread's rows into one sticky row (never undone) once it holds DENY_RANGE_COALESCE of them:
 * withholds more, never less (DESIGN-WRITETIME 1, coalescing). Only audience-only rows (memory_revoke_audience) merge, into revoke
 * AUDIENCE_COALESCED, so a content reader never inherits them; content-class rows stay as written (DESIGN-S2REST-1026 FWD). */
/** The reason suffix of a range row written with a proven `until` (revoke-commit.ts): the marker reads the bound back from the row. */
export const BOUNDED_RANGE = ":until";
/** The reason prefix of a row a merge left beside its merged row (rule L below): base deleted that row, so the 64-row trigger does not count
 * it until a write puts it back, as base's insert would (ASTRA r6 pass 2: counted, the next merge fired earlier than base's). */
export const KEPT_RANGE = "kept:";
/** Returns the until the row keeps: a root writing the range's copies (revoke-commit.ts writeCopies) hides them under that same bound. */
export function writeRange(db: DatabaseSync, revokeId: number, threadId: string, from: number, until: number, reason: string): number {
  // a proven bound is never widened by another root of the same revoke at the same line (the U2 seed commits a forgotten line's tombstone and its
  // deleted source as two roots of one owner action)
  if (!reason.endsWith(BOUNDED_RANGE)) {
    const held = st(db, "SELECT reason,until_turn_lsn FROM memory_deny_range WHERE thread_id=? AND from_lsn=? AND revoke_id=?").get(threadId, from, revokeId);
    if (held && String(held.reason).endsWith(BOUNDED_RANGE)) { restoreKept(db, revokeId, threadId, from, Number(held.until_turn_lsn), String(held.reason)); return Number(held.until_turn_lsn); }
    // monotone (DELETION-DRAIN-V2 2.4): a second pop of the same node (a resume, a node re-entered through a carry) never lowers a stored
    // cap, so a row written under the larger of two caps keeps withholding what it did
    if (held) until = Math.max(until, Number(held.until_turn_lsn));
  }
  st(db, "INSERT OR REPLACE INTO memory_deny_range(thread_id,from_lsn,until_turn_lsn,revoke_id,reason) VALUES(?,?,?,?,?)").run(threadId, from, until, revokeId, reason);
  coalesceRanges(db, threadId);
  return until;
}
/** Writer 3's raise of a held row (revoke-commit.ts mark): until = max(until, W), reason kept. False when (T, a, R) has no row. */
export function raiseRange(db: DatabaseSync, revokeId: number, threadId: string, from: number, until: number): boolean {
  const held = st(db, "SELECT reason,until_turn_lsn FROM memory_deny_range WHERE thread_id=? AND from_lsn=? AND revoke_id=?").get(threadId, from, revokeId);
  if (!held) return false;
  restoreKept(db, revokeId, threadId, from, Math.max(until, Number(held.until_turn_lsn)), String(held.reason));
  return true;
}
/** A write that keeps a held row (until raised or not): a KEPT_RANGE row is one base had deleted, where this write inserts, so it counts again. */
function restoreKept(db: DatabaseSync, revokeId: number, threadId: string, from: number, until: number, reason: string): void {
  const kept = reason.startsWith(KEPT_RANGE);
  st(db, "UPDATE memory_deny_range SET until_turn_lsn=?,reason=? WHERE thread_id=? AND from_lsn=? AND revoke_id=? AND (until_turn_lsn<? OR reason<>?)")
    .run(until, kept ? reason.slice(KEPT_RANGE.length) : reason, threadId, from, revokeId, until, kept ? reason.slice(KEPT_RANGE.length) : reason);
  if (kept) coalesceRanges(db, threadId);
}
function coalesceRanges(db: DatabaseSync, threadId: string): void {
  // A mark the kept-chat repair moved under AUDIENCE_COALESCED binds the bots of a room (deleted-chat-reply.ts), an ordinary audience row does
  // not: a moved row never merges, keeps its own span and does not count for the merge. Every ordinary audience row does, also one that starts
  // on a moved row's line; the merged row goes under an audience-only revoke of its own (apartRevoke) when a moved row holds its key.
  const n = Number(st(db, `SELECT count(*) AS n FROM (SELECT 1 FROM memory_deny_range WHERE thread_id=? AND substr(reason,1,${KEPT_RANGE.length})<>'${KEPT_RANGE}' AND NOT (${MOVED_MARK}) LIMIT ?)`).get(threadId, DENY_RANGE_COALESCE + 1)?.n);
  if (n < DENY_RANGE_COALESCE) return;
  const AUD = `((revoke_id=${AUDIENCE_COALESCED} OR revoke_id IN (SELECT revoke_id FROM memory_revoke_audience)) AND NOT (${MOVED_MARK}))`;
  // q1026-revokestorm M12 F-LATEMERGE (DESIGN-REVOKEWALK-1026 rule L): a running job's late row (until above its cap: a Writer 3 attach,
  // revoke-commit.ts mark) is read again when its line pops (rangeNode lateFloor / memberFloor). Merged away first, the pop returned as
  // walked and a session born in (cap, W) stayed shown. Such rows stay beside the merged row, which is still computed over all rows.
  // A member folded into a running bulk keeps its late row by its OWN job row: it stays in state 'folded' (revoke-fold.ts stage "holds")
  // with its own started_lsn until the bulk's tidy, which runs only on an empty frontier, so the bulk's pop reads it (W-R11).
  const KEEP = `EXISTS (SELECT 1 FROM memory_revoke_jobs j WHERE j.revoke_id=memory_deny_range.revoke_id AND j.state<>'done' AND memory_deny_range.until_turn_lsn>j.started_lsn)`;
  // DESIGN-S2REST-1026 FWD (MAIN-RULING :20714 (d)): content-class rows never merge. A forget's range keeps its own from, until and cause, so a
  // later forget in a long chat no longer hides the replies between two forgets; the reader's RANGE_READ_LIMIT (deny-read.ts) is the bound.
  // Audience-only rows still fold into AUDIENCE_COALESCED, which no content reader reads.
  for (const [cls, id, reason2] of [[AUD, AUDIENCE_COALESCED, COALESCED_AUDIENCE]] as const) {
    chargeReleaseWork();
    const all = st(db, `SELECT count(*) AS n,min(from_lsn) AS f,max(until_turn_lsn) AS u FROM memory_deny_range WHERE thread_id=? AND ${cls}`).get(threadId)!;
    if (!Number(all.n)) continue;
    const moved = st(db, `SELECT 1 AS x FROM memory_deny_range WHERE thread_id=? AND from_lsn=? AND ${MOVED_MARK}`).get(threadId, Number(all.f));
    st(db, `DELETE FROM memory_deny_range WHERE thread_id=? AND ${cls} AND NOT ${KEEP}`).run(threadId);
    st(db, `UPDATE memory_deny_range SET reason='${KEPT_RANGE}'||reason WHERE thread_id=? AND ${cls} AND substr(reason,1,${KEPT_RANGE.length})<>'${KEPT_RANGE}'`).run(threadId);
    st(db, "INSERT INTO memory_deny_range(thread_id,from_lsn,until_turn_lsn,revoke_id,reason) VALUES(?,?,?,?,?)").run(threadId, Number(all.f), Number(all.u), moved ? apartRevoke(db) : id, reason2);
  }
}
/** The audience-only revoke, done, that holds the merged audience rows a moved row took the key of. One per file, made on first use. */
const APART_ROOT = JSON.stringify({ kind: "bulk", cause: "merged-audience-apart" });
export function apartRevoke(db: DatabaseSync): number {
  const held = st(db, "SELECT revoke_id AS r FROM memory_revoke_jobs WHERE kind='bulk' AND root=? LIMIT 1").get(APART_ROOT);
  if (held) return Number(held.r);
  const R = Number(db.prepare("SELECT coalesce(max(revoke_id),0)+1 AS r FROM memory_revoke_jobs").get()!.r);
  db.prepare("INSERT INTO memory_revoke_jobs(revoke_id,kind,root,root_lsn,started_lsn,phase,cursor,state) SELECT ?,'bulk',?,next-1,next-1,'done','','done' FROM memory_lsn WHERE id=1").run(R, APART_ROOT);
  db.prepare("INSERT OR IGNORE INTO memory_revoke_audience(revoke_id) VALUES(?)").run(R);
  return R;
}
export function writeLine(db: DatabaseSync, revokeId: number, threadId: string, lsn: number, reason: string): void {
  st(db, "INSERT OR IGNORE INTO memory_deny_point(thread_id,lsn,revoke_id,mark_lsn,reason) VALUES(?,?,?,?,?)").run(threadId, lsn, revokeId, currentLsn(db), reason);
}
export function writeMemory(db: DatabaseSync, revokeId: number, kind: MemoryRefKind, id: string, version: number): void {
  st(db, "INSERT OR IGNORE INTO memory_deny_object(kind,id,version,revoke_id) VALUES(?,?,?,?)").run(kind, id, Math.max(0, version), revokeId);
}
export function writeSession(db: DatabaseSync, revokeId: number, threadId: string, driverInstance: string, nativeSession: string): void {
  st(db, "INSERT OR IGNORE INTO memory_deny_session(thread_id,driver_instance,native_session,revoke_id) VALUES(?,?,?,?)").run(threadId, driverInstance, nativeSession, revokeId);
}
/** A record node's version: a soft node (a root that withdraws what was shown but leaves the record readable) is stored as -(v+1). */
export const softVersion = (version: number) => -(Math.max(0, version) + 1);
/** A visit key's reached row; an audience job writes its cover row with it (DRAIN-104 2.1: the same statement pair). */
const visit = (db: DatabaseSync, revokeId: number, key: string): boolean => {
  const fresh = Number(st(db, "INSERT OR IGNORE INTO memory_revoke_reached(revoke_id,thread_id,from_lsn) VALUES(?,?,0)").run(revokeId, key).changes) > 0;
  if (fresh && cover && cover.job === revokeId) writeCover(db, cover, key, 0, cover.cap);
  return fresh;
};
/** Holds keep the revoke's pending rows while a bookkeeping job (memory-revocation.ts) still has work readers depend on. */
export const HOLD_PREFIX = "hold:";
/** D3 late-child rescan (MAIN-RULING 2026-11-26T22:27:29Z, 2026-11-27T01:12:43Z): a child written while a parent sits in this revoke's open
 * window and has no mark yet is noted at its write (revoke-commit.ts inheritMarks, ONE `late:` row of memory_revoke_reached under
 * LATE_REVOKE, removed once no revoke is in flight). At its hold step, once every mark of the walk is written, the background job looks the
 * noted children's parents up again and marks those now denied (their nodes re-enter the walk). Nothing of this runs on a turn. */
export const LATE_PREFIX = "late:";
/** A late note, stored once under this reserved id however many revokes hold the child (`late:<head lsn>:<count>:<hash>:<json>`, write order).
 * Defined in late-revoke.ts (no imports): memory-revocation.ts reads it in a module-level SQL string, inside this module's import cycle. */
export { LATE_REVOKE };
export type LateRescan = (db: DatabaseSync, revokeId: number, limit: number, after: string, stop?: () => boolean) => { spent: number; after: string };
/** Set by revoke-commit.ts (the lookups are the writers' own), as setFlipDrain is, and for the same reason a `var` with no initializer: the
 * set can land while this module is still being evaluated (a process entering revoke-marker.ts or revoke-budget.ts first). */
// eslint-disable-next-line no-var
var lateRescan: LateRescan | undefined;
export function setLateRescan(rescan: LateRescan): void { lateRescan = rescan; }
/** D3: whether revoke R's hold step still has late work: a note past its cursor, or (R the last revoke in flight) notes to remove. */
function lateWorkLeft(db: DatabaseSync, R: number, after: string): boolean {
  if (st(db, "SELECT 1 AS x FROM memory_revoke_reached WHERE revoke_id=? AND thread_id>? AND thread_id>=? AND thread_id<? LIMIT 1").get(LATE_REVOKE, after, LATE_PREFIX, "late;")) return true;
  if (!st(db, "SELECT 1 AS x FROM memory_revoke_reached WHERE revoke_id=? AND thread_id>=? AND thread_id<? LIMIT 1").get(LATE_REVOKE, LATE_PREFIX, "late;")) return false;
  return !st(db, "SELECT 1 AS x FROM memory_revoke_jobs WHERE state IN ('active','seeding') AND revoke_id<>? LIMIT 1").get(R);
}
/** Tests only: `on` false leaves the noted children unread, as before D3; `judged` counts the notes a job looked up. */
export const LATE_RESCAN = { on: true, judged: 0 };
export function holdRevoke(db: DatabaseSync, revokeId: number, bookkeepingJobId: string): void {
  if (revokeId > 0 && hasWritetime(db)) revokeId = resolveRevoke(db, revokeId);
  if (revokeId > 0 && hasWritetime(db)) st(db, "INSERT OR IGNORE INTO memory_revoke_reached(revoke_id,thread_id,from_lsn) VALUES(?,?,0)").run(revokeId, `${HOLD_PREFIX}${bookkeepingJobId}`);
}
export function releaseHold(db: DatabaseSync, revokeId: number, bookkeepingJobId: string): void {
  if (revokeId > 0 && hasWritetime(db)) revokeId = resolveRevoke(db, revokeId);
  if (revokeId > 0 && hasWritetime(db)) st(db, "DELETE FROM memory_revoke_reached WHERE revoke_id=? AND thread_id=?").run(revokeId, `${HOLD_PREFIX}${bookkeepingJobId}`);
}
/** The receipts a bookkeeping job flipped for a revoke: their refs rows are gone with the flip (schema v8 triggers), so the marker could
 * not find them again by what they cite; they enter its frontier here. */
export function enqueueReceipts(db: DatabaseSync, revokeId: number, bundleIds: readonly string[]): void {
  if (!(revokeId > 0) || !bundleIds.length || !hasWritetime(db)) return;
  revokeId = resolveRevoke(db, revokeId);
  const job = st(db, "SELECT state FROM memory_revoke_jobs WHERE revoke_id=?").get(revokeId);
  if (!job || job.state === "undoing" || job.state === "undone") return;
  enqueueNodes(db, revokeId, bundleIds.map(bundleId => ({ kind: "receipt" as const, bundleId })));
  if (job.state === "done") st(db, "UPDATE memory_revoke_jobs SET phase='mark',state='active' WHERE revoke_id=?").run(revokeId);
  else st(db, "UPDATE memory_revoke_jobs SET phase=CASE WHEN phase IN ('hold','tidy') THEN 'mark' ELSE phase END WHERE revoke_id=?").run(revokeId);
}

type Cursor = Record<string, any>;
type Step = "progress" | "wait" | "late";
type LateBuild = (db: DatabaseSync, rows: number) => boolean;
const lateReady = (db: DatabaseSync, name: "evidence" | "origins") => {
  try { return Number(st(db, "SELECT ready FROM memory_late_build WHERE name=?").get(name)?.ready) === 1; } catch { return false; }
};

// ---- flow
const flowLast = new WeakMap<DatabaseSync, boolean>();
/** Whether this file holds memory_thread_flow_last (v13): kept per handle once seen (a migration may add it later on this connection). */
function hasFlowLast(db: DatabaseSync): boolean {
  if (flowLast.get(db)) return true;
  const has = hasTable(db, "memory_thread_flow_last");
  if (has) flowLast.set(db, true);
  return has;
}
function flowStep(db: DatabaseSync, job: JobRow, c: Cursor, budget: Budget): boolean {
  const head = st(db, "SELECT seq,node FROM memory_revoke_frontier WHERE revoke_id=? AND seq<0 ORDER BY seq DESC LIMIT 1").get(job.revoke_id);
  spend(budget, 1);
  if (!head) return true;
  let item: { node: string; since: number };
  try { item = JSON.parse(String(head.node)); } catch { throw new Error("MEMORY_REVOKE_NODE_UNREADABLE"); }
  if (typeof item?.node !== "string" || !Number.isSafeInteger(item.since)) throw new Error("MEMORY_REVOKE_NODE_UNREADABLE");
  const n = page(budget);
  const after = c.f === Number(head.seq) ? String(c.after ?? "") : "";
  const edges = hasFlowLast(db)
    ? st(db, "SELECT f.to_thread,f.first_lsn,l.last_lsn FROM memory_thread_flow f LEFT JOIN memory_thread_flow_last l ON l.from_thread=f.from_thread AND l.to_thread=f.to_thread WHERE f.from_thread=? AND f.to_thread>? ORDER BY f.to_thread LIMIT ?").all(item.node, after, n)
    : st(db, "SELECT to_thread,first_lsn,NULL AS last_lsn FROM memory_thread_flow WHERE from_thread=? AND to_thread>? ORDER BY to_thread LIMIT ?").all(item.node, after, n);
  for (const edge of edges) {
    chargeReleaseWork();
    // murage#18 a (REVOKE-NARROW-18-107 r2): an edge whose last flow was stamped strictly below since(X) never carried anything X holds
    // from since on (that content flows only at a counter above its own lsn); a later flow over it holds its child at write (inheritMarks /
    // inheritEdge). No stamp = unknown = followed; scope -> scope edges (scope moves, U1m) have no inherit site and are always followed.
    if (edge.last_lsn !== null && edge.last_lsn !== undefined && Number(edge.last_lsn) < item.since && !(item.node.startsWith("scope:") && String(edge.to_thread).startsWith("scope:"))) continue;
    seedFlow(db, job.revoke_id, String(edge.to_thread), Math.max(Number(edge.first_lsn), item.since));
  }
  spend(budget, edges.length);
  if (edges.length === n) { c.f = Number(head.seq); c.after = String(edges[edges.length - 1]!.to_thread); return false; }
  st(db, "DELETE FROM memory_revoke_frontier WHERE revoke_id=? AND seq=?").run(job.revoke_id, Number(head.seq));
  delete c.f; delete c.after;
  return false;
}

// ---- mark
type Handler = (db: DatabaseSync, job: JobRow, node: any, c: Cursor, budget: Budget) => boolean | "late";
const reasonOf = (job: JobRow) => { try { return String(JSON.parse(job.root)?.cause ?? job.kind); } catch { return job.kind; } };
function rootOf(job: JobRow): Record<string, any> { try { return JSON.parse(job.root) ?? {}; } catch { return {}; } }
/** The cap of the walk's permanent marks (rangeNode's ranges, the session stage): the job's started_lsn. A fold bulk (revoke-fold.ts) caps
 * them at its cohort's hi instead, the largest of its members' own caps (1.0.3 FOLD-MEMBER-CAP): no turn position lies in [lo, hi) (F1.1),
 * so for every turn hi is each member's own cap, and a clean turn begun after the members' commits is not denied by the slot the fold
 * activated at. Its pending windows keep started_lsn (read "checking" as before). A fold bulk back from 1.0.2 (root.reupgraded, set by
 * schema.ts activateRevokesAtUpgrade) caps at started_lsn again: 1.0.2 ran turns above hi. */
function walkCap(job: JobRow): number {
  const started = Number(job.started_lsn);
  if (job.kind !== "bulk") return started;
  const root = rootOf(job), hi = Number(root.cohort?.hi);
  return root.cause === "fold" && !root.reupgraded && Number.isSafeInteger(hi) ? Math.min(started, hi) : started;
}

// ---- audience cover (DRAIN-104 r6, sections 1 and 2)
// An audience-only job (a memory_revoke_audience row: fold, drain and audience inherit bulks) records as it walks what it walked and under
// which cap: one cover row per visit key and per range entry, under the reserved id COVER_REVOKE in memory_revoke_reached (no schema
// change; 1.0.3 and 1.0.2 read that table only by a job's own id). A row counts once its job's frontier is empty (phase hold, tidy or done,
// or its row gone and not a folded member). Another audience job whose walk cap is at or below a counting row's cap skips the node at its
// pop instead of walking it: every mark it would write there is one the coverer wrote (cap-free facts under the coverer's id, cap-bound
// facts monotone in the cap), and audience readers withhold on any audience row. Exceptions handled exactly: a covered source still hands
// the job its own line (2.4), and a covered range runs a point pass over the carries the coverer's walk did not have to follow (section 1).
/** Tests only (the per-job baseline of the differential tests, as REVOKE_FOLD): false walks every job as 1.0.3 did, in revoke id order. */
/** `enqueueSkip` (tests only): false enqueues covered visit children too, so their pops skip them (T12: enqueue-skipped iff pop-skipped). */
export const REVOKE_COVER = { enabled: true, enqueueSkip: true };
/** SELF-OVERLOAD-105 item 1 (deletion cover): a conversation deletion (a content revoke of kind thread, cause delete-conversation) joins the
 * cover beside the audience-only jobs. Its marks are content marks, read by every reader, so a deletion covers audience followers too; an
 * audience coverer's marks bind audience readers only, so a deletion never skips under one (coverValid's class rule). A deletion is never
 * undone (foldRefusesUndo), as an audience job is not. Tests and the bench: false keeps 1.0.4's per-job walk of every deletion. */
export const DELETION_COVER = { enabled: true };
const DELETION_CAUSE = "delete-conversation";
/** The reserved reached-row id under which every finished deletion keeps its id (thread_id `deletion:<id>`): undo stays refused after the
 * job row is pruned. Never cleaned (one row per deletion); 1.0.4 reads memory_revoke_reached by a job's own id only. */
export const DELETION_DONE_REVOKE = -7;
const DELETION_DONE_PREFIX = "deletion:";
function noteDeletionDone(db: DatabaseSync, job: JobRow): void {
  if (isDeletionJob(job)) st(db, `INSERT OR IGNORE INTO memory_revoke_reached(revoke_id,thread_id,from_lsn) VALUES(${DELETION_DONE_REVOKE},?,0)`).run(`${DELETION_DONE_PREFIX}${job.revoke_id}`);
}
/** Whether a job is a conversation deletion (coverable content). */
export function isDeletionJob(job: { kind: string; root: string }): boolean {
  if (!DELETION_COVER.enabled || job.kind !== "thread") return false;
  try { return JSON.parse(job.root)?.cause === DELETION_CAUSE; } catch { return false; }
}
/** The SQL predicate of the coverable class (audience-only jobs, and deletions while the knob is on). */
const coverableIn = (): string => DELETION_COVER.enabled
  ? `(revoke_id IN (SELECT revoke_id FROM memory_revoke_audience) OR (kind='thread' AND json_valid(root) AND json_extract(root,'$.cause')='${DELETION_CAUSE}'))`
  : "revoke_id IN (SELECT revoke_id FROM memory_revoke_audience)";
/** What the cover did, for tests (DRAIN-104 section 6: every D test asserts the mechanism fired). Only ever added to. handlerRuns: pops whose
 * handler walked (uncovered, or partly covered); cheapRuns: pops whose handler ran without walking (a line, a session, the own-walk skip, an
 * own visit); skips: covered pops. */
export const COVER_PROBE = { skips: 0, enqueueSkips: 0, pointPasses: 0, partial: 0, sourceLines: 0, handlerRuns: 0, cheapRuns: 0, waits: 0, coverRows: 0, cleanups: 0 };
/** Tests only: with `on`, the job ids whose cover rows granted each skip, the kinds of the enqueues skipped, and every job a walker slice served. */
export const COVER_TRACE = { on: false, coverers: [] as number[], enqueueKinds: [] as string[], served: [] as Array<{ job: number; cls: "undo" | "content" | "walker" | "others" }> };
export function resetCoverProbe(): void {
  for (const key of Object.keys(COVER_PROBE) as Array<keyof typeof COVER_PROBE>) COVER_PROBE[key] = 0;
  COVER_TRACE.coverers.length = 0; COVER_TRACE.enqueueKinds.length = 0; COVER_TRACE.served.length = 0;
}
/** `content`: the job's marks are content marks (a deletion); it may skip only under a content coverer. */
type CoverCtx = { job: number; cap: number; coverOnly: boolean; content: boolean; valid: Map<number, boolean> };
/** The cover context of the job whose handler is running (set by markStep around the handler; the walk is synchronous). */
let cover: CoverCtx | null = null;
const COVER_KEY_MAX = 9999, LSN_BIAS = 2n ** 53n, JOB_DIGITS = 10;
/** The order-preserving fixed-width code of a signed lsn (FIRST_LSN .. UNKNOWN_LSN): 17 digits. */
export const coverLsn = (lsn: number): string => (BigInt(lsn) + LSN_BIAS).toString().padStart(17, "0");
/** A reached key's length-prefixed form (null: longer than COVER_KEY_MAX, no cover row; such a key is walked). No separator: a thread id may
 * begin with \u0001 (objectCarryThread), so only lengths and fixed widths keep two keys apart. */
const coverPrefix = (key: string): string | null => key.length > COVER_KEY_MAX ? null : `${String(key.length).padStart(4, "0")}${key}`;
/** A cover row's thread_id: <len><key><from><job> (DRAIN-104 2.1). null when the key or the job id does not fit. */
export function coverKey(key: string, from: number, job: number): string | null {
  const prefix = coverPrefix(key);
  if (prefix === null || !Number.isSafeInteger(from) || !(job > 0) || String(job).length > JOB_DIGITS) return null;
  return `${prefix}${coverLsn(from)}${String(job).padStart(JOB_DIGITS, "0")}`;
}
/** The from lsn and job id a cover row's thread_id holds after the prefix of its key. */
function coverParts(thread: string, prefixLength: number): { from: number; job: number } {
  return { from: Number(BigInt(thread.slice(prefixLength, prefixLength + 17)) - LSN_BIAS), job: Number(thread.slice(prefixLength + 17)) };
}
function writeCover(db: DatabaseSync, ctx: CoverCtx, key: string, from: number, cap: number): void {
  const thread = coverKey(key, from, ctx.job);
  if (thread === null) return;
  if (Number(st(db, `INSERT OR IGNORE INTO memory_revoke_reached(revoke_id,thread_id,from_lsn) VALUES(${COVER_REVOKE},?,?)`).run(thread, cap).changes) > 0) COVER_PROBE.coverRows++;
}
/** Whether a cover row of job `job` counts (2.1): its job row is absent and it is not a folded member, or its job is active or done in
 * phase hold, tidy or done (its frontier is empty: every visit its rows describe has its whole fan-out written). A folded member's rows
 * never count on their own (the map seek). One or two seeks, kept for the slice. */
function coverValid(db: DatabaseSync, ctx: CoverCtx, job: number): boolean {
  const known = ctx.valid.get(job);
  if (known !== undefined) return known;
  let ok: boolean;
  if (job === ctx.job || (hasFoldMap(db) && st(db, "SELECT 1 AS x FROM memory_revoke_fold WHERE old_id=?").get(job))) ok = false;
  // the class rule (SELF-OVERLOAD-105 item 1, F1): a content job's readers do not read audience-only marks, so an audience coverer's rows
  // never stand in for a deletion's walk; a deletion's rows (content marks) stand in for either class
  else if (ctx.content && isAudience(db, job)) ok = false;
  else {
    const row = st(db, "SELECT state,phase FROM memory_revoke_jobs WHERE revoke_id=?").get(job);
    ok = !row || ((row.state === "active" || row.state === "done") && (row.phase === "hold" || row.phase === "tidy" || row.phase === "done"));
  }
  ctx.valid.set(job, ok);
  return ok;
}
/** Every cover row of a reached key, in `from` order (a primary-key range: a few rows, one per job that entered the key). `visitOnly`:
 * only the visit rows (from 0). Valid or not. */
export function coverRows(db: DatabaseSync, key: string, visitOnly = false): Array<{ from: number; job: number; cap: number }> {
  const prefix = coverPrefix(key);
  if (prefix === null) return [];
  const zero = coverLsn(0);
  const [lo, hi] = visitOnly ? [`${prefix}${zero}${"0".repeat(JOB_DIGITS)}`, `${prefix}${zero}${"9".repeat(JOB_DIGITS)}`]
    : [`${prefix}${"0".repeat(17 + JOB_DIGITS)}`, `${prefix}${"9".repeat(17 + JOB_DIGITS)}`];
  return st(db, `SELECT thread_id AS k,from_lsn AS cap FROM memory_revoke_reached WHERE revoke_id=${COVER_REVOKE} AND thread_id BETWEEN ? AND ? ORDER BY thread_id`)
    .all(lo, hi).map(row => ({ ...coverParts(String(row.k), prefix.length), cap: Number(row.cap) }));
}
/** The job whose valid cover row of the visit key has a cap at or above the job's own (undefined: not covered). */
function visitCovered(db: DatabaseSync, ctx: CoverCtx, key: string): number | undefined {
  for (const row of coverRows(db, key, true)) if (row.cap >= ctx.cap && coverValid(db, ctx, row.job)) return row.job;
  return undefined;
}
/** The smallest `from` of a valid cover row of thread T with a cap at or above the job's own, with its job (undefined: none). */
function rangeCover(db: DatabaseSync, ctx: CoverCtx, threadId: string): { from: number; job: number } | undefined {
  for (const row of coverRows(db, threadId)) if (row.cap >= ctx.cap && coverValid(db, ctx, row.job)) return row;
  return undefined;
}
/** A visit node's reached key (the key its handler's visit writes). */
function visitKey(node: FrontierNode): string | null {
  switch (node.kind) {
    case "source": return `s:${node.id}`;
    case "record": { const soft = node.version < 0; return `r:${soft ? "~" : ""}${node.id}:${soft ? -node.version - 1 : node.version}`; }
    case "receipt": return `b:${node.bundleId}`;
    case "scope": return `S:${node.scopeId}`;
    case "object": return `o:${node.objectKind}:${node.id}`;
    default: return null;
  }
}
/** The walk's enqueue (2.4, Enqueue): a record, object, receipt or scope child of a walking audience job is not enqueued when a counting
 * cover row holds it (its pop would skip it). Sources are always enqueued (their pop decides: a covered source still hands the job its
 * line); range and line children always (the pop decides, so a covered range's point pass is never lost). Only the walk's own enqueues come
 * here: inheritance and commits enqueue as before. */
function enq(db: DatabaseSync, revokeId: number, node: FrontierNode): void {
  const key = visitKey(node);
  // q1026-revokestorm: a child this job has already walked is not enqueued. Its pop would only find its visit row (the handler's visit is
  // not fresh) and return: a frontier insert, a pop and a delete for nothing. Every record enqueued the shared object:record:* (and every
  // source object:source:*) again, a third of the 2.0M pops of the owner's idle walk (MAIN-RULING n4:19548 (2), trace in the lane dir).
  if (key !== null && st(db, "SELECT 1 AS x FROM memory_revoke_reached WHERE revoke_id=? AND thread_id=?").get(revokeId, key)) return;
  if (cover && cover.job === revokeId && (node.kind === "record" || node.kind === "object" || node.kind === "receipt" || node.kind === "scope")) {
    const by = key !== null && REVOKE_COVER.enqueueSkip ? visitCovered(db, cover, key) : undefined;
    if (by !== undefined) { COVER_PROBE.enqueueSkips++; if (COVER_TRACE.on) { COVER_TRACE.coverers.push(by); COVER_TRACE.enqueueKinds.push(node.kind); } return; }
  }
  enqueueNode(db, revokeId, node);
}
const isAudience = (db: DatabaseSync, revokeId: number) => Boolean(st(db, "SELECT 1 AS x FROM memory_revoke_audience WHERE revoke_id=?").get(revokeId));
/** The pop's decision for an audience job (2.4): "skip" (covered: the frontier row goes, nothing else is written but a covered source's
 * line), "run" (the handler runs; a covered range runs its point pass, a partly covered one its bounded walk), "wait" (a coverOnly slice
 * meets an uncovered head: the slice ends before the handler runs, 2.6). Taken once per node; a node already started resumes as it began. */
function coverPop(db: DatabaseSync, job: JobRow, node: FrontierNode, c: Cursor, ctx: CoverCtx): "skip" | "run" | "wait" {
  if (c.stage !== undefined || c.cv !== undefined) return ctx.coverOnly && c.cv !== "point" && c.cv !== "own" ? "wait" : "run";
  const R = job.revoke_id;
  if (node.kind === "line" || node.kind === "session") { c.cv = "own"; return "run"; } // never skipped: one INSERT OR IGNORE and an enqueue
  if (node.kind === "range") {
    const T = node.threadId, a = node.fromLsn;
    const bound = st(db, "SELECT reason AS why FROM memory_deny_range WHERE thread_id=? AND from_lsn=? AND revoke_id=?").get(T, a, R);
    if (bound && String(bound.why).endsWith(BOUNDED_RANGE)) return ctx.coverOnly ? "wait" : "run"; // a root's bounded range: walked by every job
    const held = st(db, "SELECT from_lsn FROM memory_revoke_reached WHERE revoke_id=? AND thread_id=?").get(R, T)?.from_lsn;
    if (held !== undefined && held !== null && Number(held) <= a) { c.cv = "own"; return "run"; } // the own-walk skip, as today
    const by = rangeCover(db, ctx, T);
    if (by === undefined) return ctx.coverOnly ? "wait" : "run";
    if (by.from > a && ctx.coverOnly) return "wait";
    if (COVER_TRACE.on) COVER_TRACE.coverers.push(by.job);
    if (by.from <= a) { c.cv = "point"; c.f = by.from; return "run"; }
    c.cv = "part"; c.f = by.from; COVER_PROBE.partial++;
    return "run";
  }
  const key = visitKey(node)!;
  if (st(db, "SELECT 1 AS x FROM memory_revoke_reached WHERE revoke_id=? AND thread_id=?").get(R, key)) { c.cv = "own"; return "run"; } // visited: a no-op
  const by = visitCovered(db, ctx, key);
  if (by === undefined) return ctx.coverOnly ? "wait" : "run";
  if (COVER_TRACE.on) COVER_TRACE.coverers.push(by);
  if (node.kind === "source") {
    // a covered source still hands the job its own line (section 1, the double-check High): the line's range runs the job's own own-walk
    // rule, so the job stays exact at its own record-low entries into the thread; enqueued only when the job holds nothing at or below it
    const at = st(db, "SELECT thread_id,message_id FROM memory_sources WHERE id=?").get(node.id);
    if (typeof at?.thread_id === "string" && typeof at.message_id === "string") {
      const line = lineOf(db, at.thread_id, at.message_id);
      if (line) {
        const held = st(db, "SELECT from_lsn FROM memory_revoke_reached WHERE revoke_id=? AND thread_id=?").get(R, at.thread_id)?.from_lsn;
        if (held === undefined || held === null || Number(held) > Number(line.lsn)) { enqueueNode(db, R, { kind: "line", threadId: at.thread_id, lsn: Number(line.lsn) }); COVER_PROBE.sourceLines++; }
      }
    }
  }
  return "skip";
}

/** 1.0.23 deny rule, writer side (BUILD-PLAN R2; the readers' side is deny-rule.ts). A mark is left out only where a reader already
 * reaches the same verdict under the SAME revoke id from rows this job has written or is about to write:
 *  - a line: a range row of this revoke on its thread already denies it as a generated line (deny-read.ts lookupPage's range test). Not in
 *    a bulk job: a root added to it later may rewrite that range row with a proven, lower bound (writeRange, BOUNDED_RANGE);
 *  - a source: it has an anchor line, which sourceNode enqueues (lineNode then writes the line's row, or finds it under a range);
 *  - a record version: it was reached through the evidence hop of sourceNode (node.via "ev"), whose source is withheld as above.
 * Every other mark is written as before. `on` false writes every mark as 1.0.22 did (tests only: the differential baseline). */
export const MARK_SUPPRESSION = { on: true };
function rangeDeniesLine(db: DatabaseSync, job: JobRow, threadId: string, lsn: number): boolean {
  if (!MARK_SUPPRESSION.on || job.kind === "bulk") return false;
  const no = threadNo(db, threadId);
  const turn = no === null ? null : st(db, "SELECT turn_lsn FROM memory_line_lineage WHERE thread_no=? AND lsn=?").get(no, lsn)?.turn_lsn;
  if (turn === null || turn === undefined) return false; // an owner or person line, or no lineage row: no range denies it
  return Boolean(st(db, "SELECT 1 AS x FROM memory_deny_range WHERE thread_id=? AND from_lsn<? AND revoke_id=? AND until_turn_lsn>? LIMIT 1").get(threadId, lsn, job.revoke_id, Number(turn)));
}
function lineNode(db: DatabaseSync, job: JobRow, node: { threadId: string; lsn: number; from?: number }): boolean {
  if (!rangeDeniesLine(db, job, node.threadId, node.lsn)) writeLine(db, job.revoke_id, node.threadId, node.lsn, reasonOf(job));
  enqueueNode(db, job.revoke_id, { kind: "range", threadId: node.threadId, fromLsn: node.from ?? node.lsn });
  return true;
}
/** A carry's child as a frontier node (lineage-types.ts decodeCarryChild: the one child_ref encoding every writer uses). A child_ref that does
 * not parse fails the slice (the job and its pending rows stay): never skipped. A turn child is a range of its thread from its turn_lsn:
 * every line the turn wrote, and every later generated line built on them. */
function carryChild(db: DatabaseSync, job: JobRow, row: { child_kind: number; child_ref: string; child_thread_no: number | null }): void {
  const childThread = row.child_thread_no === null || Number(row.child_thread_no) === 0 ? null : threadIdOf(db, Number(row.child_thread_no));
  const child = decodeCarryChild(Number(row.child_kind), String(row.child_ref), childThread);
  if (!child) throw new Error("MEMORY_REVOKE_NODE_UNREADABLE");
  switch (child.kind) {
    case "line": enq(db, job.revoke_id, { kind: "line", threadId: child.threadId, lsn: child.lsn }); return;
    case "turn": enq(db, job.revoke_id, { kind: "range", threadId: child.threadId, fromLsn: child.turnLsn }); return;
    case "session": writeSession(db, job.revoke_id, child.session.threadId, child.session.driverInstance, child.session.nativeSession); return;
    case "memory": {
      const ref = child.ref;
      if (ref.kind === "record") enq(db, job.revoke_id, { kind: "record", id: ref.id, version: ref.version ?? 0 });
      else if (ref.kind === "source") enq(db, job.revoke_id, { kind: "source", id: ref.id });
      else {
        writeMemory(db, job.revoke_id, ref.kind, ref.id, ref.version ?? 0); // a lesson, a claim, a Murage object: its mark is the whole of it
        if (CONSUMED_REF_KINDS.has(ref.kind)) enq(db, job.revoke_id, { kind: "object", objectKind: ref.kind, id: ref.id }); // and whatever read it
      }
      return;
    }
  }
}
/** Whether a revoke from line `a` of thread `no` reaches what rests on parent lines from..to: the range holds `a` itself, its position is
 * unknown, or it holds a generated line after `a` that the revoke's range denies (positional: every such line is withheld with `a`; in a
 * line root's own thread with `until`, only the lines whose turn began before it: a later turn is a new branch). One seek. */
function rangeReached(db: DatabaseSync, no: number, a: number, from: number, to: number, untilTurn?: number): boolean {
  if (to >= UNKNOWN_LSN || from >= UNKNOWN_LSN || (from <= a && a <= to)) return true;
  // q1024-catchupwork: a carry or capture that rests on ONE parent line (nearly every row: from = to) is answered by that line's own row,
  // read by its key. The range statement below is planned through memory_line_lineage_turn (thread_no, turn_lsn < until) and reads every
  // earlier-turn line of the thread to find one lsn: on the owner's store that was a third of the whole owed walk. Same verdict: the
  // line is generated (turn_lsn not null) and, with an until, its turn began before it.
  const lo = Math.max(from, a + 1);
  if (lo === to && (untilTurn === undefined || typeof untilTurn === "number")) {
    const turn = st(db, "SELECT turn_lsn FROM memory_line_lineage WHERE thread_no=? AND lsn=?").get(no, to)?.turn_lsn;
    if (typeof turn !== "number" && typeof turn !== "bigint") return false;
    return untilTurn === undefined || Number(turn) < untilTurn;
  }
  return untilTurn === undefined
    ? Boolean(st(db, "SELECT 1 AS x FROM memory_line_lineage WHERE thread_no=? AND lsn>=? AND lsn<=? AND turn_lsn IS NOT NULL LIMIT 1").get(no, Math.max(from, a + 1), to))
    : Boolean(st(db, "SELECT 1 AS x FROM memory_line_lineage WHERE thread_no=? AND lsn>=? AND lsn<=? AND turn_lsn IS NOT NULL AND turn_lsn<? LIMIT 1").get(no, Math.max(from, a + 1), to, untilTurn));
}
// WARM C-R7 (c) lateCap: the largest until of this line's range rows under the job (or a member folded into it); 0 for a bounded line root's
// own thread. `kept` false reads the rows base holds (rows a merge left, KEPT_RANGE, are rows base deleted).
function lateFloorOf(db: DatabaseSync, job: JobRow, T: string, a: number, kept: boolean): number {
  const root0 = rootOf(job);
  if (root0.kind === "line" && root0.threadId === T && Number.isSafeInteger(root0.until)) return 0;
  const base = kept ? "" : ` AND substr(d.reason,1,${KEPT_RANGE.length})<>'${KEPT_RANGE}'`;
  return Number(st(db, hasFoldMap(db)
    // q1024-catchupwork: the member test is a key probe of the fold map per range row found (a line has a handful). As `revoke_id IN
    // (SELECT old_id ... WHERE bulk_id=?3)` the bulk's whole member list was read again for every range node of the walk
    ? `SELECT max(until_turn_lsn) AS u FROM memory_deny_range AS d WHERE d.thread_id=?1 AND d.from_lsn=?2 AND (d.revoke_id=?3 OR EXISTS (SELECT 1 FROM memory_revoke_fold f WHERE f.old_id=d.revoke_id AND f.bulk_id=?3))${base}`
    : `SELECT max(until_turn_lsn) AS u FROM memory_deny_range AS d WHERE d.thread_id=?1 AND d.from_lsn=?2 AND d.revoke_id=?3${base}`).get(T, a, job.revoke_id)?.u ?? 0);
}
// a late walk is taken once per (line, until): the until each walk of a late node used rides in the reached table under a key no thread id can have,
// so a node popped again (a cycle through line children, a second source, a cover point answer) is the shortcut once it was walked under W
const lateKeyOf = (T: string, a: number) => `\u0000late:${T}:${a}`;
function lateWalkAt(db: DatabaseSync, job: JobRow, T: string, a: number, c: Cursor, held: unknown, lateFloor: number): boolean {
  return lateFloor > walkCap(job) && (c.cv === "point" || (held !== undefined && held !== null && Number(held) <= a))
    && !(Number(st(db, "SELECT from_lsn AS u FROM memory_revoke_reached WHERE revoke_id=? AND thread_id=?").get(job.revoke_id, lateKeyOf(T, a))?.u ?? 0) >= lateFloor);
}
/** q1026-revokestorm M12: whether base's pop of (T, a) writes the range row (rangeNode below on the rows base holds): a late walk on base's
 * late floor, or a thread not walked from an earlier line and no point pass. */
function baseWrites(db: DatabaseSync, job: JobRow, T: string, a: number, c: Cursor): boolean {
  const held = st(db, "SELECT from_lsn FROM memory_revoke_reached WHERE revoke_id=? AND thread_id=?").get(job.revoke_id, T)?.from_lsn;
  if (lateWalkAt(db, job, T, a, c, held, lateFloorOf(db, job, T, a, false))) return true;
  return !(held !== undefined && held !== null && Number(held) <= a) && c.cv !== "point";
}
function rangeNode(db: DatabaseSync, job: JobRow, node: { threadId: string; fromLsn: number }, c: Cursor, budget: Budget): boolean {
  const T = node.threadId, a = node.fromLsn, R = job.revoke_id;
  if (!c.stage) {
    // a line root committed with a proven `until` (a forget with a time: the U2 seed of a 1.0.1 forget, or an edit's branch): its range row was
    // written at the commit with that bound and is left as it is (also in a bulk revoke, whose job row holds no root). The walk from it reaches
    // only what rests on the lines that range denies; it is not recorded as walked, so an unbounded walk of the thread from a later line still runs.
    const bound = st(db, "SELECT until_turn_lsn AS u,reason AS why FROM memory_deny_range WHERE thread_id=? AND from_lsn=? AND revoke_id=?").get(T, a, R);
    if (bound && String(bound.why).endsWith(BOUNDED_RANGE)) {
      // a bounded row the merge left (kept:): base, which merged it away, takes the pop below and inserts its row when it writes one
      if (String(bound.why).startsWith(KEPT_RANGE) && baseWrites(db, job, T, a, c)) restoreKept(db, R, T, a, Number(bound.u), String(bound.why));
      c.stage = "carry"; c.hi = null; c.at = null; c.until = Number(bound.u);
      spend(budget, 1);
      return false;
    }
    const held = st(db, "SELECT from_lsn FROM memory_revoke_reached WHERE revoke_id=? AND thread_id=?").get(R, T)?.from_lsn;
    // WARM C-R7 (c) lateCap: a Writer 3 attach wrote this line's range row with until = W above the job's cap (revoke-commit.ts mark), or a fold
    // member did (read through the fold map). A thread the same job walked from an earlier line walked it under the lower cap, so the shortcuts
    // below would leave a session born in (cap, W) unmarked: such a node walks again under W, from a on with no upper bound (fail closed, more marks)
    const lateFloor = lateFloorOf(db, job, T, a, true);
    const lateKey = lateKeyOf(T, a);
    const lateWalk = lateWalkAt(db, job, T, a, c, held, lateFloor);
    if (!lateWalk && held !== undefined && held !== null && Number(held) <= a) return true; // this thread is walked from an earlier line already
    // covered from f <= a by an audience job with a cap at or above this one's (DRAIN-104 2.4): only the point pass runs (the carries holding
    // a that the coverer's walk from f did not have to follow, and the captures at a); no range row, no session stage
    // The pass runs in the carry and capture stages' own shapes (the stage names and fields 1.0.3 knows, plus `pp`): a 1.0.3 that resumes it
    // ignores `pp` and walks the thread from a fully (more marks, never fewer).
    if (c.cv === "point" && !lateWalk) { c.stage = "carry"; c.pp = Number(c.f); c.hi = null; c.at = null; c.until = Math.min(currentLsn(db), walkCap(job)); spend(budget, 1); return false; }
    if (!lateWalk) st(db, "INSERT OR REPLACE INTO memory_revoke_reached(revoke_id,thread_id,from_lsn) VALUES(?,?,?)").run(R, T, a);
    // a line root's `until` (revoke-commit.ts RevokeOptions) bounds the range in the root's own thread; every other thread reached is
    // denied up to now
    const root = rootOf(job);
    const bounded = root.kind === "line" && root.threadId === T && Number.isSafeInteger(root.until);
    // (a walk that runs after a turn began is capped at the revoke's own commit: a turn begun after the owner's action is a new turn, not one the
    // action reached; a line of such a turn that rests on a denied parent is written into the frontier at write time, DESIGN-WRITETIME 2.3)
    // a root's own range row, written at its commit with its own slot as the cap (revoke-commit.ts commitRevoke), keeps that cap: a root
    // added to a bulk revoke after it opened commits later than the job's started_lsn
    const cap = walkCap(job);
    const rootCap = bound ? Number(bound.u) : cap;
    // WARM C-R7 (a') through the fold: a Writer 3 attach under a revoke later folded into this bulk wrote its late range row under the member's
    // id (until = its inherit slot W, above the bulk's cohort cap), so it is read through the fold map; the bulk's own row and session cap then
    // reach W like the member's would have
    const memberFloor = !bounded && lateWalk ? lateFloor : !bounded && hasFoldMap(db) ? Number(st(db, "SELECT max(until_turn_lsn) AS u FROM memory_deny_range WHERE thread_id=? AND from_lsn=? AND revoke_id IN (SELECT old_id FROM memory_revoke_fold WHERE bulk_id=?)").get(T, a, R)?.u ?? 0) : 0;
    const until = bounded ? Math.min(Number(root.until), currentLsn(db)) : Math.min(currentLsn(db), Math.max(cap, rootCap, memberFloor));
    // a late walk read through a row the merge left (kept:) is one base makes only before its merge (its lucky order) or not at all: past the
    // merge base holds no row here, so the row this write makes or rewrites stays uncounted unless base's own pop writes it too
    const row = lateWalk ? st(db, "SELECT reason FROM memory_deny_range WHERE thread_id=? AND from_lsn=? AND revoke_id=?").get(T, a, R) : undefined;
    const keep = lateWalk && !(row && !String(row.reason).startsWith(KEPT_RANGE)) && !baseWrites(db, job, T, a, c);
    writeRange(db, R, T, a, until, keep ? `${KEPT_RANGE}${reasonOf(job)}` : reasonOf(job));
    if (lateFloor > cap) st(db, "INSERT OR REPLACE INTO memory_revoke_reached(revoke_id,thread_id,from_lsn) VALUES(?,?,?)").run(R, lateKey, until);
    if (cover && cover.job === R) writeCover(db, cover, T, a, Math.min(cap, until));
    c.stage = "carry"; c.hi = held === undefined || held === null || lateWalk ? null : Number(held); c.at = null;
    // partly covered (2.4: a counting cover row from f > a): this job walks [a, min(held, f)) itself, the bound it already uses below an
    // earlier walk of its own, and relies on the coverer from f on
    if (c.cv === "part" && Number.isSafeInteger(c.f)) c.hi = c.hi === null ? Number(c.f) : Math.min(Number(c.hi), Number(c.f));
    // what rests on a line of a later turn is not reached through this range (rangeReached): an ordinary revoke's range ends at its commit
    // just as a bounded root's ends at its bound, and a clean answer whose turn began at or after the cap is outside it (Astra audit P1 7)
    c.until = until;
    spend(budget, 2);
    return false;
  }
  // [a, hi): hi is where an earlier walk of this thread by the same revoke began (it covered every carry ending from there on); none =
  // unbounded, which takes in the carries and captures written at UNKNOWN_LSN (a parent whose position was not known at write: every revoke
  // of its thread reaches it, fail closed). Two statement shapes, so each stays one index range with a stop. A thread with no number has
  // nothing carried or captured from it.
  // a covered range's point pass (DRAIN-104 2.4, section 1 "the starting line"): the coverer walked T from f = pp <= a under a cap at or above
  // this job's, so it followed every carry holding f and every carry holding a generated line of a turn before its cap; what it did not have
  // to follow is a carry with f < from <= a <= to (none holds f, and it may hold no such generated line), and the captures at a. The carry
  // stage's raw page (to_lsn >= a, key order, cursor c.at; the key orders to_lsn before from_lsn, so the from filter is applied in the page,
  // progress over examined rows), then the captures at a; then the reached and cover rows (T, a), so every later entry of this job into T at
  // or above a is the own-walk skip and nothing is point-passed twice. No range row, no session stage.
  const pp = c.pp !== undefined && c.pp !== null && REVOKE_COVER.enabled ? Number(c.pp) : undefined;
  const n = page(budget), bounded = pp !== undefined && c.stage === "cap" ? true : c.hi !== null && c.hi !== undefined, hi = pp !== undefined && c.stage === "cap" ? a + 1 : bounded ? Number(c.hi) : 0;
  const no = threadNo(db, T);
  if (no === null && pp !== undefined) { st(db, "INSERT OR REPLACE INTO memory_revoke_reached(revoke_id,thread_id,from_lsn) VALUES(?,?,?)").run(R, T, a); COVER_PROBE.pointPasses++; return true; }
  if (no === null) { c.stage = "sess"; c.at = null; }
  if (c.stage === "carry") {
    // (the carry key ends with the child's thread: rows that differ only by it are paged apart)
    const cols = "SELECT to_lsn,from_lsn,child_kind,child_ref,child_thread_no FROM memory_lineage_carry WHERE parent_thread_no=?1";
    const order = "ORDER BY to_lsn,from_lsn,child_kind,child_ref,child_thread_no LIMIT ?";
    const after = c.at ? [c.at[0], c.at[1], c.at[2], c.at[3], c.at[4] ?? -1] : [];
    const rows = (c.at
      ? (bounded ? st(db, `${cols} AND (to_lsn,from_lsn,child_kind,child_ref,child_thread_no)>(?2,?3,?4,?5,?6) AND to_lsn<?7 ${order}8`).all(no, ...after, hi, n)
        : st(db, `${cols} AND (to_lsn,from_lsn,child_kind,child_ref,child_thread_no)>(?2,?3,?4,?5,?6) ${order}7`).all(no, ...after, n))
      : (bounded ? st(db, `${cols} AND to_lsn>=?2 AND to_lsn<?3 ${order}4`).all(no, a, hi, n)
        : st(db, `${cols} AND to_lsn>=?2 ${order}3`).all(no, a, n))) as Array<{ to_lsn: number; from_lsn: number; child_kind: number; child_ref: string; child_thread_no: number | null }>;
    for (const row of rows) {
    chargeReleaseWork();
      if (pp !== undefined ? Number(row.from_lsn) > pp && Number(row.from_lsn) <= a : rangeReached(db, no!, a, Number(row.from_lsn), Number(row.to_lsn), c.until)) carryChild(db, job, row);
    }
    spend(budget, rows.length * 2);
    if (rows.length === n) { const last = rows[rows.length - 1]!; c.at = [Number(last.to_lsn), Number(last.from_lsn), Number(last.child_kind), String(last.child_ref), Number(last.child_thread_no ?? 0)]; return false; }
    c.stage = "cap"; c.at = null;
    return false;
  }
  if (c.stage === "cap") {
    const cols = "SELECT lsn,source_id FROM memory_line_capture WHERE thread_no=?1", order = "ORDER BY lsn,source_id LIMIT ?";
    const rows = (c.at
      ? (bounded ? st(db, `${cols} AND (lsn,source_id)>(?2,?3) AND lsn<?4 ${order}5`).all(no, c.at[0], c.at[1], hi, n)
        : st(db, `${cols} AND (lsn,source_id)>(?2,?3) ${order}4`).all(no, c.at[0], c.at[1], n))
      : (bounded ? st(db, `${cols} AND lsn>=?2 AND lsn<?3 ${order}4`).all(no, a, hi, n)
        : st(db, `${cols} AND lsn>=?2 ${order}3`).all(no, a, n))) as Array<{ lsn: number; source_id: string }>;
    for (const row of rows) { const at = Number(row.lsn); if (rangeReached(db, no!, a, at, at, c.until)) enq(db, R, { kind: "source", id: String(row.source_id) }); }
    spend(budget, rows.length);
    if (rows.length === n) { const last = rows[rows.length - 1]!; c.at = [Number(last.lsn), String(last.source_id)]; return false; }
    if (pp !== undefined) {
      st(db, "INSERT OR REPLACE INTO memory_revoke_reached(revoke_id,thread_id,from_lsn) VALUES(?,?,?)").run(R, T, a);
      if (cover && cover.job === R) writeCover(db, cover, T, a, walkCap(job));
      COVER_PROBE.pointPasses++;
      spend(budget, 2);
      return true;
    }
    c.stage = "sess"; c.at = null;
    return false;
  }
  // sessions of the thread that held the line: begun before the range's cap (first_lsn, the head its first prompt was built on, below
  // c.until: the revoke's commit, its own lsn slot, or a bounded root's own bound) and run to or past the line (last_lsn >= a: a session
  // begun on the line itself as its head held it, and an in-place edit of that line leaves it holding the old words). A session row written
  // after this stage ran is marked at its write (lineage-write.ts writeSessionLineage). A session begun at or after the cap
  // never held the line: its first prompt was built under the window this revoke opened, or on the new branch a bounded root (an edit, a
  // regenerate) stops at (1.0.3 engine-switch: a long walk on a large thread marked every session started while it ran, so each resume
  // reset, Claude included). One begun between the line and the cap did hold it (an engine switched in mid-thread is replayed the
  // transcript), so it is still marked.
  const rows = (c.at
    ? st(db, "SELECT driver_instance,native_session,first_lsn,last_lsn FROM memory_session_lineage WHERE thread_id=? AND (driver_instance,native_session)>(?,?) ORDER BY driver_instance,native_session LIMIT ?").all(T, c.at[0], c.at[1], n)
    : st(db, "SELECT driver_instance,native_session,first_lsn,last_lsn FROM memory_session_lineage WHERE thread_id=? ORDER BY driver_instance,native_session LIMIT ?").all(T, n)) as Array<{ driver_instance: string; native_session: string; first_lsn: number; last_lsn: number }>;
  const cap = Number(c.until ?? Math.min(currentLsn(db), walkCap(job)));
  for (const row of rows) if (Number(row.first_lsn) < cap && Number(row.last_lsn) >= a) writeSession(db, R, T, String(row.driver_instance), String(row.native_session));
  spend(budget, rows.length);
  if (rows.length === n) { const last = rows[rows.length - 1]!; c.at = [String(last.driver_instance), String(last.native_session)]; return false; }
  return true;
}
/** One id's citing receipts (memory_disclosure_refs, index on (kind, CAST(ref_id AS TEXT))), a rowid page after c.rid. */
function citing(db: DatabaseSync, job: JobRow, kind: "record" | "source", id: string, version: number, c: Cursor, budget: Budget): boolean {
  const n = page(budget);
  // v16: a revoked receipt keeps its refs rows: the page stays a page of raw rows (charged in full), and only a live receipt is enqueued, as before
  const rows = st(db, `SELECT x.rowid AS rid,x.bundle_id AS b,x.ref_version AS v,(SELECT d.state FROM memory_disclosures d WHERE d.bundle_id=x.bundle_id) AS s FROM memory_disclosure_refs x WHERE x.kind=? AND CAST(x.ref_id AS TEXT)=? AND x.rowid>? ORDER BY x.rowid LIMIT ?`).all(kind, id, Number(c.rid ?? 0), n) as Array<{ rid: number; b: string; v: unknown; s: unknown }>;
  for (const row of rows) if (row.s !== "revoked" && (!(version > 0) || Number(row.v) === version)) enq(db, job.revoke_id, { kind: "receipt", bundleId: String(row.b) });
  spend(budget, rows.length);
  if (rows.length === n) { c.rid = Number(rows[rows.length - 1]!.rid); return false; }
  return true;
}
function sourceNode(db: DatabaseSync, job: JobRow, node: { id: string }, c: Cursor, budget: Budget): boolean | "late" {
  const R = job.revoke_id, id = node.id;
  if (!c.stage) {
    if (!visit(db, R, `s:${id}`)) return true;
    // a forgotten source forgets its line: the line and every generated line after it in its thread (revbound's positional rule)
    const at = st(db, "SELECT thread_id,message_id FROM memory_sources WHERE id=?").get(id);
    const line = typeof at?.thread_id === "string" && typeof at.message_id === "string" ? lineOf(db, at.thread_id, at.message_id) : undefined;
    // 1.0.23 (MARK_SUPPRESSION): a source with an anchor line takes no row of its own; the line enqueued below is its mark
    if (!line || !MARK_SUPPRESSION.on) writeMemory(db, R, "source", id, 0);
    // the revoked receipts that cite it, held as its consumers (v16 keeps their refs rows, but the citing page below enqueues live receipts only)
    for (const child of [{ kind: "object", objectKind: "source", id }, { kind: "object", objectKind: "source", id: "*" }] as const) enq(db, R, child);
    if (line) enqueueNode(db, R, { kind: "line", threadId: String(at!.thread_id), lsn: Number(line.lsn) });
    c.stage = "recs"; spend(budget, 3);
    return false;
  }
  const n = page(budget);
  if (c.stage === "recs") {
    if (!lateReady(db, "evidence")) return "late";
    const rows = (c.at
      ? st(db, "SELECT source_revision AS r,record_id AS i,record_version AS v,start_byte AS b FROM memory_evidence_by_source WHERE source_id=? AND (source_revision,record_id,record_version,start_byte)>(?,?,?,?) ORDER BY source_revision,record_id,record_version,start_byte LIMIT ?").all(id, ...(c.at as [number, string, number, number]), n)
      : st(db, "SELECT source_revision AS r,record_id AS i,record_version AS v,start_byte AS b FROM memory_evidence_by_source WHERE source_id=? ORDER BY source_revision,record_id,record_version,start_byte LIMIT ?").all(id, n)) as Array<{ r: number; i: string; v: number; b: number }>;
    let last = "";
    for (const row of rows) { const key = `${row.i}\u0000${row.v}`; if (key !== last) enq(db, R, { kind: "record", id: String(row.i), version: Number(row.v), via: "ev" }); last = key; }
    spend(budget, rows.length);
    if (rows.length === n) { const l = rows[rows.length - 1]!; c.at = [Number(l.r), String(l.i), Number(l.v), Number(l.b)]; return false; }
    c.stage = "copies"; c.at = null;
    return false;
  }
  if (c.stage === "copies") {
    if (!lateReady(db, "origins")) return "late";
    const rows = st(db, "SELECT bring_in_id AS id FROM memory_source_origins WHERE origin_id=? AND bring_in_id>? ORDER BY bring_in_id LIMIT ?").all(id, String(c.at ?? ""), n);
    for (const row of rows) enq(db, R, { kind: "source", id: String(row.id) });
    spend(budget, rows.length);
    if (rows.length === n) { c.at = String(rows[rows.length - 1]!.id); return false; }
    c.stage = "rcpt"; c.at = null;
    return false;
  }
  return citing(db, job, "source", id, 0, c, budget);
}
function recordNode(db: DatabaseSync, job: JobRow, node: { id: string; version: number; via?: "ev" }, c: Cursor, budget: Budget): boolean {
  const R = job.revoke_id, soft = node.version < 0, version = soft ? -node.version - 1 : node.version, id = node.id;
  if (!c.stage) {
    if (!visit(db, R, `r:${soft ? "~" : ""}${id}:${version}`)) return true;
    // 1.0.23 (MARK_SUPPRESSION): a version reached through its evidence takes no row of its own; the source that led here is its mark
    if (!soft && !(MARK_SUPPRESSION.on && node.via === "ev" && version > 0)) writeMemory(db, R, "record", id, version);
    for (const child of [{ kind: "object", objectKind: "record", id }, { kind: "object", objectKind: "record", id: "*" }] as const) enq(db, R, child);
    // the forgotten record's own supporting sources go with it (forget.ts tombstones the newest; the rest are reached here, so a record
    // citing one of them is withheld by mark, not when the bookkeeping job gets to it); a room's notes keep what they quoted
    const root = rootOf(job);
    const supporting = !soft && root.kind === "memory" && root.cause === "forget" && root.ref?.kind === "record" && root.ref.id === id
      && !st(db, "SELECT 1 FROM memory_records WHERE id=? AND kind='checkpoint' LIMIT 1").get(id);
    c.stage = supporting ? "ev" : "kids"; c.at = null;
    spend(budget, 2);
    return false;
  }
  const n = page(budget);
  if (c.stage === "ev") {
    const where = version > 0 ? "record_id=? AND record_version=?" : "record_id=?", args: unknown[] = version > 0 ? [id, version] : [id];
    const rows = (c.at
      ? st(db, `SELECT record_version AS v,source_id AS s,source_revision AS r,start_byte AS b FROM memory_evidence WHERE ${where} AND (record_version,source_id,source_revision,start_byte)>(?,?,?,?) ORDER BY record_version,source_id,source_revision,start_byte LIMIT ?`).all(...args as never[], ...(c.at as never[]), n)
      : st(db, `SELECT record_version AS v,source_id AS s,source_revision AS r,start_byte AS b FROM memory_evidence WHERE ${where} ORDER BY record_version,source_id,source_revision,start_byte LIMIT ?`).all(...args as never[], n)) as Array<{ v: number; s: string; r: number; b: number }>;
    // memroot (2): a source another saved memory still rests on stays (forget-siblings.ts): forgetting one memory forgets that record only
    for (const row of rows) if (!siblingKeeps(db, id, version > 0 ? version : null, String(row.s))) enq(db, R, { kind: "source", id: String(row.s) });
    spend(budget, rows.length);
    if (rows.length === n) { const l = rows[rows.length - 1]!; c.at = [Number(l.v), String(l.s), Number(l.r), Number(l.b)]; return false; }
    c.stage = "kids"; c.at = null;
    return false;
  }
  if (c.stage === "kids") {
    const where = version > 0 ? "parent_id=? AND parent_version=?" : "parent_id=?", args: unknown[] = version > 0 ? [id, version] : [id];
    const rows = (c.at
      ? st(db, `SELECT parent_version AS p,child_id AS i,child_version AS v FROM memory_derivations WHERE ${where} AND (parent_version,child_id,child_version)>(?,?,?) ORDER BY parent_version,child_id,child_version LIMIT ?`).all(...args as never[], ...(c.at as never[]), n)
      : st(db, `SELECT parent_version AS p,child_id AS i,child_version AS v FROM memory_derivations WHERE ${where} ORDER BY parent_version,child_id,child_version LIMIT ?`).all(...args as never[], n)) as Array<{ p: number; i: string; v: number }>;
    for (const row of rows) enq(db, R, { kind: "record", id: String(row.i), version: soft ? softVersion(Number(row.v)) : Number(row.v) });
    spend(budget, rows.length);
    if (rows.length === n) { const l = rows[rows.length - 1]!; c.at = [Number(l.p), String(l.i), Number(l.v)]; return false; }
    c.stage = "rcpt"; c.at = null; c.rid = 0;
    return false;
  }
  return citing(db, job, "record", id, version, c, budget);
}
function receiptNode(db: DatabaseSync, job: JobRow, node: { bundleId: string }, _c: Cursor, budget: Budget): boolean {
  const R = job.revoke_id, b = node.bundleId;
  if (!visit(db, R, `b:${b}`)) return true;
  // (the receipt's own state is the bookkeeping job's, as today: the marker withholds what it produced, by its outputs and its session)
  // The receipt range (receipt-outputs.ts): its first output, as a line (whose positional range covers every later line resting on it), and
  // its session. A receipt that produced no output resets its session only.
  const start = receiptStart(db, b);
  if (start?.session) writeSession(db, R, start.session.threadId, start.session.driverInstance, start.session.nativeSession);
  if (start) enqueueNode(db, R, { kind: "line", threadId: start.threadId, lsn: start.firstLsn });
  spend(budget, 3);
  return true;
}
function scopeNode(db: DatabaseSync, job: JobRow, node: { scopeId: string }, c: Cursor, budget: Budget): boolean {
  const R = job.revoke_id;
  if (!c.stage) { if (!visit(db, R, `S:${node.scopeId}`)) return true; c.stage = "recs"; c.at = null; spend(budget, 1); return false; }
  const n = page(budget);
  const rows = (c.at
    ? st(db, "SELECT rowid AS rid,state,id,version FROM memory_records WHERE scope_id=?1 AND (state>?2 OR (state=?2 AND rowid>?3)) ORDER BY state,rowid LIMIT ?4").all(node.scopeId, c.at[0], c.at[1], n)
    : st(db, "SELECT rowid AS rid,state,id,version FROM memory_records WHERE scope_id=? ORDER BY state,rowid LIMIT ?").all(node.scopeId, n)) as Array<{ rid: number; state: string; id: string; version: number }>;
  for (const row of rows) enq(db, R, { kind: "record", id: String(row.id), version: Number(row.version) });
  spend(budget, rows.length);
  if (rows.length === n) { const l = rows[rows.length - 1]!; c.at = [String(l.state), Number(l.rid)]; return false; }
  return true;
}
/** The consumers of a denied object (memory_lineage_carry rows hanging from the object's interned node, written by lineage-write.ts carryOnto):
 * each is a frontier node as any carry's child is. Once per object per revoke. */
function objectNode(db: DatabaseSync, job: JobRow, node: { objectKind: MemoryRefKind; id: string }, c: Cursor, budget: Budget): boolean {
  const R = job.revoke_id;
  if (!c.stage) { if (!visit(db, R, `o:${node.objectKind}:${node.id}`)) return true; c.stage = "kids"; c.at = null; spend(budget, 1); return false; }
  const no = threadNo(db, objectCarryThread({ kind: node.objectKind, id: node.id }));
  if (no === null) return true; // nothing ever read it
  const n = page(budget);
  const cols = "SELECT to_lsn,from_lsn,child_kind,child_ref,child_thread_no FROM memory_lineage_carry WHERE parent_thread_no=?1";
  const order = "ORDER BY to_lsn,from_lsn,child_kind,child_ref,child_thread_no LIMIT ?";
  const rows = (c.at
    ? st(db, `${cols} AND (to_lsn,from_lsn,child_kind,child_ref,child_thread_no)>(?2,?3,?4,?5,?6) ${order}7`).all(no, c.at[0], c.at[1], c.at[2], c.at[3], c.at[4], n)
    : st(db, `${cols} ${order}2`).all(no, n)) as Array<{ to_lsn: number; from_lsn: number; child_kind: number; child_ref: string; child_thread_no: number | null }>;
  for (const row of rows) carryChild(db, job, row);
  spend(budget, rows.length * 2);
  if (rows.length === n) { const last = rows[rows.length - 1]!; c.at = [Number(last.to_lsn), Number(last.from_lsn), Number(last.child_kind), String(last.child_ref), Number(last.child_thread_no ?? 0)]; return false; }
  return true;
}
const HANDLERS: Record<FrontierNode["kind"], Handler> = {
  line: (db, job, node) => lineNode(db, job, node),
  range: rangeNode, source: sourceNode, record: recordNode, receipt: receiptNode, scope: scopeNode, object: objectNode,
  session: (db, job, node) => { writeSession(db, job.revoke_id, node.session.threadId, node.session.driverInstance, node.session.nativeSession); return true; },
};
// ---- the upgrade strip's counter: work the marker has done for the upgrade's own revokes, only ever added to
// (the strip used to show "largest queue so far minus the queue now", which stands still while the walk fans out as fast as it drains)
const upgradeWork = new WeakMap<object, number>();
const isUpgradeSeed = (job: { root?: unknown }) => typeof job.root === "string" && job.root.includes('"upgrade-seed"');
function noteUpgradeWork(db: DatabaseSync, job: { root?: unknown }, units: number): void {
  if (units > 0 && isUpgradeSeed(job)) upgradeWork.set(db, (upgradeWork.get(db) ?? 0) + units);
}
/** Committed work, shared by every runner and retained when a finished job is pruned or the connection reopens. */
export function upgradeMarkerWalked(db: DatabaseSync): number {
  return Number(st(db, "SELECT CASE WHEN json_valid(cursor) THEN coalesce(json_extract(cursor,'$.markerWork'),0) ELSE 0 END AS n FROM memory_lineage_cert WHERE id=1").get()?.n ?? 0);
}

function markStep(db: DatabaseSync, job: JobRow, c: Cursor, budget: Budget, ctx: CoverCtx | null = null): boolean | "late" | "wait" {
  const head = st(db, "SELECT seq,node FROM memory_revoke_frontier WHERE revoke_id=? AND seq>0 ORDER BY seq LIMIT 1").get(job.revoke_id);
  if (!head) { spend(budget, 1); return true; }
  const seq = Number(head.seq);
  const node = decodeNode(String(head.node));
  if (!node) throw new Error("MEMORY_REVOKE_NODE_UNREADABLE"); // never skipped: the job (and its pending rows) stays
  if (c.seq !== seq) { c.seq = seq; c.n = {}; c.w = 0; }
  if (ctx) {
    // an audience job reads cover at its pops (DRAIN-104 2.4), in every slice kind
    const fresh = c.n.stage === undefined && c.n.cv === undefined;
    const decision = coverPop(db, job, node, c.n, ctx);
    if (decision === "wait") { COVER_PROBE.waits++; return "wait"; }
    if (decision === "skip") {
      st(db, "DELETE FROM memory_revoke_frontier WHERE revoke_id=? AND seq=?").run(job.revoke_id, seq);
      delete c.seq; delete c.n; delete c.w;
      spend(budget, 1); COVER_PROBE.skips++; noteUpgradeWork(db, job, 1);
      return false;
    }
    if (fresh) { if (c.n.cv === undefined || c.n.cv === "part") COVER_PROBE.handlerRuns++; else COVER_PROBE.cheapRuns++; }
  }
  const before = budget.rows;
  let done: boolean | "late";
  cover = ctx;
  try { done = HANDLERS[node.kind](db, job, node, c.n, budget); } finally { cover = null; }
  // the rows this node's fan-out has spent so far, kept in the cursor so the upgrade strip moves inside one large node (lineage-backfill.ts upgradeMarkerFanout)
  c.w = Number(c.w ?? 0) + Math.max(0, before - budget.rows);
  if (done === "late") return "late";
  if (done) { st(db, "DELETE FROM memory_revoke_frontier WHERE revoke_id=? AND seq=?").run(job.revoke_id, seq); delete c.seq; delete c.n; delete c.w; noteUpgradeWork(db, job, 1); }
  return false;
}

// ---- tidy and undo: pages through the `_revoke` indexes
const BY_REVOKE: Array<[string, string]> = [
  ["memory_deny_point", "thread_id,lsn,revoke_id"], ["memory_deny_range", "thread_id,from_lsn,revoke_id"],
  ["memory_deny_session", "thread_id,driver_instance,native_session,revoke_id"], ["memory_deny_object", "kind,id,version,revoke_id"],
  ["memory_deny_pending", "thread_id,since_lsn,revoke_id"], ["memory_deny_pending_scope", "scope_id,since_lsn,revoke_id"],
];
function deletePage(db: DatabaseSync, table: string, key: string, revokeId: number, n: number): number {
  return Number(st(db, `DELETE FROM ${table} WHERE (${key}) IN (SELECT ${key} FROM ${table} WHERE revoke_id=?1 LIMIT ?2)`).run(revokeId, n).changes);
}
const deleteOwn = (db: DatabaseSync, table: "memory_revoke_frontier" | "memory_revoke_reached", revokeId: number, n: number) =>
  Number(st(db, `DELETE FROM ${table} WHERE revoke_id=?1 AND ${table === "memory_revoke_frontier" ? "seq" : "thread_id"} IN (SELECT ${table === "memory_revoke_frontier" ? "seq" : "thread_id"} FROM ${table} WHERE revoke_id=?1 LIMIT ?2)`).run(revokeId, n).changes);
/** 1.0.22 revokehealth item 7 (HIDDEN-COST M27): a deleted bot's walk leaves one memory_deny_object (1.0.22: memory_deny_memory) mark per record and source of its
 * notebooks (about 230k rows a bot), kept for good. Once its tidy runs, or its scope job has tombstoned every record (pruneDeletedBotMarks), a mark of
 * this revoke goes when the permanent deny of a notebook covers every row of its target and the target is ended: a record whose every
 * version lives in a denied scope and carries the whole-record tombstone, or a source in a denied scope that is no longer active. A target
 * with any row elsewhere (a record id spanning notebooks), or any other mark kind, keeps its mark. Tombstones stay (import and forget read
 * them). One page; returns the rows removed. */
function pruneBotMarks(db: DatabaseSync, revokeId: number, n: number): number {
  const denied = "SELECT id FROM memory_deny WHERE kind='scope'";
  return Number(st(db, `DELETE FROM memory_deny_object WHERE (kind,id,version,revoke_id) IN (SELECT d.kind,d.id,d.version,d.revoke_id FROM memory_deny_object d
    WHERE d.revoke_id=?1 AND ((d.kind='record' AND EXISTS (SELECT 1 FROM memory_records r WHERE r.id=d.id)
        AND NOT EXISTS (SELECT 1 FROM memory_records r WHERE r.id=d.id AND r.scope_id NOT IN (${denied}))
        AND EXISTS (SELECT 1 FROM memory_tombstones t WHERE t.target_type='record' AND t.target_id=d.id AND t.revision IS NULL))
      OR (d.kind='source' AND EXISTS (SELECT 1 FROM memory_sources s WHERE s.id=d.id AND s.state!='active' AND s.scope_id IN (${denied}))))
    LIMIT ?2)`).run(revokeId, n).changes);
}
/** 1.0.22 revokehealth item 7: the deleted bot's scope job (memory-revocation.ts scopeStep) calls this once every record of the bot's
 * scopes carries its tombstone, because a small bot revoke finishes inline in its commit, before any tombstone exists, and its own tidy
 * then pruned nothing. Prunes a page of the revoke's marks once it is finished (its row done, or already pruned); a revoke still walking
 * prunes in its own tidy. Returns the rows removed. */
export function pruneDeletedBotMarks(db: DatabaseSync, revokeId: number, n: number): number {
  if (!(revokeId > 0) || !hasWritetime(db)) return 0;
  revokeId = resolveRevoke(db, revokeId);
  const job = st(db, "SELECT kind,state FROM memory_revoke_jobs WHERE revoke_id=?").get(revokeId);
  if (job && (job.kind !== "bot" || job.state !== "done")) return 0;
  return pruneBotMarks(db, revokeId, n);
}
/** The revoke's visited rows, then its pending rows (only once every mark is written). True when none is left. */
function tidyStep(db: DatabaseSync, job: JobRow, budget: Budget): boolean {
  const n = page(budget);
  let gone = deleteOwn(db, "memory_revoke_reached", job.revoke_id, n);
  if (gone < n) gone += deletePage(db, "memory_deny_pending", "thread_id,since_lsn,revoke_id", job.revoke_id, n - gone);
  if (gone < n) gone += deletePage(db, "memory_deny_pending_scope", "scope_id,since_lsn,revoke_id", job.revoke_id, n - gone);
  spend(budget, gone);
  // V14: a page of pending rows went (this proof site, unchanged): the waiters under them look again
  if (gone > 0) raise(WINDOW_WAKE);
  return gone < n;
}
/** 1.0.22 q1022-closing-batch H1 (IDLECPU-1022): a pending row whose revoke has no memory_revoke_jobs row is an orphan. Nothing walks or
 * tidies it (tidyStep pages by its own job), and while it stands the runner reads closing work (memory-revocation.ts pendingRowStands is
 * global), so every later prune, tidy and late build skipped the idle pause and ran at the 20 MiB/min closing budget. No job means no mark
 * of it is still owed: its window proves nothing. Deletes at most `n` such rows (thread rows first, then scope rows; the caller's
 * transaction) and returns how many went; the waiters under them look again. Run at the start at listen and after a job ends (runner). */
export function clearOrphanPending(db: DatabaseSync, n: number): number {
  let gone = 0;
  for (const [table, key] of [["memory_deny_pending", "thread_id,since_lsn,revoke_id"], ["memory_deny_pending_scope", "scope_id,since_lsn,revoke_id"]] as const) {
    if (gone >= n) break;
    gone += Number(st(db, `DELETE FROM ${table} WHERE (${key}) IN (SELECT ${key} FROM ${table} p WHERE NOT EXISTS (SELECT 1 FROM memory_revoke_jobs j WHERE j.revoke_id=p.revoke_id) LIMIT ?)`).run(n - gone).changes);
  }
  if (gone > 0) raise(WINDOW_WAKE);
  return gone;
}
function undoStep(db: DatabaseSync, job: JobRow, budget: Budget): boolean {
  const n = page(budget);
  let gone = deleteOwn(db, "memory_revoke_frontier", job.revoke_id, n);
  for (const [table, key] of BY_REVOKE) if (gone < n) gone += deletePage(db, table, key, job.revoke_id, n - gone);
  if (gone < n) gone += deleteOwn(db, "memory_revoke_reached", job.revoke_id, n - gone);
  spend(budget, gone);
  return gone < n;
}
/** 1.0.21 cause5 r2: the most finished job rows an owner's inline walk (`only`) removes when its own revoke finishes. Finished rows are
 * global, not the owner's: a targeted completion leaves its row to the runner (markerSliceDetailed), so a backlog of them can stand, and one
 * statement removed all of it inside the owner's committing transaction, whatever the write cap of the slice (with the inline floor, in a
 * spent minute too). The inline walk now takes one page of them, and no more than its cap and step reserve have left; the rest stays for
 * the next finish (another inline page, or the runner, whose prune in its own paced transaction is unchanged). Tests may change it. */
export const INLINE_PRUNE = { rows: 64 };
/** Finished revokes leave no row, except the newest, which keeps revoke ids from being taken again (INTEGER PRIMARY KEY, no AUTOINCREMENT).
 * `budget.prune` (an owner's inline walk): the most rows this call may remove. */
function pruneFinished(db: DatabaseSync, budget?: Budget): void {
  if (!budget?.prune) {
    noteRevokeJobRowsGoing(db, "j.state IN ('done','undone') AND j.revoke_id<(SELECT max(revoke_id) FROM memory_revoke_jobs)");
    st(db, "DELETE FROM memory_revoke_jobs WHERE state IN ('done','undone') AND revoke_id<(SELECT max(revoke_id) FROM memory_revoke_jobs)").run(); return;
  }
  const n = Math.floor(budget.prune());
  if (!(n > 0)) return;
  noteRevokeJobRowsGoing(db, `j.revoke_id IN (SELECT revoke_id FROM memory_revoke_jobs WHERE state IN ('done','undone')
    AND revoke_id<(SELECT max(revoke_id) FROM memory_revoke_jobs) LIMIT ?)`, Math.min(n, Number.MAX_SAFE_INTEGER));
  st(db, `DELETE FROM memory_revoke_jobs WHERE revoke_id IN (SELECT revoke_id FROM memory_revoke_jobs WHERE state IN ('done','undone')
    AND revoke_id<(SELECT max(revoke_id) FROM memory_revoke_jobs) LIMIT ?)`).run(Math.min(n, Number.MAX_SAFE_INTEGER));
}

/** `flowOnly` (1.0.3 revoke drain, F3): the slice is running every pending job's flow phase before any job marks; the job stops at the end
 * of its flow phase (its '*' rows already gone, its phase 'mark') so the next job's flow runs next. */
/** `coverOnly` (DRAIN-104 2.6, the others' slice): only covered pops, point passes, hold waits and tidy pages run; a pop whose head is
 * uncovered ends the slice before its handler runs ("wait"), so no audience job walks the store a second time while the walker does. */
function advance(db: DatabaseSync, job: JobRow, budget: Budget, late: LateBuild | null, flowOnly = false, coverOnly = false, prune = true): Step {
  const audience = job.state === "active" && isAudience(db, job.revoke_id);
  const coverable = audience || (job.state === "active" && isDeletionJob(job));
  const ctx: CoverCtx | null = coverable && REVOKE_COVER.enabled ? { job: job.revoke_id, cap: walkCap(job), coverOnly, content: !audience, valid: new Map() } : null;
  let c: Cursor = {};
  try { c = job.cursor ? JSON.parse(job.cursor) : {}; } catch { c = {}; }
  let progressed = false;
  const save = () => st(db, "UPDATE memory_revoke_jobs SET phase=?,cursor=?,state=? WHERE revoke_id=?").run(job.phase, JSON.stringify(c), job.state, job.revoke_id);
  while (!exhausted(budget)) {
    const rowsBefore = budget.rows;
    let countWork = true;
    try {
    if (job.phase === "flow") {
      if (flowStep(db, job, c, budget)) {
        // a fold bulk keeps its '*' rows to its tidy (REVOKE-FOLD-DESIGN F1.4) unless its closure is certified (DRAIN-104 section 4: every
        // member's pending rows were copied into its flow, root.narrow) and it is not back from 1.0.2 (root.reupgraded: members walked there);
        // an uncertified single record forget keeps them too (READER-PRIVACY-104 R2 over its read cap)
        if (scopeFlowEdgesRecorded && Number(st(db, "SELECT ready FROM memory_lineage_cert WHERE id=1").get()?.ready ?? 0) === 1 && (!isFoldBulk(db, job.revoke_id, job.root) || certifiedFold(job.root)) && !uncertifiedRecordForget(job)) {
          st(db, "DELETE FROM memory_deny_pending WHERE thread_id=? AND revoke_id=?").run(PENDING_ALL_THREADS, job.revoke_id);
          st(db, "DELETE FROM memory_deny_pending_scope WHERE scope_id=? AND revoke_id=?").run(PENDING_ALL_SCOPES, job.revoke_id);
          bumpDenyGeneration(db);
        }
        job.phase = "mark"; c = {};
        if (flowOnly) { save(); return "progress"; }
      }
    } else if (job.phase === "mark") {
      const done = markStep(db, job, c, budget, ctx);
      if (done === "wait") { save(); return progressed ? "progress" : "wait"; }
      if (done === "late") {
        // a lookup table the walk needs is still being built: build a window of it now (the walk resumes on the next slice)
        save();
        if (late) {
          budget.lateBuildAttempted = true;
          if (late(db, page(budget))) return "progress";
        }
        return progressed ? "progress" : "wait";
      }
      // (the job's place in the late notes, c.late, outlives a walk its own rescan reopened: a note is judged once per job)
      if (done) { job.phase = "hold"; c = typeof c.late === "string" ? { late: c.late } : {}; }
    } else if (job.phase === "hold") {
      const hold = st(db, "SELECT thread_id FROM memory_revoke_reached WHERE revoke_id=? AND thread_id>=? AND thread_id<? LIMIT 1").get(job.revoke_id, HOLD_PREFIX, "hold;");
      spend(budget, 1);
      if (hold) {
        const jobId = String(hold.thread_id).slice(HOLD_PREFIX.length);
        if (hasTable(db, "memory_scope_bindings") && st(db, "SELECT 1 FROM memory_scope_bindings WHERE id=?").get(`memory-revocation:${jobId}`)) { countWork = false; save(); return progressed ? "progress" : "wait"; }
        releaseHold(db, job.revoke_id, jobId); // the bookkeeping job is gone (finished or dropped): nothing left to wait for
      } else if (st(db, "SELECT 1 FROM memory_revoke_frontier WHERE revoke_id=? LIMIT 1").get(job.revoke_id)) job.phase = "mark"; // inherited since
      else if (LATE_RESCAN.on && job.revoke_id > 0 && lateWorkLeft(db, job.revoke_id, typeof c.late === "string" ? c.late : "")) {
        // D3: every mark of the walk is in; the children written under its window meanwhile are looked up again, a page per step. One
        // now denied is marked and its node enqueued (the job walks on); the rest stay shown. The job reaches its tidy only with none left.
        // (q1023-leftout: the notes are one shared list in write order; this job's place in it is its cursor, c.late)
        if (!lateRescan) throw new Error("MEMORY_REVOKE_LATE_RESCAN_UNSET");
        const read = lateRescan(db, job.revoke_id, page(budget), typeof c.late === "string" ? c.late : "", () => exhausted(budget));
        spend(budget, read.spent); c.late = read.after;
        if (st(db, "SELECT 1 FROM memory_revoke_frontier WHERE revoke_id=? LIMIT 1").get(job.revoke_id)) job.phase = "mark";
      } else { job.phase = "tidy"; c = {}; }
    } else if (job.phase === "tidy") {
      if (st(db, "SELECT 1 FROM memory_revoke_frontier WHERE revoke_id=? LIMIT 1").get(job.revoke_id)) { job.phase = "mark"; continue; }
      if (tidyStep(db, job, budget)) {
        if (job.kind === "bot") {
          const n = page(budget), gone = pruneBotMarks(db, job.revoke_id, n);
          if (gone) spend(budget, gone);
          if (gone >= n) { progressed = true; continue; }
        }
        // a fold bulk's members leave their 'folded' rows last (F1.4), a page per step (a cohort holds up to FLIP_DRAIN_MAX members): the
        // bulk is done only once none is left, and a restart resumes the tidy. Their ids stay in the map and in memory_revoke_audience.
        if (hasFoldMap(db)) {
          const n = page(budget);
          noteRevokeJobRowsGoing(db, `j.revoke_id IN (SELECT f.old_id FROM memory_revoke_fold f JOIN memory_revoke_jobs m
            ON m.revoke_id=f.old_id WHERE f.bulk_id=?1 AND m.state='folded' LIMIT ?2)`, job.revoke_id, n);
          const gone = Number(st(db, `DELETE FROM memory_revoke_jobs WHERE revoke_id IN (SELECT f.old_id FROM memory_revoke_fold f JOIN memory_revoke_jobs j
            ON j.revoke_id=f.old_id WHERE f.bulk_id=?1 AND j.state='folded' LIMIT ?2)`).run(job.revoke_id, n).changes);
          if (gone) spend(budget, gone);
          if (gone >= n) { progressed = true; continue; }
        }
        // the last resumable tidy stage of an audience job that finds no other audience job active or seeding and no flip queued: every
        // cover row and the walker row go, a page per step (DRAIN-104 2.7). Rows a later drain finds are valid; the next quiet tidy takes them.
        if (coverable && REVOKE_COVER.enabled && coverQuiet(db, job.revoke_id)) {
          const n = page(budget);
          const gone = Number(st(db, `DELETE FROM memory_revoke_reached WHERE revoke_id=${COVER_REVOKE} AND thread_id IN (SELECT thread_id FROM memory_revoke_reached WHERE revoke_id=${COVER_REVOKE} LIMIT ?)`).run(n).changes);
          if (gone) { spend(budget, gone); COVER_PROBE.cleanups += gone; }
          if (gone >= n) { progressed = true; continue; }
          st(db, `DELETE FROM memory_revoke_reached WHERE revoke_id=${WALKER_REVOKE}`).run();
        }
        noteDeletionDone(db, job);
        job.phase = "done"; job.state = "done"; c = {}; bumpDenyGeneration(db); save(); if (prune) pruneFinished(db, budget); return "progress";
      }
    } else if (job.phase === "undo") {
      if (undoStep(db, job, budget)) { job.phase = "done"; job.state = "undone"; c = {}; bumpDenyGeneration(db); save(); if (prune) pruneFinished(db, budget); return "progress"; }
    } else { job.state = job.state === "undoing" ? "undone" : "done"; save(); return "progress"; }
    progressed = true;
    } finally { if (countWork) noteUpgradeWork(db, job, Math.max(0, rowsBefore - budget.rows)); }
  }
  save();
  return "progress";
}

/** Whether no audience job but `self` is active, undoing or seeding and no flip is queued (markerWorkPending's terms, 2.7). */
function coverQuiet(db: DatabaseSync, self: number): boolean {
  if (flipQueued(db)) return false;
  return !st(db, `SELECT 1 AS x FROM memory_revoke_jobs WHERE state IN ('active','undoing','seeding') AND revoke_id<>? AND ${coverableIn()} LIMIT 1`).get(self);
}
/** A page of the queue's jobs after a revoke id, oldest first (queuedJobs). */
const QUEUE_PAGE = 16;
const JOBS_AFTER = { queue: `SELECT revoke_id,kind,root,root_lsn,started_lsn,phase,cursor,state FROM memory_revoke_jobs WHERE state IN ('active','undoing') AND revoke_id>? ORDER BY revoke_id LIMIT ${QUEUE_PAGE}`,
  undoing: `SELECT revoke_id,kind,root,root_lsn,started_lsn,phase,cursor,state FROM memory_revoke_jobs WHERE state='undoing' AND revoke_id>? ORDER BY revoke_id LIMIT ${QUEUE_PAGE}` } as const;
/** The oldest QUEUE_PAGE jobs of the queue (or its undoing jobs) that are not sitting out a failure (V10). A job sitting out is paged
 * past, so a page of failing jobs never hides the healthy ones behind it (FABLE/OPUS 60fe2e2655 HIGH-4: with no settle at open the paced
 * runner is the only path that ends a walk or an undo). With nothing sitting out this is the one page it always was; the extra pages
 * are bounded by the jobs sitting out (one page per QUEUE_PAGE of them). Tests may turn the paging off (the 1.0.22 selection). */
export const QUEUE_PAGING = { on: true };
function queuedJobs(db: DatabaseSync, kind: keyof typeof JOBS_AFTER): JobRow[] {
  const out: JobRow[] = [];
  const more = QUEUE_PAGING.on ? Math.ceil((jobBackoff.get(db)?.size ?? 0) / QUEUE_PAGE) : 0;
  let after = 0;
  for (let pages = 0; pages <= more && out.length < QUEUE_PAGE; pages++) {
    const rows = st(db, JOBS_AFTER[kind]).all(after) as unknown as JobRow[];
    for (const row of rows) {
      chargeReleaseWork();
      const job = { ...row, revoke_id: Number(row.revoke_id) } as JobRow;
      if (backedOff(db, job.revoke_id)) continue;
      out.push(job);
      if (out.length >= QUEUE_PAGE) break;
    }
    if (rows.length < QUEUE_PAGE) break;
    after = Number(rows[rows.length - 1]!.revoke_id);
  }
  return out;
}
/** The oldest job still narrowing (1.0.3 revoke drain, F3). */
const FLOW_JOB = "SELECT revoke_id,kind,root,root_lsn,started_lsn,phase,cursor,state FROM memory_revoke_jobs WHERE state='active' AND phase='flow' ORDER BY revoke_id LIMIT 1";
const FLOW_JOB_AFTER = "SELECT revoke_id,kind,root,root_lsn,started_lsn,phase,cursor,state FROM memory_revoke_jobs WHERE state='active' AND phase='flow' AND revoke_id>? ORDER BY revoke_id LIMIT 1";
/** The oldest narrowing job's id through the state index: the kinds of the active jobs one seek each (k), then each kind's oldest job in flow. */
const FLOW_JOB_ID = `WITH RECURSIVE k(kind) AS (SELECT min(kind) FROM memory_revoke_jobs INDEXED BY memory_revoke_jobs_state_kind_phase WHERE state='active'
  UNION ALL SELECT (SELECT min(kind) FROM memory_revoke_jobs INDEXED BY memory_revoke_jobs_state_kind_phase WHERE state='active' AND kind>k.kind) FROM k WHERE k.kind IS NOT NULL)
  SELECT min((SELECT min(revoke_id) FROM memory_revoke_jobs INDEXED BY memory_revoke_jobs_state_kind_phase WHERE state='active' AND kind=k.kind AND phase='flow')) AS id FROM k WHERE k.kind IS NOT NULL`;
const FLOW_JOB_INDEX = "memory_revoke_jobs_state_kind_phase";
const FLOW_JOB_ONE = "SELECT revoke_id,kind,root,root_lsn,started_lsn,phase,cursor,state FROM memory_revoke_jobs WHERE revoke_id=? AND state='active' AND phase='flow'";
/** The oldest job still narrowing that is not sitting out a backoff (V10): the plain oldest when none is. */
function flowJob(db: DatabaseSync): JobRow | undefined {
  if (!jobBackoff.get(db)?.size) {
    // q1024-catchupwork: FLOW_JOB walks the job table in id order and reads every job's whole row to learn that none is narrowing (the
    // usual answer, asked at least once a slice). With the state index (state, kind, phase, revoke_id) the same oldest id is one seek
    // per job kind; the row is then read by its id under the same predicate. Without the index, or with one of that name the seek
    // cannot run on (noted, so the next slices do not try it again): the statement as it was.
    if (indexReady(db, FLOW_JOB_INDEX)) {
      let id: unknown;
      try { id = st(db, FLOW_JOB_ID).get()?.id; }
      catch (error) {
        // only an index the seek cannot run on is answered by the walk; any other error fails the slice, as it does for every statement here
        if (!noSuchIndex(error)) throw error;
        indexUnusable(db, FLOW_JOB_INDEX);
        return st(db, FLOW_JOB).get() as JobRow | undefined;
      }
      return id === null || id === undefined ? undefined : st(db, FLOW_JOB_ONE).get(id as number) as JobRow | undefined;
    }
    return st(db, FLOW_JOB).get() as JobRow | undefined;
  }
  for (let after = 0; ;) {
    const row = st(db, FLOW_JOB_AFTER).get(after) as JobRow | undefined;
    if (!row || !backedOff(db, Number(row.revoke_id))) return row;
    after = Number(row.revoke_id);
  }
}
const ACTIVE_JOB_ONE = "SELECT revoke_id,kind,root,root_lsn,started_lsn,phase,cursor,state FROM memory_revoke_jobs WHERE state IN ('active','undoing') AND revoke_id=?";
/** One marker slice (caller's transaction): the oldest revoke with work moves within the budget. True when it did work; false when no
 * revoke waits or every waiting one is held by its bookkeeping job (the runner then runs that job). */
/** The flip drain (revoke-commit.ts drainFlipsIntoBulk: one audience bulk per drain; set there, which imports this module). A `var` with no
 * initializer: revoke-commit.ts may set it while this module is still being evaluated (the lineage-write -> revoke-commit import cycle),
 * when a `let` would still be in its temporal dead zone and an initializer would later overwrite the value. */
// eslint-disable-next-line no-var
var drainFlips: ((db: DatabaseSync, limit: number, fits: (cost: number, first: boolean) => boolean) => number) | undefined;
/** The rows committing the oldest queued flip writes, its bulk's opening included (revoke-commit.ts receiptCommitCost); 0 when none waits. */
// eslint-disable-next-line no-var
var headFlipCostOf: ((db: DatabaseSync) => number) | undefined;
export function setFlipDrain(drain: (db: DatabaseSync, limit: number, fits: (cost: number, first: boolean) => boolean) => number, headCost?: (db: DatabaseSync) => number): void {
  drainFlips = drain;
  if (headCost) headFlipCostOf = headCost;
}
/** Rows the oldest queued receipt flip's commit writes (0: no flip waits). revoke-budget.ts admits a slice only with room for it. */
export function headFlipCost(db: DatabaseSync): number {
  try { return hasWritetime(db) ? Math.max(headFlipCostOf ? headFlipCostOf(db) : 0, foldHooks ? foldHooks.need(db) : 0) : 0; } catch { return 0; }
}
/** Receipt flips alone: unrelated fold work must not size targeted settlement. */
export function receiptFlipCost(db: DatabaseSync): number {
  try { return hasWritetime(db) && headFlipCostOf ? headFlipCostOf(db) : 0; } catch { return 0; }
}
/** One fold slice's view of the marker's budget (revoke-fold.ts). */
export type FoldBudget = { rows: () => number; spend: (n: number) => void; exhausted: () => boolean; fits: (cost: number, first: boolean) => boolean };
/** The revoke fold (revoke-fold.ts, 1.0.3 REVOKE-FOLD-DESIGN): `slice` moves a seeding fold bulk or opens one (null: no fold work this
 * slice); `need`: rows its next indivisible step writes (0: none); `pending`: a fold bulk is still seeding. Set there, as setFlipDrain is. */
export type FoldHooks = { slice: (db: DatabaseSync, budget: FoldBudget) => boolean | "blocked" | null; need: (db: DatabaseSync) => number; pending: (db: DatabaseSync) => boolean };
// eslint-disable-next-line no-var
var foldHooks: FoldHooks | undefined;
export function setFoldHooks(hooks: FoldHooks): void { foldHooks = hooks; }
// The full integer-key range makes even this LIMIT 1 lookup a seek.
const flipQueued = (db: DatabaseSync) => Boolean(st(db, "SELECT 1 FROM memory_receipt_flips WHERE thread_no>=-9223372036854775808 LIMIT 1").get());
/** Changes a write-capped slice may run past its cap: more than one marker step writes (a step reads at most MARKER_SLICE_ROWS / 4 rows).
 * revoke-budget.ts holds it back from every slice's cap, so the minute's writes stay inside the budget. The first flip of a drain may use
 * it too (its whole cost is then at most the minute's room; no flip costs more than a whole minute: revoke-commit.ts receiptHoldPlan). */
export const MARKER_STEP_RESERVE = 512;
/** Options of one capped slice. `only`: an owner's inline walk (revoke-commit.ts markInline) moves only its own revoke and never drains
 * the queued flips (unrelated backlog the runner carries). */
export type MarkerSliceOptions = { only?: number; flipsOnly?: true; flowsOnly?: true; jobs?: number;
  /** 1.0.21 mem-f3 c, with `only` (revoke-budget.ts budgetedMarkerSlice, the owner's inline walk): the queued receipt flips at the head are
   * committed first, by the same drain and under the same cap and deadline as the runner's, and the owner's revoke moves only once none
   * waits. Before, one queued flip stopped every inline walk, so each commit left a job and a machine-wide window for the paced runner. The
   * order the rule needs is kept (flips before any revoke), and a flip the cap has no room for still blocks the walk (fail closed). */
  headFlips?: true };
/** 1.0.20 (fable-macmem): the most revoke jobs one paced drain slice serves (`jobs`, passed by revoke-budget.ts budgetedMarkerSlice only).
 * The walker served ONE job per slice and every slice is its own paced commit (revoke-budget.ts REVOKE_PACE: about one commit a minute
 * once its copy half is held), so a queue of N small jobs took N commits whatever room each commit had left: on the owner's file more than
 * 1000 active jobs held every thread "checking" for hours while each commit used a few of its rows. Further jobs are served in the SAME
 * transaction only while the slice's own limits have room (rows, deadline and the write cap: `exhausted`), and never past a queued flip, a
 * waiting fold or a job still in flow (each takes the next slice's first turn, as before). Each serve is the walker's whole scheduling
 * decision on the transaction's own state, so k serves in one transaction are k consecutive slices with one COMMIT: no job skips a phase, no
 * mark or pending row is written or removed that the same slices would not have, and no budget is raised. A serve that throws rolls the whole
 * slice back, as it always did; the next `soloAfterError` slices then serve one job each (the rotation has moved past the failing job, so the
 * others still progress exactly as before this change). */
export const MARKER_SLICE_JOBS = { max: 64, soloAfterError: 64 };
const soloSlices = new WeakMap<DatabaseSync, number>();
export type BlockedCause = "flip-queued" | "flip-room" | "fold-seeding" | "fold-room";
export type MarkerSliceOutcome =
  | { outcome: "progress" | "idle" }
  | { outcome: "blocked"; cause: BlockedCause };
/** One marker slice. `maxChanges` (1.0.3 revoke storm, M3): the most rows the slice may change, every write counted (marks, frontier
 * enqueues, visits, pending, hold and job rows; SQLite's total_changes(), which counts trigger writes too). It is checked between steps, so a
 * slice ends within one step of it (revoke-budget.ts holds the per-minute budget this comes from). "blocked": a receipt flip waits and the
 * cap had no room to commit it, so nothing moved (no revoke advances while a flip waits: see runMarkerSlice). */
export function markerSlice(db: DatabaseSync, rows: number = MARKER_SLICE_ROWS, ms: number = Number.POSITIVE_INFINITY, late: LateBuild | null = null, maxChanges: number = Number.POSITIVE_INFINITY, opts: MarkerSliceOptions = {}): boolean | "blocked" {
  const result = detailedSlice(db, rows, ms, late, maxChanges, opts, true);
  // The old inline API hid queued flips as idle, and its callers still depend on that return.
  return result.outcome === "blocked" ? (opts.only !== undefined && result.cause === "flip-queued" ? false : "blocked") : result.outcome === "progress";
}
/** The marker's own outcome, independent of changed rows or any reader's clearance. */
export function markerSliceDetailed(db: DatabaseSync, rows: number = MARKER_SLICE_ROWS, ms: number = Number.POSITIVE_INFINITY, late: LateBuild | null = null, maxChanges: number = Number.POSITIVE_INFINITY, opts: MarkerSliceOptions = {}): MarkerSliceOutcome {
  return detailedSlice(db, rows, ms, late, maxChanges, opts, opts.only === undefined);
}
/** Targeted completion leaves finished-job pruning to the runner. The legacy wrapper keeps its existing cleanup. */
function detailedSlice(db: DatabaseSync, rows: number, ms: number, late: LateBuild | null, maxChanges: number, opts: MarkerSliceOptions, prune: boolean): MarkerSliceOutcome {
  if (Number(opts.only !== undefined) + Number(Boolean(opts.flipsOnly)) + Number(Boolean(opts.flowsOnly)) > 1) throw new Error("MEMORY_MARKER_TARGET_CONFLICT");
  const before = upgradeWork.get(db) ?? 0;
  // WARM C-R1: one written slot per marker slice (the slice is one transaction), not per row
  const moved = withWriteSlot(db, () => runMarkerSlice(db, rows, ms, late, maxChanges, opts, prune));
  const worked = (upgradeWork.get(db) ?? 0) - before;
  // The count lives in the certificate's cursor JSON. A ready certificate's empty default cursor becomes '{...}' (the backfill no longer reads
  // it); an unstarted backfill's empty cursor is left alone, because the backfill reads any non-empty cursor as its own position.
  if (worked > 0) st(db, `UPDATE memory_lineage_cert SET cursor=json_set(CASE WHEN json_valid(cursor) THEN cursor ELSE '{}' END,
    '$.markerWork',CASE WHEN json_valid(cursor) THEN coalesce(json_extract(cursor,'$.markerWork'),0) ELSE 0 END + ?) WHERE id=1 AND (json_valid(cursor) OR ready=1)`).run(worked);
  return moved;
}
function runMarkerSlice(db: DatabaseSync, rows: number, ms: number, late: LateBuild | null, maxChanges: number, opts: MarkerSliceOptions, prune: boolean): MarkerSliceOutcome {
  if (!hasWritetime(db)) return { outcome: "idle" };
  // the slice's deadline and write cap hold from its start, the flip drain included
  const capped = Number.isFinite(maxChanges), start = capped ? totalChanges(db) : 0;
  const over = capped ? () => totalChanges(db) - start >= maxChanges : undefined;
  // an owner's inline walk removes at most a page of finished rows, inside what its cap and step reserve have left (INLINE_PRUNE)
  const pruneCap = opts.only === undefined ? undefined
    : () => Math.min(INLINE_PRUNE.rows, capped ? maxChanges + MARKER_STEP_RESERVE - (totalChanges(db) - start) : Number.POSITIVE_INFINITY);
  const budget: Budget = { rows: Math.max(1, rows), deadline: performance.now() + ms, ...(over ? { over } : {}), ...(pruneCap ? { prune: pruneCap } : {}) };
  // A queued flip's receipt is already 'revoked': v16 keeps its refs rows, but the citing page enqueues live receipts only, and its consumer
  // edges are written only when it is drained. Until then a content forget walking the items it cites would find neither, so NO revoke advances while a flip
  // waits: the flips are drained first, and a slice that cannot drain one moves nothing ("blocked"; the runner waits for room).
  if (flipQueued(db)) {
    const inlineFlips = opts.only !== undefined && opts.headFlips === true && drainFlips !== undefined;
    if ((opts.only !== undefined && !inlineFlips) || opts.flowsOnly) return { outcome: "blocked", cause: "flip-queued" };
    if (!drainFlips) return opts.flipsOnly ? { outcome: "blocked", cause: "flip-room" } : { outcome: "idle" };
    // a flip is committed only when its whole cost fits the cap and the deadline; the first of a drain may use the step reserve
    const fits = (cost: number, first: boolean) => {
      if (!first && performance.now() >= budget.deadline) return false;
      return !capped || totalChanges(db) - start + cost <= maxChanges + (first ? MARKER_STEP_RESERVE : 0);
    };
    const drained = drainFlips(db, FLIP_DRAIN_MAX, fits);
    // an owner's inline walk: its own revoke takes the NEXT slice, and only when no flip is left (the caller loops inside its deadline)
    if (inlineFlips) return drained > 0 ? { outcome: "progress" } : { outcome: "blocked", cause: "flip-queued" };
    return drained > 0 ? { outcome: "progress" } : { outcome: "blocked", cause: "flip-room" };
  }
  if (opts.flipsOnly) return { outcome: "idle" };
  if (opts.flowsOnly && st(db, SEEDING_FOLD_SQL).get()) return { outcome: "blocked", cause: "fold-seeding" };
  // Every pending job's flow phase runs before any job marks (1.0.3 revoke drain, F3). A flow phase is the cheap narrowing of the job's own
  // windows: from a '*' pending row over every thread and scope to one row per thread or scope its root can reach (its end is where the
  // design drops the '*' rows: the module header, "the flow phase ends the '*' pending rows at once"). Only the order across jobs changes,
  // never a job's own phases: each job still narrows, then marks, holds and tidies in that order, and its pending rows stay until its
  // last mark (REVOKE-STORM-DESIGN-M M1: the pending windows and the flow narrowing as they are; M3: bounded slices under the budget;
  // M4: each existing job finishes as it is). No job's marks read another job's flow rows, so marking later withholds no less. The queued
  // flips still go first (above), and an owner's inline walk (`only`) still moves only its own revoke.
  // The revoke fold (1.0.3 REVOKE-FOLD-DESIGN F1.1): after the flips, before any job's flow or marks. A seeding fold bulk takes the marker's
  // turn (no slice advances a member while its rows are copied); at listen, and in the runner when two or more flow-phase bulks wait, the
  // cohorts are tested and one is folded per slice. An owner's inline walk never folds.
  if (opts.only === undefined && !opts.flowsOnly && foldHooks) {
    const folded = foldHooks.slice(db, {
      rows: () => budget.rows, spend: n => spend(budget, n), exhausted: () => exhausted(budget),
      // a step's whole cost must fit the cap; the slice's first step may use the step reserve (as the first flip of a drain does)
      fits: (cost, firstStep) => !capped || totalChanges(db) - start + cost <= maxChanges + (firstStep ? MARKER_STEP_RESERVE : 0),
    });
    if (folded !== null) return folded === "blocked" ? { outcome: "blocked", cause: "fold-room" } : { outcome: folded ? "progress" : "idle" };
  }
  // The settle caller must validate this oldest job in the same transaction (C12). A tick must return before selecting another job,
  // whose eligibility has not been checked, even when there is room left after the selected flow phase finishes.
  if (opts.flowsOnly) {
    const id = st(db, ACTIVE_FLOW_SQL).get()?.revoke_id;
    const flow = id === undefined ? undefined : st(db, ACTIVE_JOB_ONE).get(id) as JobRow | undefined;
    return { outcome: flow && advance(db, { ...flow, revoke_id: Number(flow.revoke_id) }, budget, late, true) === "progress" ? "progress" : "idle" };
  }
  if (opts.only === undefined) {
    // V10: the oldest flow job that is not sitting out a failure; one that throws here is charged its backoff and the next slice passes it
    for (let flow = flowJob(db); flow; flow = flowJob(db)) {
      const job = { ...flow, revoke_id: Number(flow.revoke_id) } as JobRow;
      served(db, job.revoke_id, () => advance(db, job, budget, late, true));
      if (exhausted(budget)) return { outcome: "progress" };
    }
  }
  if (opts.only === undefined && REVOKE_COVER.enabled) {
    if (!walkerSlice(db, budget, late)) return { outcome: "idle" };
    const solo = soloSlices.get(db) ?? 0;
    if (solo > 0) soloSlices.set(db, solo - 1);
    const most = solo > 0 ? 1 : Math.max(1, Math.min(Math.floor(opts.jobs ?? 1), MARKER_SLICE_JOBS.max));
    // what would take the next slice's first turn ends this one: a queued flip, a fold (unreadable counts as waiting) or a job still in flow
    const preempted = () => { try { return flipQueued(db) || Boolean(foldHooks?.pending(db)) || Boolean(flowJob(db)); } catch { return true; } };
    try {
      // A late-build page uses the remaining row allowance without debiting it.
      for (let served = 1; served < most && !budget.lateBuildAttempted && !exhausted(budget) && !preempted(); served++) {
        chargeReleaseWork();
        if (!walkerSlice(db, budget, late)) break;
      }
    } catch (error) { soloSlices.set(db, MARKER_SLICE_JOBS.soloAfterError); throw error; }
    return { outcome: "progress" };
  }
  // an owner's inline walk (`only`) is asked for by name and always tried; the queue passes over a job sitting out a failure (V10, queuedJobs)
  for (const row of opts.only === undefined ? queuedJobs(db, "queue") : st(db, ACTIVE_JOB_ONE).all(opts.only) as unknown as JobRow[]) {
    if (opts.only !== undefined) chargeReleaseWork();
    const job = { ...row, revoke_id: Number(row.revoke_id) } as JobRow;
    if (served(db, job.revoke_id, () => advance(db, job, budget, late, false, false, prune)) === "progress") return { outcome: "progress" };
  }
  return { outcome: "idle" };
}

// ---- the walker (DRAIN-104 2.6): after the flips, the fold and every flow phase. Undoing jobs first, oldest first; then content jobs in
// round robin, alternating with audience slices; audience slices alternate (the parity bit) between the walker (the active audience job in
// phase mark with the greatest walk cap, persisted, sticky while active) and the others in round robin, which only skip under cover. One job
// per slice; a class with nothing to progress gives the slice to the next. The rotation advances BEFORE a candidate is served, so one that
// throws (the slice rolls back) is not the next slice's candidate.
type Rotation = { lastContent: number; lastOther: number; audienceTurn: boolean; parity: boolean };
const rotations = new WeakMap<DatabaseSync, Rotation>();
const JOB_COLS = "revoke_id,kind,root,root_lsn,started_lsn,phase,cursor,state";
const asJob = (row: Record<string, unknown>) => ({ ...row, revoke_id: Number(row.revoke_id) } as unknown as JobRow);
/** A coverable job's rank as the walker (SELF-OVERLOAD-105 item 1): a deletion outranks every audience job (its content marks cover both
 * classes, an audience job's cover only its own), then the greater walk cap. Ties: the lowest id (the query order). */
const walkerRank = (db: DatabaseSync, job: JobRow): [number, number] => [isAudience(db, job.revoke_id) ? 0 : 1, walkCap(job)];
const outranks = (a: [number, number], b: [number, number]) => a[0] > b[0] || (a[0] === b[0] && a[1] > b[1]);
/** The walker: the persisted id when it names an active coverable job in phase mark, hold or tidy that no coverable job in mark outranks;
 * else the active coverable job in phase mark of the highest rank, persisted as the reserved reached row (WALKER_REVOKE, 'walker'). */
const WALKER_CANDIDATES = 64;
/** q1024-catchupwork: optionalIndexReady, remembered against the file's schema cookie. The walker asked sqlite_schema (a scan of the
 * whole schema table, no index on name) twice a slice. PRAGMA schema_version moves with every CREATE or DROP on any connection, so an
 * index built by the worker after listen, or dropped, is seen at the next slice; a cookie that cannot be read asks the schema as before.
 * A remembered answer can only be wrong after this connection rolled a schema change back and the cookie later reached the same
 * value again with nothing asked in between. Remembered "ready" for an index that is not there: the statement naming it fails, the
 * caller notes it (indexUnusable) and takes its path without the index. Remembered "not ready" for one that is there: the path
 * without the index (the one every start takes until the worker has built it) until the schema next changes. */
const indexReadyMemo = new WeakMap<DatabaseSync, Map<string, { cookie: number; ready: boolean }>>();
/** A statement naming the index failed: not ready until the schema changes, whatever was remembered. */
function indexUnusable(db: DatabaseSync, name: string): void {
  const held = indexReadyMemo.get(db)?.get(name);
  if (held) held.ready = false;
}
const noSuchIndex = (error: unknown) => /no such index/i.test(error instanceof Error ? error.message : String(error));
const WALKER_INDEX = "memory_revoke_jobs_mark_cap";
function indexReady(db: DatabaseSync, name: string): boolean {
  let cookie = Number.NaN;
  try { cookie = Number(st(db, "PRAGMA schema_version").get()?.schema_version); } catch { cookie = Number.NaN; }
  if (!Number.isSafeInteger(cookie)) return optionalIndexReady(db, name);
  let memo = indexReadyMemo.get(db);
  if (!memo) indexReadyMemo.set(db, memo = new Map());
  const held = memo.get(name);
  if (held && held.cookie === cookie) return held.ready;
  const ready = optionalIndexReady(db, name);
  memo.set(name, { cookie, ready });
  return ready;
}
function walkerJob(db: DatabaseSync): JobRow | undefined {
  const held = st(db, `SELECT from_lsn AS j FROM memory_revoke_reached WHERE revoke_id=${WALKER_REVOKE} AND thread_id='walker'`).get()?.j;
  const heldRow = held !== undefined && held !== null ? st(db, `SELECT ${JOB_COLS} FROM memory_revoke_jobs WHERE revoke_id=? AND state='active' AND phase IN ('mark','hold','tidy') AND ${coverableIn()}`).get(Number(held)) : undefined;
  // Missing index never triggers a foreground scan. walkerSlice permits an
  // ordinary bounded walk when no held walker can provide cover.
  if (!indexReady(db, WALKER_INDEX)) return heldRow ? asJob(heldRow) : undefined;
  let best: JobRow | undefined, bestRank: [number, number] = [Number.NEGATIVE_INFINITY, Number.NEGATIVE_INFINITY];
  // LIMIT applies to raw jobs BEFORE eligibility filtering or audience probes.
  // Overflow chooses the best seen: cover, never selection optimality, proves a skip.
  let rows: ReturnType<StatementSync["all"]>;
  try { rows = st(db, `SELECT ${JOB_COLS} FROM memory_revoke_jobs INDEXED BY memory_revoke_jobs_mark_cap WHERE state='active' AND phase='mark' ORDER BY started_lsn DESC,revoke_id ASC LIMIT ${WALKER_CANDIDATES}`).all(); }
  catch (error) {
    // the schema names the index but the pick cannot run on it: as when it is missing (walkerSlice asks again and walks without it)
    if (!noSuchIndex(error)) throw error;
    indexUnusable(db, WALKER_INDEX);
    return heldRow ? asJob(heldRow) : undefined;
  }
  for (const row of rows) {
    chargeReleaseWork();
    const job = asJob(row);
    const audience = isAudience(db, job.revoke_id);
    if (!audience && !isDeletionJob(job)) continue;
    const rank: [number, number] = [audience ? 0 : 1, walkCap(job)];
    if (outranks(rank, bestRank) || (rank[0] === bestRank[0] && rank[1] === bestRank[1] && job.revoke_id < best!.revoke_id)) { best = job; bestRank = rank; }
  }
  // sticky only while no coverable job in mark outranks it: a higher rank covers the held walker's work, so it walks instead (1.0.3 drain reopen)
  if (heldRow) { const job = asJob(heldRow); if (!best || !outranks(bestRank, walkerRank(db, job))) return job; }
  if (best) st(db, `INSERT OR REPLACE INTO memory_revoke_reached(revoke_id,thread_id,from_lsn) VALUES(${WALKER_REVOKE},'walker',?)`).run(best.revoke_id);
  else if (held !== undefined && held !== null) st(db, `DELETE FROM memory_revoke_reached WHERE revoke_id=${WALKER_REVOKE}`).run();
  return best;
}
/** Round robin over `sql`'s jobs (revoke_id order): the first with revoke_id > last, wrapping, that progresses. */
function roundRobin(db: DatabaseSync, sql: string, args: unknown[], last: () => number, set: (id: number) => void, serve: (job: JobRow) => Step, eligible: (job: JobRow) => boolean = () => true): boolean {
  const after = st(db, `${sql} AND revoke_id>? ORDER BY revoke_id LIMIT 16`).all(...args as never[], last());
  const wrap = after.length < 16 ? st(db, `${sql} AND revoke_id<=? ORDER BY revoke_id LIMIT ?`).all(...args as never[], last(), 16 - after.length) : [];
  for (const row of [...after, ...wrap]) {
    chargeReleaseWork();
    const job = asJob(row);
    set(job.revoke_id); // advanced for every raw candidate, including the other class
    if (!eligible(job) || backedOff(db, job.revoke_id)) continue;
    if (served(db, job.revoke_id, () => serve(job)) === "progress") return true;
  }
  return false;
}
function walkerSlice(db: DatabaseSync, budget: Budget, late: LateBuild | null): boolean {
  const note = (job: JobRow, cls: "undo" | "content" | "walker" | "others") => { if (COVER_TRACE.on) COVER_TRACE.served.push({ job: job.revoke_id, cls }); };
  // V10: an undo that failed sits out; the jobs behind it move, however many sit out (queuedJobs)
  for (const job of queuedJobs(db, "undoing")) {
    note(job, "undo");
    if (served(db, job.revoke_id, () => advance(db, job, budget, late)) === "progress") return true;
  }
  let rot = rotations.get(db);
  if (!rot) rotations.set(db, rot = { lastContent: 0, lastOther: 0, audienceTurn: false, parity: false });
  const audienceFirst = rot.audienceTurn, walkerFirst = !rot.parity;
  rot.audienceTurn = !rot.audienceTurn;
  if (audienceFirst) rot.parity = !rot.parity;
  const walker = walkerJob(db);
  if (!indexReady(db, WALKER_INDEX)) {
    if (walker && !backedOff(db, walker.revoke_id)) { note(walker, "walker"); if (served(db, walker.revoke_id, () => advance(db, walker, budget, late)) === "progress") return true; }
    // Ordinary round robin considers every active job: no audience/coverability
    // predicate can scan an arbitrarily long ineligible active prefix first.
    return roundRobin(db, `SELECT ${JOB_COLS} FROM memory_revoke_jobs WHERE state='active' AND revoke_id<>?`, [walker?.revoke_id ?? 0],
      () => rot!.lastOther, id => { rot!.lastOther = id; }, job => {
        note(job, isAudience(db, job.revoke_id) || isDeletionJob(job) ? "others" : "content");
        return advance(db, job, budget, late);
      });
  }
  const content = () => roundRobin(db, `SELECT ${JOB_COLS} FROM memory_revoke_jobs WHERE state='active'`, [],
    () => rot!.lastContent, id => { rot!.lastContent = id; }, job => { note(job, "content"); return advance(db, job, budget, late); }, job => !isAudience(db, job.revoke_id) && !isDeletionJob(job));
  // a walker in hold returning "wait" is passed over for this slice and stays the walker
  const walk = () => { if (!walker || backedOff(db, walker.revoke_id)) return false; note(walker, "walker"); return served(db, walker.revoke_id, () => advance(db, walker, budget, late)) === "progress"; };
  const others = () => roundRobin(db, `SELECT ${JOB_COLS} FROM memory_revoke_jobs WHERE state='active' AND revoke_id<>?`, [walker?.revoke_id ?? 0],
    () => rot!.lastOther, id => { rot!.lastOther = id; }, job => { note(job, "others"); return advance(db, job, budget, late, false, walker !== undefined); }, job => isAudience(db, job.revoke_id) || isDeletionJob(job));
  const audience = walkerFirst ? [walk, others] : [others, walk];
  for (const take of audienceFirst ? [...audience, content] : [content, ...audience]) if (take()) return true;
  return false;
}
/** Whether any revoke still has work (a start-up VACUUM and the idle wait both wait for it). */
export function markerWorkPending(db: DatabaseSync): boolean {
  try { return hasWritetime(db) && (Boolean(st(db, "SELECT 1 FROM memory_revoke_jobs WHERE state IN ('active','undoing') LIMIT 1").get()) || Boolean(st(db, "SELECT 1 FROM memory_receipt_flips WHERE thread_no>=-9223372036854775808 LIMIT 1").get()) || Boolean(foldHooks?.pending(db))); }
  catch { return false; }
}
