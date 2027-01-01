// SPDX-License-Identifier: AGPL-3.0-or-later
// The serving thread's lock budgets (database.ts invariants 1, 2 and 4), in a leaf module: the slice runners (message tables, branch fill,
// the memory backfills) take the write lock through beginBackground without importing the whole server, and database.ts re-exports all of it.
import { isBgDeferred } from "./bg-admission.ts";
import { isCloudHome } from "./cloud-home/role.ts";
import type { DatabaseSync } from "node:sqlite";
import { currentBusy, ioBudget, noteBusyTimeout, setBusyWitness } from "./io-budget.ts";
import { oldestLongOp, rateLimited } from "./observe.ts";

/** How long an owner-clicked action keeps trying in the owner write line (retryWhileBusy) before it answers 503 "Busy for a moment". */
export const OWNER_BUSY_MS = 5000;
/** How long an owner's message keeps its place in the owner write line before the send is answered busy (the client then sends it again). */
export const OWNER_SEND_QUEUE_MS = 30_000;
/** What every handle opens with and what a call with no budget waits, on the serving thread (one synchronous wait, kept short). */
export const DEFAULT_BUSY_MS = 1000;
/** Background memory work gives up after this and tries later: no error state, no attempt spent. */
export const BACKGROUND_BUSY_MS = 50;
/** Work that runs on behalf of the memory worker, the idle notebook steps, an after-listen step and the boot recoveries it starts, and the recovery
 * scheduler's passes takes the background budget without asking (transactions, autocommit writes and bare BEGINs alike: io-budget.ts lowerForHold). */
const BACKGROUND_SOURCES: ReadonlySet<string> = new Set(["memory-worker", "memory-idle", "memory-notebook", "owner-notebook", "memory-boot-recovery", "startup", "recovery"]);
/** Whether the ambient I/O source is a background one (its writes take BACKGROUND_BUSY_MS). */
export function backgroundSourceNow(): boolean { return BACKGROUND_SOURCES.has(ioBudget.currentSource() ?? ""); }
export { currentBusy };

/** The database was locked past the caller's budget. Background callers treat it as "try later" (no error state, no attempt
 * spent); owner actions surface it as a retryable 503 (code DATABASE_BUSY, Retry-After) with a plain sentence, never a 500 and never a 409 (which clients read as a conflict). */
export class DatabaseBusyError extends Error {
  readonly status = 503;
  readonly code = "DATABASE_BUSY";
  readonly op: string;
  readonly waitedMs: number;
  // (no parameter properties: the server runs as TypeScript with types stripped, which cannot express them)
  constructor(op: string, waitedMs: number, message = "Busy for a moment, try again") { super(message); this.op = op; this.waitedMs = waitedMs; }
}
/** What the owner does once space is free (MAIN-RULING 2026-12-06T17:52:12Z (1)): a Cloud home cannot be restarted by hand, so its line names the Fix it button on the Murage Cloud page. */
export const CLOUD_HOME_FREE_SPACE_STEP = "Free some space, then press Fix it on your Murage Cloud page.";
/** The owner's words for a read-only start (MAIN ruling 1, exact): the Inbox line, the one notice and every read-only refusal's `error`. */
export const READ_ONLY_OWNER_COPY = `Your disk is almost full. Chats are read-only. ${isCloudHome() ? CLOUD_HOME_FREE_SPACE_STEP : "Free some space, then restart Murage."}`;
/** The words for a refusal by the runtime disk floor in a normal start (nothing turned away is kept). */
export const DISK_FLOOR_OWNER_COPY = "Your disk is almost full. Free some space to make changes again.";
/** A write refused because the disk is low: the worker's floor verdict (op "disk-floor") or a read-only start (op "read-only-start"). It stays a
 * DatabaseBusyError (one 503 path) but keeps its own type through every wrapper, so a boot step can tell low disk from a lock. */
export class DiskFloorRefusal extends DatabaseBusyError {
  constructor(op: "disk-floor" | "read-only-start" | "start-migration") {
    super(op, 0);
    this.message = op === "disk-floor" ? DISK_FLOOR_OWNER_COPY : READ_ONLY_OWNER_COPY;
  }
}
/** SQLITE_IOERR_WRITE, _TRUNCATE, _SHMSIZE, _SHMMAP: what a full disk looks like when SQLite cannot grow its shared-memory or log file. */
const LOW_DISK_IOERR = new Set([778, 1546, 4874, 5386]);
/** Low disk, from any layer: the floor or read-only refusal, SQLite's SQLITE_FULL (13 in the low byte) or the OS's ENOSPC. A wrapper is followed
 * (LOWDISK-DESIGN rev3a DESIGN 1): RosterPostCommitError keeps the SQLite error only in `.original`, DataDirLeaseError keeps the ENOSPC only in
 * `.ioCause.errno`, and `new Error(..., { cause })` in `.cause`; at most 8 levels. */
export function isLowDisk(error: unknown, depth = 0): boolean {
  if (error instanceof DiskFloorRefusal) return true;
  const e = error as { errcode?: unknown; code?: unknown; errno?: unknown; syscall?: unknown; original?: unknown; cause?: unknown; ioCause?: unknown } | null;
  if (!e || typeof e !== "object") return false;
  if (typeof e.errcode === "number" && (e.errcode & 0xff) === 13) return true;
  // IOERR extended codes SQLite raises when the disk has no room for the -shm or -wal file it must create or extend (a start at 0 bytes free).
  if (typeof e.errcode === "number" && LOW_DISK_IOERR.has(e.errcode)) return true;
  // fs.watch reports the inotify watch limit as ENOSPC too (syscall "watch"): that is not the disk.
  if ((e.code === "ENOSPC" || e.errno === "ENOSPC") && e.syscall !== "watch") return true;
  if (depth >= 8) return false;
  return [e.original, e.cause, e.ioCause].some(inner => inner !== undefined && inner !== error && isLowDisk(inner, depth + 1));
}
/** Seconds a client should wait before it repeats a request that met DatabaseBusyError (the Retry-After header). */
export const DATABASE_BUSY_RETRY_AFTER_S = 1;
export function isDatabaseBusy(error: unknown): boolean {
  if (error instanceof DatabaseBusyError || isBgDeferred(error)) return true;
  const e = error as { errcode?: unknown; message?: unknown } | null;
  if (!e || typeof e !== "object") return false;
  // SQLITE_BUSY is 5; its extended codes (517 snapshot, 261 recovery) keep 5 in the low byte.
  if (typeof e.errcode === "number" && (e.errcode & 0xff) === 5) return true;
  return typeof e.message === "string" && /database is locked|SQLITE_BUSY/i.test(e.message);
}
/** A lock another writer holds (not low disk, not a read-only start): what waiting and trying again can cure. */
export function isLockBusy(error: unknown): boolean { return isDatabaseBusy(error) && !isLowDisk(error) && !isBgDeferred(error); }
/** The same write can finish when the lock clears or space returns. */
export function isStorableLater(error: unknown): boolean { return isLockBusy(error) || isLowDisk(error); }
/** The owner write line (1.0.25 S5, FRICTION P5): an owner write that meets a held lock waits here and tries again, oldest first, with the
 * event loop free between tries, until it commits or budgetMs passes (then the lock error goes out as before). While the line holds a write,
 * a new one joins behind it, so two messages never swap places. Only for writes that commit in one step or are idempotent (a send id).
 * No try is made during a rewrite of the whole file (holdWritersForRewrite), up to the same budget: it lets the lock go before its log is
 * copied, and a commit that slipped in there waited for all of that on the serving thread (5 to 6 s on a slow disk). */
let ownerLine: Promise<unknown> | null = null;
export async function retryWhileBusy<T>(run: () => Promise<T> | T, budgetMs: number): Promise<T> {
  if (!ownerLine && !rewriting) {
    try { return await run(); }
    catch (error) { if (!isLockBusy(error)) throw error; }
  }
  const deadline = performance.now() + budgetMs;
  const tryUntilDone = async (): Promise<T> => {
    for (let delay = 50; ; delay = Math.min(delay * 2, 400)) {
      if (rewriting) await writerGateWithin(deadline - performance.now());
      try { return await run(); }
      catch (error) { if (!isLockBusy(error) || performance.now() + delay > deadline) throw error; }
      await new Promise(resolve => setTimeout(resolve, delay));
    }
  };
  const mine = (ownerLine ?? Promise.resolve()).then(tryUntilDone);
  const tail = mine.catch(() => undefined);
  ownerLine = tail;
  void tail.then(() => { if (ownerLine === tail) ownerLine = null; });
  return mine;
}
/** A hold on the writer lock that write-bearing requests wait out ASYNCHRONOUSLY (awaitWriterGate, before their first
 * mutation), so the event loop stays free and /api/health and reads keep answering. The revocation index build no longer
 * takes it (it writes in slices of a few tens of milliseconds, revocation-index.ts); it stays as the one place a future
 * long writer would declare itself. The synchronous busy wait is deliberately not raised. */
let writerGate: { promise: Promise<void>; release: () => void } | null = null;
export function holdWritersForIndexBuild(on: boolean) {
  if (on && !writerGate) {
    let release!: () => void;
    const promise = new Promise<void>(resolve => { release = resolve; });
    writerGate = { promise, release };
  } else if (!on && writerGate) {
    const gate = writerGate; writerGate = null; gate.release();
  }
}
/** The same hold for a rewrite of the whole file (VACUUM), which the owner write line waits out without a try. */
let rewriting = false;
export function holdWritersForRewrite(on: boolean) { rewriting = on; holdWritersForIndexBuild(on); }
/** True while a writer hold is in force. */
export function writersHeldForIndexBuild(): boolean { return writerGate !== null; }
/** Resolves when no writer hold is in force; at once when none is. */
export function awaitWriterGate(): Promise<void> { return writerGate ? writerGate.promise : Promise.resolve(); }
/** The longest an owner-foreground write waits for a writer hold. Past it the write goes on and meets the lock as a
 * retryable "busy" (DATABASE_BUSY, 503 with Retry-After), never a hang. */
export const FOREGROUND_GATE_MAX_MS = 3000;
/** Called by every foreground path that is about to write messages.db (an authenticated request, a turn start, a room turn,
 * a channel delivery, Stop/Cancel). Waits (bounded) while a writer hold is in force; with none it costs nothing. */
export async function awaitWriterGateForeground(site?: string): Promise<void> {
  if (!writerGate) return;
  if (site) namedGateWaits.set(site, (namedGateWaits.get(site) ?? 0) + 1);
  try { await writerGateWithin(FOREGROUND_GATE_MAX_MS); }
  finally {
    if (site) { const left = (namedGateWaits.get(site) ?? 1) - 1; if (left > 0) namedGateWaits.set(site, left); else namedGateWaits.delete(site); }
  }
}
/** Until no writer hold is in force, `ms` at most; at once when none is. */
async function writerGateWithin(ms: number): Promise<void> {
  if (!writerGate || ms <= 0) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const ceiling = new Promise<void>(resolve => { timer = setTimeout(resolve, ms); timer.unref?.(); });
  try { await Promise.race([writerGate.promise, ceiling]); }
  finally { if (timer) clearTimeout(timer); }
}
/** How many waits are in at each named gate: a count, so two overlapping waits at one site keep the mark until both end. */
const namedGateWaits = new Map<string, number>();
/** True while the named gate is waiting out a hold: what a test reads to know a route has reached that gate and no other. */
export function waitingAtWriterGate(site: string): boolean { return (namedGateWaits.get(site) ?? 0) > 0; }
/** POST routes that only read: they never touch messages.db, so a writer hold has nothing to protect them from. Exact method+path, never a prefix. */
const READ_ONLY_POSTS: ReadonlySet<string> = new Set(["POST /api/teams/export"]);
/** The request-level gate: an owner write ends the index build and waits (bounded) for the lock; GET, HEAD and OPTIONS (health, reads, static files)
 * and the listed read-only POSTs never wait. */
/** A request that may write: not GET/HEAD/OPTIONS and not a listed read-only POST (exact method+path). */
export function isWriteRequest(method: string | undefined, path?: string): boolean {
  if (method === "GET" || method === "HEAD" || method === "OPTIONS") return false;
  return !(method === "POST" && path !== undefined && READ_ONLY_POSTS.has(`POST ${path}`));
}
export function gateWriteRequest(method: string | undefined, path?: string): Promise<void> {
  if (method === "GET" || method === "HEAD" || method === "OPTIONS") return Promise.resolve();
  if (method === "POST" && path !== undefined && READ_ONLY_POSTS.has(`POST ${path}`)) return Promise.resolve();
  // The interrupt route gates ordinary writes after parsing the requested scope.
  if (method === "POST" && path && /^\/api\/bots\/[\w-]+\/interrupt$/.test(path)) return Promise.resolve();
  return awaitWriterGateForeground();
}
/** Sets the lock wait of a handle (cached, so a repeat costs nothing). Callers that lower it restore DEFAULT_BUSY_MS in a finally. */
export function setBusy(db: DatabaseSync, requested: number) {
  if (currentBusy(db) === requested) return;
  db.exec(`PRAGMA busy_timeout=${requested}`);
  noteBusyTimeout(db, requested);
}
export function noteBusy(op: string, waited: number) {
  // the process's own declared writer (a VACUUM, a CREATE INDEX) is named as such, never as another process
  rateLimited(`sqlite-busy:${op}`, 60_000, suppressed => `[sqlite] busy op=${op} waited=${Math.round(waited)} holder=${writersHeldForIndexBuild() ? "writer-hold" : oldestLongOp() ?? "other-process"}${suppressed ? ` more=${suppressed}` : ""}`);
}

/** Handles whose commit a background slice made with synchronous=NORMAL; FULL comes back when the transaction ends (io-budget.ts calls
 * transactionEnded) or, for a handle the instrumentation does not wrap, on the next microtask. A WAL commit under NORMAL does not fsync
 * under the write lock (the checkpoint does it, outside the lock); a power cut can only lose a slice, which is resumable from its cursor. */
const relaxed = new WeakSet<object>();
function restoreSynchronous(db: DatabaseSync): void {
  if (!relaxed.has(db)) return;
  try {
    if (!db.isOpen) { relaxed.delete(db); return; }
    if (db.isTransaction) { setImmediate(() => restoreSynchronous(db)); return; }
    db.exec("PRAGMA synchronous=FULL");
  } catch { /* closed meanwhile */ }
  relaxed.delete(db);
}
function relaxSynchronous(db: DatabaseSync): void {
  if (relaxed.has(db) || db.isTransaction) return;
  try { db.exec("PRAGMA synchronous=NORMAL"); } catch { return; }
  relaxed.add(db);
  queueMicrotask(() => restoreSynchronous(db));
}
setBusyWitness({ defaultMs: DEFAULT_BUSY_MS, holdMs: BACKGROUND_BUSY_MS, held: () => writersHeldForIndexBuild(), background: backgroundSourceNow, transactionEnded: db => restoreSynchronous(db as DatabaseSync) });

/** BEGIN IMMEDIATE for background work on the serving thread: waits up to the caller's allowance, then throws DatabaseBusyError (callers
 * treat it as "try later"); the handle's usual wait is back either way. Resumable slices use NORMAL until the transaction ends.
 * A recovery step that deletes the source after copying it to another file needs FULL. Never for an owner request. */
let backgroundBeginAdmission: (() => void) | null = null;
/** wal-maintenance.ts registers its start-time background gate (DESIGN-M300-FIRSTOPEN-WAL-1026 C3) here; it throws BgDeferred ("try later"). */
export function setBackgroundBeginAdmission(fn: (() => void) | null): void { backgroundBeginAdmission = fn; }
export function beginBackground(db: DatabaseSync, op: string, waitMs = BACKGROUND_BUSY_MS, synchronous: "NORMAL" | "FULL" = "NORMAL"): void {
  backgroundBeginAdmission?.();
  if (synchronous === "FULL") db.exec("PRAGMA synchronous=FULL");
  else relaxSynchronous(db);
  setBusy(db, waitMs);
  const started = performance.now();
  try { db.exec("BEGIN IMMEDIATE"); }
  catch (error) {
    restoreSynchronous(db);
    if (isDatabaseBusy(error)) { const waited = performance.now() - started; noteBusy(op, waited); throw new DatabaseBusyError(op, waited); }
    throw error;
  }
  finally { try { setBusy(db, DEFAULT_BUSY_MS); } catch { /* handle closed */ } }
}
/** Foreground settlement shares the background lock ceiling, but keeps FULL durability. */
export const SETTLE_LOCK_MS = BACKGROUND_BUSY_MS;

/** The caller owns transaction cleanup, including when timeout restoration throws after BEGIN succeeded.
 * A failed BEGIN keeps its original error even if restoring the usual timeout also fails. */
export function beginBounded(db: DatabaseSync, op: string, waitMs: number): void {
  const wholeMs = Math.floor(waitMs);
  if (!(wholeMs >= 1)) throw new RangeError("beginBounded requires a wait allowance of at least 1 ms");
  const boundedMs = Math.min(wholeMs, SETTLE_LOCK_MS);
  let failed = false;
  const started = performance.now();
  try {
    setBusy(db, boundedMs);
    db.exec("BEGIN IMMEDIATE");
  } catch (error) {
    failed = true;
    if (isDatabaseBusy(error)) {
      const waited = performance.now() - started;
      noteBusy(op, waited);
      throw new DatabaseBusyError(op, waited);
    }
    throw error;
  } finally {
    try { setBusy(db, DEFAULT_BUSY_MS); }
    catch (error) { if (!failed) throw error; }
  }
}

/** An autocommit write of background work on a handle (a slice runner's progress mark): within BACKGROUND_BUSY_MS, then DatabaseBusyError
 * ("try later"); the handle's usual wait is back either way. */
export function backgroundWrite<T>(db: DatabaseSync, op: string, run: () => T): T {
  setBusy(db, BACKGROUND_BUSY_MS);
  const started = performance.now();
  try { return run(); }
  catch (error) {
    if (isDatabaseBusy(error) && !(error instanceof DatabaseBusyError)) { const waited = performance.now() - started; noteBusy(op, waited); throw new DatabaseBusyError(op, waited); }
    throw error;
  } finally { try { setBusy(db, DEFAULT_BUSY_MS); } catch { /* handle closed */ } }
}
/** BEGIN IMMEDIATE with the wait the caller's I/O source earns: the background budget under a background source (beginBackground), the
 * handle's usual wait otherwise (an owner path, a start-up migration). For a function both kinds of caller reach. */
export function beginForSource(db: DatabaseSync, op: string): void {
  if (backgroundSourceNow()) beginBackground(db, op);
  else db.exec("BEGIN IMMEDIATE");
}
