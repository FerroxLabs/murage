// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Owners: q1022-closing-opus owns these witnesses and the batch decision (revoke-budget.ts REVOKE_IDLE_CLOSING, memory-revocation.ts tick);
// revoke-budget.ts owns the 20 MiB ledger and the pace; io-budget.ts (scperf-p1) owns the idle verdict; MAIN owns the ruling.
// MAIN-RULING 2026-11-25T13:41:53Z q1022-closing-batch: the owner deletion/revoke closing walk at the SAME rows/min (V8: closing is never
// paced per minute) writes <= 5 MB/min via fewer, bigger idle-minute transactions; held-thread time not longer; a turn during the walk is
// admitted on time; an orphan pending row (no job row) is cleared at boot/tidy; idle after the walk <= 1 MB/min.
// Every row drives the real runner (memory-revocation.ts wakeMemoryRevocation) on a real WAL file. The idle verdict is the only input the
// test sets (the ledger's answer, as idle-quiet-1022.test.ts does). The oracle is the file's own log: the WAL index's mxFrame and salt read
// around every COMMIT the runner issues on the handle, times the frame size (page + 24-byte header), whatever the runner's pace believes.
//   WALK      a closing walk ('*' pending row, uncertified) over N=1000 threads x 8 lines on an idle minute: log bytes a minute and rows a
//             minute, against the base figures recorded in this lane's job dir (17 MB/min class)
//   HELD      the same walk: the time the '*' window holds every thread at checking is not longer than the 8 ms runner's (base)
//   TURN      an owner turn admitted mid-walk (a real work-admission claim read by the server's own busy predicate): no runner transaction
//             after it holds the write lock longer than one 8 ms runner slice (the idle batch is 4 of them), and the walk still moves
//   WALK-05B  CLOSING-1022 (MAIN-RULING 2026-11-25T17:44:19Z): the 05b-shape walk paced to a wall-clock byte budget: every 60 s <= 5 MB over a
//             14-minute walk that completes, batching kept (log a mark <= 0.5 of the 8 ms runner's)
//   TURN-05B  turns arriving at random real times during the idle 05b walk: at most 1 in 20 waits behind closing work, none past one batch
//   FENCE-05B a turn waiting on a window while the walk waits on its byte budget gets runner commits at once (never held by the pace)
//   VACPACE-05IO q1025-vacpace (MAIN-RULING 2026-12-03T23:46:50Z): the idle 05b walk under the 05io rule (io-rows.py r3: the app's disk
//             writes, every window of 5..60 s after the warmup scaled to a minute, bar 4 MiB/min): its log plus that log's copy <= 4 MiB/min in
//             every such window, and the walk keeps walking. q1025-vacpace also restates WALK, HELD, WALK-05B and WALK-05B-RT: idle closing
//             is now the hand-back's small even steps (batch 1, REVOKE_IDLE_CLOSING 1 MiB of log a minute), so "rows a minute not below the base
//             runner", "held no longer than the base", "batching kept" and "completes inside 20 minutes" no longer hold by design (DECISIONS D5)
//   VACPACE-TRIM q1025-vacpace (ASTRA r6): twenty idle minutes of paced closing leave the wall-clock window holding only its last minutes of
//             commits, never the whole catch-up (the next live tick would drop them all at once)
//   ORPHAN    a pending row whose revoke job no longer exists is cleared at the start at listen; the store then reads non-closing and the
//             idle pause holds (0 rows written by the runner on the idle minute after)
import { createHash } from "node:crypto";
import { statSync, statfsSync } from "node:fs";
import { loadavg, tmpdir } from "node:os";
import { PerformanceObserver } from "node:perf_hooks";
import { DatabaseSync } from "node:sqlite";
import { Worker } from "node:worker_threads";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ioBudget } from "../io-budget.ts";
import { createWorkAdmission, type AdmissionClaim, type WorkAdmission } from "../work-admission.ts";
import { walIndexReader } from "../io-written.ts";
import { PENDING_ALL_SCOPES, PENDING_ALL_THREADS } from "./lineage-types.ts";
import * as runner from "./memory-revocation.ts";
import * as budget from "./revoke-budget.ts";
import { resetRevokeWriteBudget, setRevokeBudgetClock } from "./revoke-budget.ts";
import * as marker from "./revoke-marker.ts";
import { WritetimeFixture } from "./testing/writetime-fixture.ts";

const loopTurn = (): Promise<void> => new Promise(resolve => setImmediate(resolve));
let f: WritetimeFixture | null = null;
beforeEach(() => { resetRevokeWriteBudget(); });
afterEach(() => {
  vi.restoreAllMocks(); vi.useRealTimers();
  runner.stopMemoryRevocation(); setRevokeBudgetClock(); resetRevokeWriteBudget();
  f?.close(); f = null;
});
function ledgerIdle(idle: () => boolean): void {
  vi.spyOn(ioBudget, "admissionIdle").mockImplementation(idle);
  vi.spyOn(ioBudget, "nextAdmissionMs").mockReturnValue(37_000);
}
async function advance(ms: number, step = 250): Promise<void> {
  await loopTurn();
  for (let left = ms; left > 0; left -= step) { await vi.advanceTimersByTimeAsync(Math.min(step, left)); await loopTurn(); }
}
const THREADS = 1000, LINES = 8;
const SLICE_MS = Number(process.env.Q22CLO_SLICE_MS ?? "1");
/** The deleted REVOKE_IDLE_CLOSING's figures (q1026-revokestorm M06, MAIN-RULING :20617: the idle closing budget and batch are gone), kept
 * only as these rows' old bounds until each row is re-pointed to the :20081 (c) clock (CHECKLIST.md, M06 (4)). */
const OLD_IDLE = { batch: 1, rows: 8, bytesPerMinute: 256 * 1024 };
/** An owner's revoke in its mark phase whose '*' rows stand (uncertified: the whole walk is closing work), N threads x LINES line nodes. */
function walkFixture(): WritetimeFixture {
  const fx = new WritetimeFixture().cert(false);
  fx.db.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;");
  fx.job(1, 11);
  fx.db.prepare("UPDATE memory_revoke_jobs SET phase='mark',kind='line' WHERE revoke_id=1").run();
  fx.db.exec("BEGIN");
  fx.pending(PENDING_ALL_THREADS, 1, 1).pendingScope(PENDING_ALL_SCOPES, 1, 1);
  for (let t = 0; t < THREADS; t++) for (let l = 0; l < LINES; l++) marker.enqueueNode(fx.db, 1, { kind: "line", threadId: `thread-${String(t).padStart(4, "0")}`, lsn: 10 + l });
  fx.db.exec("COMMIT");
  fx.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  return fx;
}
/** The 05b real-store shape (IDLECPU-1022 Cause 1; SEANMAC-IDLE-68ed-io.log, counts only): an owner deletion (a 'thread' revoke, cause
 * delete-conversation, so the walk reads and writes the COVER_REVOKE rows) walking memory records and lines of a store that already holds
 * the marks and cover rows of many earlier deletions, keyed by random ids. Each changed row lands on its own leaf of a deep b-tree, so a
 * commit carries many pages for few rows: the field's ~3 changed rows and ~36 KB of log per changed row on the 8 ms runner. STORE rows of
 * each deny/cover table (the store's earlier deletions), RECORDS record nodes and LINES line nodes (the field's ~300:170 a minute). */
const STORE = Number(process.env.Q22CLO_STORE ?? "150000"), RECORDS = Number(process.env.Q22CLO_RECORDS ?? "3000"), LINES05 = Number(process.env.Q22CLO_LINES ?? "2000");
const SLICE05_MS = Number(process.env.Q22CLO_SLICE05_MS ?? "1.4");
const hex = (n: number, salt: string) => createHash("sha1").update(`${salt}:${n}`).digest("hex");
function walkFixture05b(): WritetimeFixture {
  const fx = new WritetimeFixture().cert(false);
  fx.db.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;");
  fx.db.exec("BEGIN");
  const line = fx.db.prepare("INSERT OR IGNORE INTO memory_deny_point(thread_id,lsn,revoke_id,mark_lsn,reason) VALUES(?,?,?,?,'delete-conversation')");
  const mem = fx.db.prepare("INSERT OR IGNORE INTO memory_deny_object(kind,id,version,revoke_id) VALUES('record',?,0,?)");
  const reached = fx.db.prepare("INSERT OR IGNORE INTO memory_revoke_reached(revoke_id,thread_id,from_lsn) VALUES(?,?,?)");
  for (let i = 0; i < STORE; i++) {
    const old = 1000 + (i % 64);
    line.run(hex(i, "t"), 10 + (i % 40), old, 10);
    mem.run(`mem-${hex(i, "m")}`, old);
    reached.run(-3, `${hex(i, "c")}${String(i).padStart(27, "0")}`, 10);
    reached.run(old, `r:mem-${hex(i, "m")}:0`, 0);
  }
  fx.db.prepare("INSERT INTO memory_revoke_jobs(revoke_id,kind,root,root_lsn,started_lsn,phase,cursor,state) VALUES(1,'thread',?,11,11,'mark','','active')").run(JSON.stringify({ cause: "delete-conversation" }));
  fx.pending(PENDING_ALL_THREADS, 1, 1).pendingScope(PENDING_ALL_SCOPES, 1, 1);
  for (let i = 0; i < Math.max(RECORDS, LINES05); i++) {
    if (i < RECORDS) marker.enqueueNode(fx.db, 1, { kind: "record", id: `mem-${hex(i, "walk-m")}`, version: 0 });
    if (i < LINES05) marker.enqueueNode(fx.db, 1, { kind: "line", threadId: hex(i, "walk-t"), lsn: 10 + (i % 8) });
  }
  fx.db.exec("COMMIT");
  fx.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  return fx;
}
const marks05 = (fx: WritetimeFixture) => Number(fx.db.prepare("SELECT (SELECT count(*) FROM memory_deny_point WHERE revoke_id=1)+(SELECT count(*) FROM memory_deny_object WHERE revoke_id=1) AS n").get()!.n);
/** CLOSING-1022 TURN-05B: turns arriving at random real times, from another thread on their own connection (a turn's write queues behind the
 * runner's write lock exactly as the server's does): every 4-20 ms for the real arrival window, BEGIN IMMEDIATE then ROLLBACK
 * (nothing written, so the runner's own log measure is never refused). Each arrival's wait runs from the moment it asks for admission, so
 * it holds the event loop's part (the runner's transaction on the thread that admits turns) as well as the wait for the lock, ms. */
type Arrivals = { waits: number[]; windows: Array<[number, number]>; admitWaits: number[]; end: number };
function turnArrivals(file: string, ms: number, admission: WorkAdmission, turn = new Int32Array(new SharedArrayBuffer(8))): Promise<Arrivals> {
  // windows: each arrival's wait on the epoch clock (performance.timeOrigin + now(), the same clock in every thread)
  // turn: [0] the turn's state (0 none, 1 asking for admission, 2 admitted and waiting for the lock), [1] how many have asked; readable while
  // the event loop is held
  const code = `const { parentPort, workerData } = require("node:worker_threads"); const { DatabaseSync } = require("node:sqlite");
    const db = new DatabaseSync(workerData.file);
    // SQLite's busy handler can sleep across several free locks on Windows. Probe continuously on this dedicated worker.
    db.exec("PRAGMA busy_timeout=0");
    const begin = db.prepare("BEGIN IMMEDIATE");
    async function run() {
      const waits = [], windows = [], admitWaits = [];
      const end = performance.now() + workerData.ms;
      while (performance.now() < end) {
        await new Promise(resolve => setTimeout(resolve, 4 + Math.random() * 16));
        if (performance.now() >= end) break;
        const admitted = new Promise(resolve => parentPort.once('message', resolve));
        const t = performance.now();
        Atomics.store(workerData.turn, 0, 1);
        Atomics.add(workerData.turn, 1, 1);
        parentPort.postMessage('admit');
        await admitted;
        try {
          const asked = performance.now();
          Atomics.store(workerData.turn, 0, 2);
          for (;;) {
            try { begin.run(); break; }
            catch (error) { if ((error.errcode & 255) !== 5 || performance.now() - asked >= 5000) throw error; }
          }
          const t2 = performance.now();
          waits.push(t2 - t);
          admitWaits.push(asked - t);
          Atomics.store(workerData.turn, 0, 0); // before the lock goes: whoever takes it next reads the true state
          windows.push([performance.timeOrigin + t, performance.timeOrigin + t2]);
          db.exec("ROLLBACK");
        } finally { parentPort.postMessage('release'); }
      }
      db.close();
      parentPort.postMessage({ waits, windows, admitWaits, end: performance.timeOrigin + end });
      parentPort.close();
    }
    void run();`;
  return new Promise((resolve, reject) => {
    const worker = new Worker(code, { eval: true, workerData: { file, ms, turn } });
    let claim: AdmissionClaim | undefined;
    worker.on("message", (event: "admit" | "release" | Arrivals) => {
      if (event === "release") { claim?.release(); claim = undefined; return; }
      if (event !== "admit") { resolve(event); return; }
      const turn = admission.admit({ kind: "owner_direct", priority: "owner", botId: "fixture-bot", threadId: "fixture-arrival",
        ownerOrigin: true, audience: { ownerAudience: true, fingerprint: "owner" }, now: Date.now() });
      if (!turn.admit) { void worker.terminate(); reject(new Error(`arrival was refused: ${turn.reason}`)); return; }
      claim = turn.claim;
      worker.postMessage("admitted");
    });
    worker.once("error", reject);
    worker.once("exit", code => { claim?.release(); reject(new Error(`arrival worker exited before reporting (${code})`)); });
  });
}
/** When each runner transaction on `db` took the write lock (BEGIN IMMEDIATE returned), on the same epoch clock as turnArrivals' windows. */
function lockTakes(db: WritetimeFixture["db"]): number[] {
  const at: number[] = [], exec = db.exec.bind(db);
  (db as { exec: (sql: string) => void }).exec = (sql: string) => { exec(sql); if (/^\s*BEGIN\s+IMMEDIATE/i.test(sql)) at.push(performance.timeOrigin + performance.now()); };
  return at;
}
/** What the turns that arrived before `endedAt` waited: each wait, the longest, and the most runner transactions begun during one wait. */
function gradeArrivals(all: Arrivals, takes: number[], endedAt: number): { waits: number[]; behind: number[]; maxWait: number; mostBehind: number } {
  const during = all.windows.map((w, i) => ({ w, wait: all.waits[i]! })).filter(x => x.w[0] < endedAt);
  const waits = during.map(x => x.wait), behind = during.map(({ w: [a, b] }) => takes.filter(t => t > a && t < b).length);
  return { waits, behind, maxWait: Math.max(0, ...waits), mostBehind: Math.max(0, ...behind) };
}
const turnAdmission = (): WorkAdmission => createWorkAdmission({ restoreReview: () => false, flags: () => ({ autonomy: true, budgets: false }), threadRunning: () => false, speakingInRoom: () => false, directThreads: () => 0, maxThreads: 3, installCardCap: 4, rootCounters: () => ({ wakes: 0, workMs: 0 }), askWouldDeadlock: () => false, reachable: () => true, dependencyOpen: () => false, claimWriterRoot: () => () => {}, now: Date.now });
/** The log bytes every COMMIT on `db` adds (frames past the previous commit's mxFrame, or all frames after a log restart), the count, and
 * each commit's bytes at its clock time. */
function commitMeter(db: WritetimeFixture["db"], now = () => Date.now()): { bytes: () => number; commits: () => number; log: Array<{ at: number; bytes: number }> } {
  const file = String(db.prepare("PRAGMA database_list").all().find(row => row.name === "main")!.file);
  const page = Number(db.prepare("PRAGMA page_size").get()!.page_size), read = walIndexReader(file);
  let bytes = 0, commits = 0;
  const log: Array<{ at: number; bytes: number }> = [];
  const exec = db.exec.bind(db);
  (db as { exec: (sql: string) => void }).exec = (sql: string) => {
    if (!/^\s*COMMIT\b/i.test(sql)) { exec(sql); return; }
    const before = read();
    exec(sql);
    const at = now();
    const after = read();
    commits++;
    const was = bytes;
    if (after && before && after.salt === before.salt) bytes += (after.mxFrame - before.mxFrame) * (page + 24);
    else if (after) bytes += after.mxFrame * (page + 24);
    else bytes += statSync(`${file}-wal`).size; // unreadable index: the whole log, an over-count
    log.push({ at, bytes: bytes - was });
  };
  const m = { bytes: () => bytes, commits: () => commits, log };
  meters.set(db, m);
  return m;
}
const meters = new WeakMap<WritetimeFixture["db"], { bytes: () => number; commits: () => number; log: Array<{ at: number; bytes: number }> }>();
const commitMeterTotal = (fx: WritetimeFixture) => meters.get(fx.db)!.bytes();
const pendingStands = (fx: WritetimeFixture) => Boolean(fx.db.prepare("SELECT 1 FROM memory_deny_pending WHERE revoke_id=1 UNION ALL SELECT 1 FROM memory_deny_pending_scope WHERE revoke_id=1 LIMIT 1").get());
const marked = (fx: WritetimeFixture) => Number(fx.db.prepare("SELECT count(*) AS n FROM memory_deny_point WHERE revoke_id=1").get()!.n);
/** Runs the walk on an idle minute until its '*' rows are gone (or `capMs` of runner time): fake minutes, log bytes, commits, rows. */
async function idleWalk(fx: WritetimeFixture, capMs = 20 * 60_000, opts: { rows?: (fx: WritetimeFixture) => number; sliceMs?: number } = {}): Promise<{ ms: number; bytes: number; commits: number; rows: number; done: boolean; maxMinuteBytes: number; perSecond: number[] }> {
  ledgerIdle(() => true);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] }); setRevokeBudgetClock();
  vi.spyOn(console, "warn").mockImplementation(() => {});
  const meter = commitMeter(fx.db), t0 = Date.now();
  runner.wakeMemoryRevocation(() => fx.db, { busy: () => false, sliceMs: opts.sliceMs ?? SLICE_MS });
  let done = false;
  // the log on the handle at every fake second: the most any 60 s of the walk wrote (CLOSING-1022: a wall-clock minute, not an average)
  const at: number[] = [0];
  while (Date.now() - t0 < capMs) { await advance(1000, 50); at.push(meter.bytes()); if (!pendingStands(fx)) { done = true; break; } }
  let maxMinuteBytes = 0;
  for (let i = 0; i < at.length; i++) maxMinuteBytes = Math.max(maxMinuteBytes, at[Math.min(at.length - 1, i + 60)] - at[i]);
  return { ms: Date.now() - t0, bytes: meter.bytes(), commits: meter.commits(), rows: (opts.rows ?? marked)(fx), done, maxMinuteBytes, perSecond: at };
}
/** Base figures at 68ed0def17: this file run unchanged on the base worktree (job dir logs/base2.log): the walk took 242,000 and 244,000 ms of runner
 * time (base2.log, base3.log: HELD uses the slower) at 1,983 rows a minute and 6.1-6.3 MB of log a minute in 556 COMMITs (14.4 rows each). The slice is 1 ms (SLICE_MS):
 * this host's small file moves 76 rows in an 8 ms slice (1.9 MB/min, far from the field), the 05b store about 3 (IDLECPU-1022 Cause 1), so
 * 1 ms moves the fixture toward the field's small commits; it does not reproduce the field's 17 MB/min. Both runs use it; the fix multiplies it. */
const BASE = { rowsPerMinute: 1983, heldMs: 244_000 };
/** TURN runs the production slice (memory-revocation.ts REVOCATION_SLICE_MS, 8 ms: a live turn gets its half). Bound: one whole 8 ms runner
 * slice and 2 ms for its commit (synchronous=NORMAL): an idle batch (several 8 ms slices) is past it, a live half slice (4 ms) inside it. */
const TURN_SLICE_MS = 8, TURN_HOLD_BOUND_MS = 10;
/** TURN-05B: an arrival "waits behind closing work" past 0.5 ms (an uncontended BEGIN IMMEDIATE takes tens of microseconds). Measured
 * (q1022-closing-opus-r4 logs base2/pre1/tip5): 68ed0def17 2.1% wait, max 8.45 ms; e76c047de1 0.24%, 8.31 ms; paced tip 0.06%, 8.23 ms: the
 * longest wait is one commit's fsync on every sha, so the bound is 12 ms (one 12-slice batch of the 05b slice is 16.8 ms of work, which no
 * batch reaches before its commit cap here); a 200-slice batch waits 18 ms (M9). A GUARD: the base never held arrivals, it is not base-RED. */
const ARRIVAL_WAITED_MS = 0.5, ARRIVAL_BOUND_MS = 12, TURN05B_MIN_ARRIVALS = 500;
// MAIN-RULING :21001 (R14-Q1): the 12 ms bar is graded on tmpfs only (on the shared loaded disk the PACED base waits 134 ms: one COMMIT fsync,
// not runner work); off tmpfs that row prints SKIPPED-NOT-TMPFS and is skipped, while the real-disk row keeps mostBehind <= 1 and the walk ended.
// It runs in the perf-budget leg, on a quiet host
const TMPFS_MAGIC = 0x01021994;
/** q1025-vacpace: the most log an idle closing walk may write in any 60 s: its budget plus the one commit the even pace lets start inside it. */
const ONE_COMMIT_BYTES = 512 * 1024, IDLE_MINUTE_BOUND = OLD_IDLE.bytesPerMinute + ONE_COMMIT_BYTES;
/** The 05io rule (io-rows.py r3): every window of 5..60 s scaled to a minute, bar 4 MiB/min of disk writes; a commit's log is written once
 * and copied once into the file (the drain copies its own log right after its COMMIT, wal-maintenance.ts r3.6c), so 2 x log. */
const IO05_BAR_MIB = 4, MiB = 1024 * 1024;
function worst05io(perSecond: number[]): number {
  let worst = 0;
  for (let i = 0; i < perSecond.length; i++) for (let w = 5; w <= 60 && i + w < perSecond.length; w += 5) worst = Math.max(worst, (2 * (perSecond[i + w] - perSecond[i])) / w * 60 / MiB);
  return worst;
}

/** q1026-revokestorm M06 (MAIN-RULING :20617 (4), the :20081 (c) clock): closing work is not paced; it writes fast and ENDS, and the idle
 * minute starts when nothing is owed. Every statement run on `db` from now on (installed before the runner prepared one on this handle, so
 * its cached statements count too; memv2-c-pace-1021.test.ts countStatements). */
function countStatements(db: WritetimeFixture["db"]): { n: number } {
  const seen = { n: 0 };
  const prepare = db.prepare.bind(db), exec = db.exec.bind(db);
  (db as { prepare: unknown }).prepare = (sql: string) => {
    const statement = prepare(sql) as unknown as Record<string, (...args: unknown[]) => unknown>;
    for (const method of ["get", "all", "run", "iterate"]) {
      const real = statement[method]?.bind(statement);
      if (real) statement[method] = (...args: unknown[]) => { seen.n++; return real(...args); };
    }
    return statement;
  };
  (db as { exec: unknown }).exec = (sql: string) => { seen.n++; return exec(sql); };
  return seen;
}
type Quiet = { r: Awaited<ReturnType<typeof idleWalk>>; gateWaits: number; stopped: boolean; owedMs: number; after: { bytes: number; statements: number; perSecond: number[] } };
/** `fx`'s closing walk on an idle minute until it ends (no pending row of revoke 1 stands), then until nothing is owed (the runner stopped:
 * the job's tidy and prune done), then the minute AFTER owed is 0: its log bytes and its statements. `gateWaits` (logged): the runner's ledger
 * waits while the closing work was owed (the marker's own pace admission and its floor, revoke-budget.ts budgetedMarkerSlice; not M06's
 * three waits). MiB a minute while owed is logged, not asserted. */
async function closeThenQuiet(label: string, fx: WritetimeFixture, rows: (fx: WritetimeFixture) => number, sliceMs?: number, capMs = 120 * 60_000): Promise<Quiet> {
  const seen = countStatements(fx.db), gate0 = runner.memoryRevocationStats.budgetWaits;
  const r = await idleWalk(fx, capMs, { rows, sliceMs });
  const gateWaits = runner.memoryRevocationStats.budgetWaits - gate0;
  let stopped = false;
  void runner.memoryRevocationIdle().then(() => { stopped = true; });
  const t1 = Date.now();
  // the tidy and prune after the walk keep the pace (MAIN-RULING :22187 (1)); on the 05b shape they took 6.37-6.98 M fake ms in passing runs
  // and ran past the walk's own 7.2 M cap on a loaded box (r30: 3/3 red on a2e2b2182d and 3/3 on 97a255f91e, same moment, still working at
  // the cap: a slice is 8 real ms, so a loaded box does fewer rows a slice and more fake minutes). This wait is only a runaway guard: a runner
  // that never stops still fails `stopped` below, and the minute after the stop is graded as before
  for (let i = 0; i < 3 * capMs / 1000 && !stopped; i++) await advance(1000, 50);
  const owedMs = r.ms + Date.now() - t1, bytes0 = commitMeterTotal(fx), n0 = seen.n, at: number[] = [0];
  for (let i = 0; i < 60; i++) { await advance(1000, 50); at.push(commitMeterTotal(fx) - bytes0); }
  const after = { bytes: commitMeterTotal(fx) - bytes0, statements: seen.n - n0, perSecond: at };
  console.log(`Q26M06 ${label} closedMs=${r.ms} owedZeroMs=${owedMs} done=${r.done} stopped=${stopped} rows=${r.rows} owedMBmin=${(r.bytes / Math.max(1, r.ms / 60_000) / MiB).toFixed(3)} owedMaxMinuteMB=${(r.maxMinuteBytes / 1e6).toFixed(3)} gateWaits=${gateWaits} afterBytes=${after.bytes} afterStatements=${after.statements}`);
  return { r, gateWaits, stopped, owedMs, after };
}
/** The re-pointed rows' common assertions: the work ends with every row closed, nothing is owed after it, and the
 * minute after writes no more log than the row's old idle figure (`afterBound`) and issues no statement. */
function expectEndsThenQuiet(q: Quiet, closed: number, afterBound: number): void {
  expect(q.r.done, "the closing work ended (no pending row stands)").toBe(true);
  expect(q.r.rows, "every row of the walk closed").toBe(closed);
  expect(q.stopped, `nothing owed after the walk: the runner stopped (closed ${q.r.ms} ms, owed ${q.owedMs} ms, ${q.r.rows} marks, ${q.gateWaits} waits)`).toBe(true);
  expect(q.after.bytes, "log bytes in the minute after owed is 0 (the row's old idle figure)").toBeLessThanOrEqual(afterBound);
  expect(q.after.statements, "statements in the minute after owed is 0").toBe(0);
}

it("WALK: an owner closing walk over 1000 threads on an idle minute ends with every line closed; the minute after owed is 0 writes <= its old idle figure and issues 0 statements", async () => {
  f = walkFixture();
  const q = await closeThenQuiet("WALK", f, marked);
  expectEndsThenQuiet(q, THREADS * LINES, IDLE_MINUTE_BOUND);
}, 600_000);

it("HELD: the '*' window of the same walk holds every thread at checking no longer than its log at the idle budget", async () => {
  f = walkFixture();
  const r = await idleWalk(f, 480 * 60_000); // q1025-vacpace: ~6 h of fake time at the idle budget
  console.log(`Q22CLO HELD ms=${r.ms} base=${BASE.heldMs} bytes=${r.bytes}`);
  expect(r.done, "the walk finished while idle").toBe(true);
  // q1025-vacpace D5: the held time is the walk's log at the idle budget, and never more (the even pace waits for nothing else)
  expect(r.ms, "held time of the '*' window: its log at the idle budget plus one minute").toBeLessThanOrEqual((r.bytes / OLD_IDLE.bytesPerMinute + 1) * 60_000);
}, 600_000);

it("TURN: under an owner turn admitted mid-walk (the server's busy predicate, server/index.ts: workAdmission.liveTurns) each runner transaction takes the small batch, one at a time, with the write lock free in between", async () => {
  const fx = f = walkFixture();
  const workAdmission = createWorkAdmission({ restoreReview: () => false, flags: () => ({ autonomy: true, budgets: false }), threadRunning: () => false, speakingInRoom: () => false, directThreads: () => 0, maxThreads: 3, installCardCap: 4, rootCounters: () => ({ wakes: 0, workMs: 0 }), askWouldDeadlock: () => false, reachable: () => true, dependencyOpen: () => false, claimWriterRoot: () => () => {}, now: () => 1 });
  ledgerIdle(() => true);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] }); setRevokeBudgetClock();
  vi.spyOn(console, "warn").mockImplementation(() => {});
  // The runner sizes a batch by performance.now(). Here that clock moves only with the statements it runs, so a batch is the same on any machine.
  const STATEMENT_MS = 0.1, seen = countStatements(fx.db);
  vi.spyOn(performance, "now").mockImplementation(() => 1_000 + seen.n * STATEMENT_MS);
  // the turn's side: its own connection, which reads what each transaction marked and takes the lock between two of them
  const other = new DatabaseSync(String(fx.db.prepare("PRAGMA database_list").all().find(row => row.name === "main")!.file));
  try {
    other.exec("PRAGMA busy_timeout=0");
    const count = other.prepare("SELECT count(*) AS n FROM memory_deny_point WHERE revoke_id=1");
    const marks = () => Number((count.get() as { n: number }).n);
    const batches: Array<{ marks: number; workMs: number }> = [];
    let began = 0, before = marks();
    const exec = fx.db.exec.bind(fx.db);
    (fx.db as { exec: (sql: string) => void }).exec = (sql: string) => {
      exec(sql);
      if (/^\s*BEGIN\b/i.test(sql)) began = performance.now();
      if (/^\s*COMMIT\b/i.test(sql)) { const now = marks(); batches.push({ marks: now - before, workMs: performance.now() - began }); before = now; }
    };
    runner.wakeMemoryRevocation(() => fx.db, { busy: () => workAdmission.liveTurns({}).length > 0, sliceMs: TURN_SLICE_MS });
    // until the walk has taken a full batch with no turn live: what a turn must not meet
    const full = () => batches.find(b => b.workMs >= TURN_SLICE_MS && b.marks > 0);
    for (let i = 0; i < 400 && !full(); i++) await advance(10, 10);
    expect(full(), "a full batch with no turn live").toBeDefined();
    expect(pendingStands(fx), "the walk is still going").toBe(true);
    const turn = workAdmission.admit({ kind: "ask", priority: "work", botId: "b", threadId: "t", ownerOrigin: true, audience: { ownerAudience: true, fingerprint: "owner" }, now: 1 } as Parameters<typeof workAdmission.admit>[0]);
    expect(turn.admit, "the owner's turn is admitted").toBe(true);
    const at = batches.length;
    for (let i = 0; i < 400 && batches.length - at < 4; i++) {
      const had = batches.length;
      await advance(50, 50);
      expect(batches.length - had, "runner transactions between two tries of the turn's write").toBeLessThanOrEqual(1);
      expect(() => other.exec("BEGIN IMMEDIATE; ROLLBACK"), "the write lock is free between two runner transactions").not.toThrow();
    }
    if (turn.admit) turn.claim.release();
    const under = batches.slice(at), largest = Math.max(...under.map(b => b.marks));
    console.log(`Q22CLO TURN fullMarks=${full()!.marks} fullWork=${full()!.workMs.toFixed(1)} turnBatches=${under.map(b => `${b.marks}/${b.workMs.toFixed(1)}`).join(",")}`);
    expect(under.length, "the walk still moves under the turn (V8)").toBeGreaterThanOrEqual(4);
    expect(largest, "the walk marks lines under the turn").toBeGreaterThan(0);
    // half the slice is the small batch; three quarters leaves room for the fixed statements of a transaction and is far from a full batch
    expect(largest, "the most lines one transaction marks under the turn, against a full batch").toBeLessThan(full()!.marks * 0.75);
    expect(Math.max(...under.map(b => b.workMs)), "the most work one transaction does under the turn, ms of the statement clock").toBeLessThan(TURN_SLICE_MS * 0.75);
    for (let i = 0; i < 120 && pendingStands(fx); i++) await advance(1_000, 50);
    expect(pendingStands(fx), "the walk ended with every line closed").toBe(false);
  } finally { other.close(); }
}, 600_000);

it("TURN-WALL: an owner turn admitted mid-walk waits behind no runner transaction that holds the write lock over 10 ms of wall time", { tags: ["perf-budget"], timeout: 600_000 }, async () => {
  f = walkFixture();
  f.db.exec("PRAGMA synchronous=NORMAL"); // the hold is the runner's work, not the disk's fsync
  // the production admission and the production busy predicate (server/index.ts wakeMemoryRevocation at listen)
  const workAdmission = createWorkAdmission({ restoreReview: () => false, flags: () => ({ autonomy: true, budgets: false }), threadRunning: () => false, speakingInRoom: () => false, directThreads: () => 0, maxThreads: 3, installCardCap: 4, rootCounters: () => ({ wakes: 0, workMs: 0 }), askWouldDeadlock: () => false, reachable: () => true, dependencyOpen: () => false, claimWriterRoot: () => () => {}, now: () => 1 });
  ledgerIdle(() => true);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] }); setRevokeBudgetClock();
  vi.spyOn(console, "warn").mockImplementation(() => {});
  // the oracle: how long each runner transaction holds the write lock (BEGIN IMMEDIATE .. COMMIT on the handle), in real time
  const holds: Array<{ ms: number; cpuMs: number; turn: boolean }> = []; // cpuMs: this thread's own work, logged only (a wait for the disk keeps the owner waiting too)
  const cpuNow = () => { const used = process.threadCpuUsage(); return (used.user + used.system) / 1000; };
  let turnLive = false, began = 0, cpuBegan = 0;
  const exec = f.db.exec.bind(f.db);
  (f.db as { exec: (sql: string) => void }).exec = (sql: string) => {
    if (/^\s*BEGIN\b/i.test(sql)) { exec(sql); began = performance.now(); cpuBegan = cpuNow(); return; }
    if (/^\s*(COMMIT|ROLLBACK)\b/i.test(sql)) { exec(sql); holds.push({ ms: performance.now() - began, cpuMs: cpuNow() - cpuBegan, turn: turnLive }); return; }
    exec(sql);
  };
  runner.wakeMemoryRevocation(() => f!.db, { busy: () => workAdmission.liveTurns({}).length > 0, sliceMs: TURN_SLICE_MS });
  // q1026-revokestorm M06 (MAIN-RULING :20812): the unpaced walk ends in about a second, so the turn arrives after its first transactions
  for (let i = 0; i < 400 && holds.length < 3; i++) await advance(10, 10);
  expect(pendingStands(f), "the walk is still going").toBe(true);
  const idleMax = Math.max(...holds.map(h => h.ms));
  // the owner's turn is admitted; the ledger's idle verdict has not moved yet (its next section flips it)
  const turn = workAdmission.admit({ kind: "ask", priority: "work", botId: "b", threadId: "t", ownerOrigin: true, audience: { ownerAudience: true, fingerprint: "owner" }, now: 1 } as Parameters<typeof workAdmission.admit>[0]);
  expect(turn.admit, "the owner's turn is admitted").toBe(true);
  turnLive = true;
  const at = holds.length;
  // until the runner's first transactions under the turn have run (the walk may be waiting on its ledger's minute)
  for (let i = 0; i < 120 && holds.length - at < 3; i++) await advance(1_000, 50);
  if (turn.admit) turn.claim.release();
  const under = holds.slice(at).map(h => h.ms);
  console.log(`Q22CLO TURN idleMaxHoldMs=${idleMax.toFixed(1)} turnTx=${under.length} turnMaxHoldMs=${Math.max(...under).toFixed(1)} bound=${TURN_HOLD_BOUND_MS} turnHolds=${holds.slice(at).map(h => `${h.ms.toFixed(1)}/cpu${h.cpuMs.toFixed(1)}`).join(",")}`);
  expect(under.length, "the walk still moves under the turn (V8)").toBeGreaterThan(0);
  expect(Math.max(...under), "the longest write-lock hold a runner transaction puts ahead of the turn's writes, ms").toBeLessThanOrEqual(TURN_HOLD_BOUND_MS);
  for (let i = 0; i < 120 && pendingStands(f); i++) await advance(1_000, 50);
  expect(pendingStands(f), "the walk ended with every line closed").toBe(false);
});

// q1026-revokestorm M06 witness (MAIN-RULING :20812): on 24299e0c96 / 7589fab408 closing work met the write ledger and its closing pace
// (revoke-budget.ts budgetedMarkerSlice -> "budget") and was put to sleep for it (memory-revocation.ts budgetWait), moving only the V8 floor
// of 256 rows a minute. Closing work now takes the uncapped walker catch-up uses: no ledger wait, and the walk ends.
it("LEDGER-SPENT: closing work owed while the minute's write ledger has no room takes no ledger wait, and the walk ends with every line closed", async () => {
  f = walkFixture();
  ledgerIdle(() => true);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] }); setRevokeBudgetClock();
  vi.spyOn(console, "warn").mockImplementation(() => {});
  const stats = runner.memoryRevocationStats, waits0 = stats.budgetWaits, slices0 = stats.slices;
  const ledger = budget.REVOKE_WRITE_BUDGET, prior = ledger.bytesPerMinute;
  ledger.bytesPerMinute = 1; // the minute's ledger has no room for one row
  let owedWaits = 0;
  try {
    runner.wakeMemoryRevocation(() => f!.db, { busy: () => false, sliceMs: TURN_SLICE_MS });
    // the waits counted are those taken while closing work stood (after it ends, tidy meets the spent ledger, as it should)
    for (let i = 0; i < 6_000 && pendingStands(f); i++) { owedWaits = stats.budgetWaits - waits0; await advance(5, 5); }
  } finally { ledger.bytesPerMinute = prior; }
  const waits = owedWaits;
  console.log(`Q22CLO LEDGERSPENT budgetWaits=${waits} slices=${stats.slices - slices0} pending=${pendingStands(f)} lines=${marked(f)}/${THREADS * LINES}`);
  expect(waits, "ledger waits the runner took while closing work was owed").toBe(0);
  expect(pendingStands(f), "the walk ended with every line closed").toBe(false);
}, 600_000);

it("ORPHAN: a pending row whose revoke job no longer exists is cleared at the start at listen; the work then ends and the minute after owed is 0 writes <= 1 MB and issues 0 statements", async () => {
  f = new WritetimeFixture().cert(true);
  f.db.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;");
  f.reply("line-1", "reply", 10).job(1, 11);
  // a revoke whose walk wrote every mark: phase tidy, no pending row of its own (not closing work)
  f.db.prepare("UPDATE memory_revoke_jobs SET phase='tidy' WHERE revoke_id=1").run();
  // the orphan: '*' rows of revoke 9, whose memory_revoke_jobs row is gone
  f.pending(PENDING_ALL_THREADS, 1, 9).pendingScope(PENDING_ALL_SCOPES, 1, 9); for (let i = 0; i < 300; i++) f.pending(`orphan-${i}`, 1, 9); // more than one sweep page (256)
  const orphans = () => Number(f!.db.prepare("SELECT (SELECT count(*) FROM memory_deny_pending WHERE revoke_id=9)+(SELECT count(*) FROM memory_deny_pending_scope WHERE revoke_id=9) AS n").get()!.n);
  const job = () => f!.db.prepare("SELECT phase,state FROM memory_revoke_jobs WHERE revoke_id=1").get() ?? null;
  ledgerIdle(() => true);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] }); setRevokeBudgetClock();
  vi.spyOn(console, "warn").mockImplementation(() => {});
  const seen = countStatements(f.db), meter = commitMeter(f.db);
  // the start at listen passes options (a resume wake)
  runner.wakeMemoryRevocation(() => f!.db, { busy: () => false });
  await advance(60_000, 250);
  expect(orphans(), "the orphan pending rows are cleared at the start").toBe(0);
  // the orphans' sweep and the remaining job's tidy are the work; it ends, then the minute after owed is 0 (the idle DO-LESS pause the old
  // assertion here waited on is gone since 918340aea0, :19310; q1026-revokestorm M06 re-points it to the :20081 (c) clock)
  let stopped = false;
  void runner.memoryRevocationIdle().then(() => { stopped = true; });
  for (let i = 0; i < 120 * 60 && !stopped; i++) await advance(1000, 250);
  const done = meter.bytes(), n0 = seen.n;
  await advance(60_000, 1000);
  const after = { bytes: meter.bytes() - done, statements: seen.n - n0 }; // read before this row's own reads below
  console.log(`Q26M06 ORPHAN stopped=${stopped} job=${JSON.stringify(job())} afterBytes=${after.bytes} afterStatements=${after.statements} commits=${meter.commits()}`);
  expect(stopped, "nothing owed after the sweep and the tidy: the runner stopped").toBe(true);
  expect(after.bytes, "log bytes in the minute after owed is 0 (the row's old idle figure, 1 MB)").toBeLessThanOrEqual(1e6);
  expect(after.statements, "statements in the minute after owed is 0").toBe(0);
}, 600_000);

it("ORPHAN-BUSY: a start whose orphan sweep meets another writer's lock keeps the sweep owed and clears the orphans on the lock retry", async () => {
  f = new WritetimeFixture().cert(true);
  f.db.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;");
  f.reply("line-1", "reply", 10).job(1, 11);
  f.db.prepare("UPDATE memory_revoke_jobs SET phase='tidy' WHERE revoke_id=1").run();
  f.pending(PENDING_ALL_THREADS, 1, 9).pendingScope(PENDING_ALL_SCOPES, 1, 9);
  const orphans = () => Number(f!.db.prepare("SELECT (SELECT count(*) FROM memory_deny_pending WHERE revoke_id=9)+(SELECT count(*) FROM memory_deny_pending_scope WHERE revoke_id=9) AS n").get()!.n);
  const file = String(f.db.prepare("PRAGMA database_list").all().find(row => row.name === "main")!.file);
  // another connection holds the write lock when the start at listen runs
  const other = new DatabaseSync(file);
  other.exec("BEGIN IMMEDIATE");
  ledgerIdle(() => true);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] }); setRevokeBudgetClock();
  vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    runner.wakeMemoryRevocation(() => f!.db, { busy: () => false, retryMs: 1000 });
    await advance(3_000, 250);
    const whileLocked = orphans();
    other.exec("ROLLBACK");
    await advance(30_000, 250);
    console.log(`Q22CLO ORPHAN-BUSY whileLocked=${whileLocked} after=${orphans()} lockedRetries=${runner.memoryRevocationStats.lockedRetries}`);
    expect(whileLocked, "the lock held the sweep off").toBe(2);
    expect(orphans(), "the orphan pending rows are cleared once the lock is released").toBe(0);
  } finally { if (other.isTransaction) other.exec("ROLLBACK"); other.close(); }
}, 600_000);

it("WALK-05B: on the 05b real-store shape the owner deletion walk on an idle minute ends with every node marked; the minute after owed is 0 writes <= its old idle figure and issues 0 statements", async () => {
  f = walkFixture05b();
  f.db.exec("PRAGMA synchronous=NORMAL"); // This logical WAL meter does not grade the host's fsync latency.
  const want = marks05(f) + RECORDS + LINES05;
  const q = await closeThenQuiet("WALK-05B", f, marks05, SLICE05_MS);
  expectEndsThenQuiet(q, want, IDLE_MINUTE_BOUND);
}, 3_600_000);

/** VACPACE-05IO re-pointed (q1026-revokestorm M06, :20081 (c)): the 05io rule (every 5..60 s window scaled to a minute, log + copy, bar
 * 4 MiB/min) grades the minute AFTER owed is 0; while closing work is owed its worst window is logged, not asserted. */
async function vacpace05io(label: string, fx: WritetimeFixture, rows: (fx: WritetimeFixture) => number, closed: number, sliceMs?: number): Promise<void> {
  f = fx;
  const q = await closeThenQuiet(`05IO-${label}`, f, rows, sliceMs);
  console.log(`Q26M06 05IO ${label} owedWorstMiBmin=${worst05io(q.r.perSecond).toFixed(3)} afterWorstMiBmin=${worst05io(q.after.perSecond).toFixed(3)}`);
  expectEndsThenQuiet(q, closed, IO05_BAR_MIB * MiB);
  expect(worst05io(q.after.perSecond), "the worst 05io-scaled window of the minute after owed is 0, MiB/min").toBeLessThanOrEqual(IO05_BAR_MIB);
}

it("VACPACE-05IO: the 05b closing walk (deep b-trees, few marks a commit) ends, and the minute after owed is 0 is under the 05io bar (4 MiB/min) with 0 statements", async () => {
  const fx = walkFixture05b();
  fx.db.exec("PRAGMA synchronous=NORMAL");
  await vacpace05io("05b", fx, marks05, marks05(fx) + RECORDS + LINES05, SLICE05_MS);
}, 3_600_000);

it("VACPACE-05IO-LINES: the closing walk over 1000 threads (cheap marks, many a slice) ends, and the minute after owed is 0 is under the 05io bar with 0 statements", async () => {
  await vacpace05io("lines", walkFixture(), marked, THREADS * LINES);
}, 3_600_000);

// WALK-05B-RT cap: this shape's walk ends at ~841 s on fake time (WALK-05B), under the marker pace (CHECKLIST F1); 630 s did not hold it
const RUN_MS_RT = Number(process.env.Q22CLO_RT_MS ?? "1200000");
// VACPACE-TRIM (the wall-clock closing window held only its last minute) is deleted with that window: q1026-revokestorm M06, MAIN-RULING
// :20617 (revokeClosingWaitMs and its window are gone; 918340aea0 turned the idle pace off, :19310)
it("WALK-05B-RT: on real timers and the real clock, the 05b closing walk on an idle minute ends inside the run with every node marked (no wall-clock closing budget holds it)", async () => {
  f = walkFixture05b();
  // no fake timer or Date: the runner, the ledger (revoke-budget.ts clock) and the samples all run on wall-clock time (Astra ccddeef0b0)
  ledgerIdle(() => true);
  vi.spyOn(console, "warn").mockImplementation(() => {});
  const RUN_MS = RUN_MS_RT;
  const want = marks05(f) + RECORDS + LINES05;
  const seen = countStatements(f.db), meter = commitMeter(f.db), t0 = Date.now(), gate0 = runner.memoryRevocationStats.budgetWaits;
  runner.wakeMemoryRevocation(() => f!.db, { busy: () => false, sliceMs: SLICE05_MS });
  let done = false;
  while (Date.now() - t0 < RUN_MS) { await new Promise(resolve => setTimeout(resolve, 250)); if (!pendingStands(f)) { done = true; break; } }
  const closedMs = Date.now() - t0, gateWaits = runner.memoryRevocationStats.budgetWaits - gate0, owedBytes = meter.bytes();
  console.log(`Q26M06 WALK-05B-RT closedMs=${closedMs} done=${done} rows=${marks05(f)} want=${want} owedMBmin=${(owedBytes / Math.max(1, closedMs / 60_000) / MiB).toFixed(3)} commits=${meter.commits()} gateWaits=${gateWaits} statements=${seen.n}`);
  expect(done, "the closing work ended (no pending row stands)").toBe(true);
  expect(marks05(f), "every node of the walk marked").toBe(want);
  // the minute after owed is 0 is graded on fake time by WALK-05B (same fixture). On the wall clock the job's tidy after the walk is still
  // paced (revoke-budget.ts REVOKE_PACE, not M06; listed in the FIXR) and takes hours, so this row ends with the walk: it no longer waits up
  // to 2 x RUN_MS for a stop that never comes (FABLE :20750 (b)); afterEach stops the runner
}, RUN_MS_RT + 120_000);

it.each([
  { name: "one long synchronous transaction", transactions: 1 },
  { name: "several transactions in one synchronous run", transactions: 3 },
])("TURN-HELD: a turn that arrives while $name holds the event loop is charged its whole wait", async ({ transactions }) => {
  const HOLD_MS = 200;
  const fx = f = new WritetimeFixture();
  fx.db.exec("PRAGMA journal_mode=WAL");
  const file = String(fx.db.prepare("PRAGMA database_list").all().find(row => row.name === "main")!.file);
  const takes = lockTakes(fx.db), turn = new Int32Array(new SharedArrayBuffer(8));
  const arrivals = turnArrivals(file, 3_000, turnAdmission(), turn);
  const take = () => { for (;;) { try { fx.db.exec("BEGIN IMMEDIATE"); return; } catch (error) { if ((Number((error as { errcode?: number }).errcode) & 255) !== 5) throw error; } } };
  const spin = (until: () => boolean, ms: number) => { for (const from = performance.now(); !until() && performance.now() - from < ms;) { /* the loop is held */ } };
  // the first turn proves the worker runs and is admitted
  await vi.waitFor(() => expect(Atomics.load(turn, 1)).toBeGreaterThan(0), { timeout: 10_000, interval: 1 });
  // hold the lock and the loop until a turn asks for admission; one that was already admitted only waits for the lock, so let it go first
  let asked = false;
  for (let tries = 0; !asked && tries < 50; tries++) {
    await loopTurn();
    take();
    spin(() => Atomics.load(turn, 0) !== 0, 1_000);
    asked = Atomics.load(turn, 0) === 1;
    if (asked) break;
    fx.db.exec("COMMIT");
    await vi.waitFor(() => expect(Atomics.load(turn, 0)).not.toBe(2), { timeout: 5_000, interval: 1 }); // it has the lock now: its wait is over
  }
  for (let n = 0; asked && n < transactions; n++) {
    if (n > 0) take();
    spin(() => false, HOLD_MS / transactions);
    fx.db.exec("COMMIT");
  }
  const grade = gradeArrivals(await arrivals, takes, Number.POSITIVE_INFINITY);
  expect(asked, "a turn asked for admission while the event loop was held").toBe(true);
  expect(grade.maxWait, "the held turn's wait, ms").toBeGreaterThanOrEqual(HOLD_MS);
  expect(grade.maxWait, "the wait the 12 ms bar reads").toBeGreaterThan(ARRIVAL_BOUND_MS);
  if (transactions > 1) expect(grade.mostBehind, "the count the one-transaction guard reads").toBeGreaterThan(1);
}, 30_000);

const isTmpfs = () => statfsSync(tmpdir()).type === TMPFS_MAGIC;
const ARRIVE_MS = Number(process.env.Q22CLO_ARRIVE_MS ?? "60000");
async function measureTurn05b(afterArrivalMs: number) {
  f = walkFixture05b();
  // the app's handle (database.ts:360): no checkpoint ever runs inside a runner COMMIT; the log is wal-maintenance's (not M06)
  f.db.exec("PRAGMA wal_autocheckpoint=0");
  const workAdmission = turnAdmission();
  const want = marks05(f) + RECORDS + LINES05;
  ledgerIdle(() => true);
  vi.spyOn(console, "warn").mockImplementation(() => {});
  const file = String(f.db.prepare("PRAGMA database_list").all().find(row => row.name === "main")!.file);
  const shipped = OLD_IDLE.batch;
  const arrivalClock = () => performance.timeOrigin + performance.now();
  const meter = commitMeter(f.db, arrivalClock);
  runner.resetMemoryRevocationStats();
  runner.wakeMemoryRevocation(() => f!.db, { busy: () => workAdmission.liveTurns({}).length > 0, sliceMs: SLICE05_MS });
  const takes = lockTakes(f.db);
  // when the walk ended (its pending rows went), on the epoch clock of the arrival windows
  let endedAt = Number.POSITIVE_INFINITY;
  const watch = setInterval(() => {
    if (pendingStands(f!)) return;
    endedAt = arrivalClock();
    clearInterval(watch);
  }, 2);
  let all: Arrivals;
  let commitsDuringArrivals: number;
  // this process's garbage collection pauses, on the arrivals' clock: logged next to the waits they stand in, never taken off them
  const pauses: Array<[number, number]> = [];
  const gc = new PerformanceObserver(list => { for (const e of list.getEntries()) pauses.push([performance.timeOrigin + e.startTime, performance.timeOrigin + e.startTime + e.duration]); });
  gc.observe({ entryTypes: ["gc"] });
  try {
    all = await turnArrivals(file, ARRIVE_MS, workAdmission);
    const firstArrival = all.windows[0]?.[0] ?? Infinity;
    const lastArrival = all.windows.at(-1)?.[0] ?? -Infinity;
    commitsDuringArrivals = meter.log.filter(({ at }) => at >= firstArrival && at < lastArrival).length;
    const deadline = all.end + afterArrivalMs;
    while (!Number.isFinite(endedAt) && arrivalClock() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 50));
    }
  } finally { clearInterval(watch); gc.disconnect(); }
  // q1026-revokestorm M06 (6) as amended by MAIN-RULING :20812: graded over the arrivals while the walk runs. The bar is what the owner waits:
  // no wait over ARRIVAL_BOUND_MS from asking for admission to holding the lock (r2308), and no arrival behind more than one runner
  // transaction begun while it waited (mostBehind <= 1); share,
  // backToBack and the paired figure are logged only (the 5% share belonged to a runner that mostly slept)
  const { waits, behind, maxWait, mostBehind } = gradeArrivals(all, takes, endedAt);
  const backToBack = behind.filter(n => n > 0).length, commits = meter.commits(), marks = marks05(f);
  const waited = waits.filter(w => w > ARRIVAL_WAITED_MS).length, share = waited / Math.max(1, waits.length);
  console.log(`Q22CLO TURN05B arrivals=${waits.length} of=${all.waits.length} waited=${waited} share=${share.toFixed(4)} maxWaitMs=${maxWait.toFixed(2)} bound=${ARRIVAL_BOUND_MS.toFixed(1)} runnerCommits=${commits} commitsDuringArrivals=${commitsDuringArrivals} ended=${Number.isFinite(endedAt)} marks=${marks} batch=${shipped} runnerTakes=${takes.length} backToBack=${backToBack} mostBehind=${mostBehind} maxSliceMs=${runner.memoryRevocationStats.maxSliceMs.toFixed(1)} maxWorkMs=${runner.memoryRevocationStats.maxWorkMs.toFixed(1)} maxStepWaitMs=${Math.max(0, ...all.waits).toFixed(1)} maxAdmitMs=${Math.max(0, ...all.admitWaits).toFixed(2)}`);
  const gcShare = all.windows.map(([a, b], i) => ({ wait: all.waits[i]!, gc: pauses.reduce((sum, [c, d]) => sum + Math.max(0, Math.min(b, d) - Math.max(a, c)), 0) }))
    .sort((x, y) => y.wait - x.wait).slice(0, 5).map(x => `${x.wait.toFixed(1)}/gc${x.gc.toFixed(1)}`).join(",");
  console.log(`Q22CLO TURN05B-DISK tmpfs=${isTmpfs()} longest=${gcShare} load1=${loadavg()[0]!.toFixed(1)} maxWaitMs=${maxWait.toFixed(2)} maxSliceMs=${runner.memoryRevocationStats.maxSliceMs.toFixed(1)}`);
  expect(waits.length, "turns arrived while the walk ran").toBeGreaterThan(TURN05B_MIN_ARRIVALS);
  expect(commitsDuringArrivals, "the closing walk committed before the last owner turn arrived").toBeGreaterThan(0);
  expect(endedAt - all.end, "the closing walk ended within its bound after the last arrival").toBeLessThanOrEqual(afterArrivalMs);
  expect(pendingStands(f), "a pending row stands after the walk").toBe(false);
  expect(marks, "every node of the walk marked").toBe(want);
  expect(mostBehind, "runner transactions begun while one arrival waited").toBeLessThanOrEqual(1);
  return { maxWait };
}

it("TURN-05B: a minute of real turns waits behind no more than one runner transaction per arrival and the walk ends", async () => {
  // The walk's end is a matter of the disk: without arrivals it took 97.9, 113.8 and 201.2 s on one machine. Turns arrive for the first minute;
  // the whole walk then has the limit its twin without arrivals has (WALK-05B-RT). The 60 s bound is the perf-budget row below.
  await measureTurn05b(RUN_MS_RT - ARRIVE_MS);
}, RUN_MS_RT + 120_000);

it("TURN-05B: the closing walk completes inside the original 60 s arrival window on qualified hardware", { tags: ["perf-budget"], timeout: 600_000 }, async () => {
  await measureTurn05b(0);
});

it("TURN-05B-TMPFS: on tmpfs the longest an arrival waits, from asking for admission to holding the write lock, while the 05b closing walk runs is at most 12 ms", { tags: ["perf-budget"], timeout: RUN_MS_RT + 120_000 }, async ctx => {
  if (!isTmpfs()) { console.log("Q22CLO TURN05B SKIPPED-NOT-TMPFS"); ctx.skip(); }
  const { maxWait } = await measureTurn05b(RUN_MS_RT - ARRIVE_MS);
  expect(maxWait, "the longest an arrival waited while the walk ran, ms").toBeLessThanOrEqual(ARRIVAL_BOUND_MS);
});

// q1026-revokestorm M06: the idle byte budget this row waited on is deleted; the gate closing work still meets is the ledger (the marker's
// pace admission, budgetWaits; CHECKLIST.md F1), so the row now waits for that one
it("FENCE-05B: a turn waiting on a window (settleRevokesForTurn, the send fence's settle) while the 05b closing walk runs is never held by it: the runner commits for it at once, and the walk ends", async () => {
  f = walkFixture05b();
  ledgerIdle(() => true);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] }); setRevokeBudgetClock();
  vi.spyOn(console, "warn").mockImplementation(() => {});
  const meter = commitMeter(f.db), stats = runner.memoryRevocationStats as Record<string, number>;
  const waits0 = stats.budgetWaits;
  runner.wakeMemoryRevocation(() => f!.db, { busy: () => false, sliceMs: SLICE05_MS });
  // q1026-revokestorm M06 (MAIN-RULING :20812): closing work no longer waits on the ledger, so the settle starts once the walk has committed
  for (let i = 0; i < 400 && meter.commits() < 3; i++) await advance(10, 10);
  expect(pendingStands(f), "the walk is still going").toBe(true);
  const before = meter.commits(), s0 = { ...stats };
  const settle = runner.settleRevokesForTurn(f.db, 2_000);
  await advance(2_000, 50);
  await settle;
  const during = meter.commits() - before;
  console.log(`Q22CLO FENCE05B ledgerWaits=${stats.budgetWaits - waits0} commitsDuringSettle=${during} marks=${marks05(f)} ${["budgetWaits", "markerSlices", "lockedRetries", "busyPauses", "markerYields", "slices"].map(k => `${k}+${(stats[k] ?? 0) - (s0[k] ?? 0)}`).join(" ")} paceWaitMs=${budget.revokePaceWaitMs?.(0) ?? "-"}`);
  // one commit inside the settle proves the ledger let the waiter through
  expect(during, "runner commits for the waiting turn within its 2 s settle").toBeGreaterThanOrEqual(1);
  for (let i = 0; i < 300 && pendingStands(f); i++) await advance(1_000, 50);
  expect(pendingStands(f), "the walk ended with every node marked").toBe(false);
}, 600_000);

it.runIf(process.env.Q22CLO_PROBE === "1")("PROBE-05B: the 05b-shape walk's figures (calibration only)", async () => {
  f = walkFixture05b();
  const t = performance.now();
  const r = await idleWalk(f, 60 * 60_000, { rows: marks05, sliceMs: SLICE05_MS });
  const minutes = r.ms / 60_000;
  console.log(`Q22CLO PROBE05B ms=${r.ms} realMs=${(performance.now() - t).toFixed(0)} bytes=${r.bytes} commits=${r.commits} rows=${r.rows} done=${r.done} MBmin=${(r.bytes / minutes / 1e6).toFixed(3)} rowsMin=${(r.rows / minutes).toFixed(0)} commitsMin=${(r.commits / minutes).toFixed(0)} bytesPerRow=${(r.bytes / Math.max(1, r.rows)).toFixed(0)} rowsPerCommit=${(r.rows / Math.max(1, r.commits)).toFixed(2)} budgetWaits=${runner.memoryRevocationStats.budgetWaits} sliceMs=${SLICE05_MS} batch=${(budget as { REVOKE_IDLE_CLOSING?: { batch: number } }).REVOKE_IDLE_CLOSING?.batch ?? "none"} store=${STORE}`);
}, 3_600_000);
