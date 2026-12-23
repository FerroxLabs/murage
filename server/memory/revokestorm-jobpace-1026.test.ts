// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// Owners: the runner tick's pace (memory-revocation.ts tick: paceWait, the write-ledger wait, revokePaceRows) + this witness = q1026-revokestorm
// (ledger M06, MAIN-RULING :22187 (1)/(3)); the deletion commit (capture.ts captureThreadDeletion) and its job's steps are unchanged; rulings = MAIN.
// MAIN-RULING :22187 (1): a runner job row (a deleted conversation's, a Forget's) ends records and each record keeps its words until its step
// empties them, so it is never held by REVOKE_PACE, the write ledger or revokePaceRows; the pace keeps tidy, prune and late builds only.
// Entry point: the real runner (memory-revocation.ts wakeMemoryRevocation -> its tick), on a store file whose conversations were deleted by the
// real deletion commit (captureThreadDeletion: the deny row, the marker's revoke and the thread-deletion job). Counted unit: every pace hold
// the runner takes (memoryRevocationStats.budgetWaits: the pace gate, the write-ledger gate, a zero revokePaceRows cap) while a job row is
// queued; bar 0. The pace is scaled to the fixture (PACE_BYTES) so N=10 crosses it as the owner's copy crosses the production 0.8 MiB; the
// TIDY row scales the write ledger too (the ledger gate is reached only with a tidy walk beside queued jobs). The runner runs until the
// queue and the walk are done, or until a bar is broken (the outcome is decided then).
// r27 rig (MAIN-RULING :22187 (2)): with the pace off, the copy's 108 jobs took no step in 12 minutes: the runner was in its catch-up walk,
// and a job stepped only in a slice where that walk moved nothing. Second counted unit: runner transactions that began with a job row queued
// and committed with no job step (stepJobRow ends every step by rewriting or deleting its own row: that statement did not run); bar 0. CLOSING and CATCH-UP rows put a walk that moves on every slice
// beside the jobs (the hold step's late notes, W-LATE-SLICE's fixture, each note NOTE_MS on the runner's clock).
// r28 (OPUS :22484, FABLE :22490 High 1, owner wait above base): third counted unit, the slice length: a note costs twice the slice on the
// runner's clock, so every slice in which the walk judged a note had spent its whole budget before the job began; records a job step emptied
// in such a slice; bar 1 (the job takes one row past the deadline, never half a slice of chunks). High 2: the FULL row fills the write
// ledger (a 1-byte minute charged 2 bytes at the runner's start) beside a tidy walk, so the ledger gate is reached at the first tick with jobs queued.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync, type StatementSync } from "node:sqlite";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ioBudget } from "../io-budget.ts";
import { removeTempDirSync } from "../testing/cleanup.ts";
import { captureThreadDeletion } from "./capture.ts";
import { createRevocationJob, forgetJob, INLINE_REVOCATION, memoryRevocationStats, REVOCATION_JOB_SUBJECT, REVOCATION_SLICE_MS, resetMemoryRevocationStats, stopMemoryRevocation, wakeMemoryRevocation } from "./memory-revocation.ts";
import { noteRevokeBytes, REVOKE_PACE, REVOKE_WRITE_BUDGET, resetRevokeWriteBudget, setRevokeBudgetClock } from "./revoke-budget.ts";
import * as marker from "./revoke-marker.ts";
import { markerWorkPending } from "./revoke-marker.ts";
import { ensureRevokeLateObjects, migrateMemorySchema } from "./schema.ts";
import * as revokeCommit from "./revoke-commit.ts";
import { WritetimeFixture } from "./testing/writetime-fixture.ts";

const THREADS = 10, PACE_BYTES = 16 * 1024, PACE0 = REVOKE_PACE.bytesPerMinute, BUDGET0 = REVOKE_WRITE_BUDGET.bytesPerMinute, INLINE_MS0 = INLINE_REVOCATION.ms, NOTES = 400, NOTE_MS = 2 * REVOCATION_SLICE_MS;
// a runaway cap only (fake seconds), never a pass condition: the base's paced walk of N=1000 ends well inside it
const MAX_TICKS = 40_000;
const roots: string[] = [];
let db: DatabaseSync | null = null, file = "";
const n = (sql: string, ...args: unknown[]) => Number(Object.values(db!.prepare(sql).get(...(args as never[]))!)[0]);
const jobsOpen = () => n(`SELECT count(*) FROM memory_scope_bindings WHERE subject_type='system' AND subject_id='${REVOCATION_JOB_SUBJECT}' AND state IN ('granted','revoked')`);
const withText = () => n("SELECT count(*) FROM memory_records WHERE text!=''");
const loopTurn = (): Promise<void> => new Promise(resolve => setImmediate(resolve));

// the counted unit: a budgetWaits step taken while a job row is queued (read at that moment, on the runner's own connection, outside its transaction)
let waits = 0, waitsQueued = 0, counting = false, starved = 0, queuedTx = 0, spentTx = 0, pastDeadline = 0, fullLedger = false;
beforeEach(() => {
  REVOKE_PACE.bytesPerMinute = PACE_BYTES; resetRevokeWriteBudget(); resetMemoryRevocationStats(); marker.LATE_RESCAN.judged = 0;
  waits = 0; waitsQueued = 0; counting = false; starved = 0; queuedTx = 0; spentTx = 0; pastDeadline = 0; fullLedger = false;
  Object.defineProperty(memoryRevocationStats, "budgetWaits", { configurable: true, enumerable: true, get: () => waits,
    set: (v: number) => { if (v > waits && db?.isOpen && !db.isTransaction && jobsOpen() > 0) waitsQueued++; waits = v; } });
});
afterEach(() => {
  stopMemoryRevocation(); vi.restoreAllMocks(); vi.useRealTimers(); setRevokeBudgetClock();
  Object.defineProperty(memoryRevocationStats, "budgetWaits", { configurable: true, enumerable: true, writable: true, value: 0 });
  REVOKE_PACE.bytesPerMinute = PACE0; REVOKE_WRITE_BUDGET.bytesPerMinute = BUDGET0; INLINE_REVOCATION.ms = INLINE_MS0; resetRevokeWriteBudget();
  db?.close(); db = null;
  for (const root of roots.splice(0)) removeTempDirSync(root);
});

const JOBS = `FROM memory_scope_bindings WHERE subject_type='system' AND subject_id='${REVOCATION_JOB_SUBJECT}' AND state IN ('granted','revoked')`;
// the two statements a job step ends with (memory-revocation.ts stepJobRow: the row rewritten with its new place, or deleted when it is done)
const STEP_SQL = new Set(["UPDATE memory_scope_bindings SET intent=?,state='granted' WHERE id=?", "DELETE FROM memory_scope_bindings WHERE id=?"]);
/** The store file on a new connection; while `counting`, each transaction that began with a job row queued and committed with no job step
 * is a starved slice. */
function open(): DatabaseSync {
  const next = new DatabaseSync(file);
  next.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL");
  const exec = next.exec.bind(next), prepare = next.prepare.bind(next);
  let queued = false, stepped = false, judged0 = 0, text0 = 0;
  const text = () => Number(Object.values(prepare("SELECT count(*) FROM memory_records WHERE text!=''").get()!)[0]);
  (next as { prepare: (sql: string) => StatementSync }).prepare = (sql: string) => {
    const statement = prepare(sql);
    if (STEP_SQL.has(sql)) { const run = statement.run.bind(statement); (statement as { run: StatementSync["run"] }).run = (...args: never[]) => { stepped = true; return run(...args); }; }
    return statement;
  };
  (next as { exec: (sql: string) => void }).exec = (sql: string) => {
    const begin = /^\s*BEGIN\b/i.test(sql) && !next.isTransaction, commit = /^\s*COMMIT\b/i.test(sql);
    if (commit && counting && queued) {
      queuedTx++; if (!stepped) starved++;
      // the walk judged a note in this transaction: its slice was spent before the job step began (NOTE_MS > the slice)
      if (marker.LATE_RESCAN.judged > judged0) { spentTx++; pastDeadline = Math.max(pastDeadline, text0 - text()); }
    }
    if (commit) queued = false;
    exec(sql);
    if (begin && counting) { queued = Number(Object.values(prepare(`SELECT count(*) ${JOBS}`).get()!)[0]) > 0; stepped = false; judged0 = marker.LATE_RESCAN.judged; text0 = text(); }
  };
  return next;
}
/** N records with text over THREADS conversations (one captured source each); `queue` queues their deletion: "delete" = the real deletion
 * commit of each conversation (this build), "v1.0.20" = the job rows v1.0.20's deletion left queued (its capture.ts:378 job: the same v2
 * shape, phases thread first) with their deny rows, the runner not yet started. */
function store(records: number, queue: "delete" | "v1.0.20" | "none", walk: "closing" | "catchup" | "tidy" | "full" | null = null): void {
  const root = mkdtempSync(join(tmpdir(), "murage-jobpace-")); roots.push(root); file = join(root, "messages.db");
  db = open(); migrateMemorySchema(db, "active"); ensureRevokeLateObjects(db);
  const fx = new WritetimeFixture(db);
  db.exec("BEGIN IMMEDIATE");
  for (let t = 0; t < THREADS; t++) fx.source(`jobpace-source-${t}`, "s-room", { thread: `jobpace-thread-${t}`, message: `m-${t}` });
  for (let i = 0; i < records; i++) fx.record(`jobpace-record-${String(i).padStart(5, "0")}`, 1, "s-room", [`jobpace-source-${i % THREADS}`]);
  db.exec("UPDATE memory_late_build SET ready=1 WHERE name IN ('evidence','origins')");
  db.exec("COMMIT");
  // the deletion's request slice does nothing here (its job is queued whole, as the copy's 108 jobs outlived their requests)
  INLINE_REVOCATION.ms = 0;
  for (let t = 0; t < THREADS && queue !== "none"; t++) {
    db.exec("BEGIN IMMEDIATE");
    if (queue === "delete") captureThreadDeletion(db, `jobpace-thread-${t}`);
    else {
      const thread = `jobpace-thread-${t}`, epoch = n("SELECT deletion_epoch FROM memory_meta WHERE id=1");
      db.prepare("INSERT OR IGNORE INTO memory_deny(kind,id,epoch,created_at) VALUES('thread',?,?,0)").run(thread, epoch);
      const job = forgetJob({ epoch, thread, threads: [thread], cause: "thread-deletion" }); job.phases.unshift("thread");
      createRevocationJob(db, job);
    }
    db.exec("COMMIT");
  }
  if (walk) {
    // a walk that moves on every slice: revoke 901 at its hold step with NOTES late notes (revoke 902 in flight keeps them); CLOSING: its
    // pending row stands (closing work); CATCH-UP: no pending row, the runner started with the start's catch-up; TIDY: neither
    fx.cert(true).job(901, 10).job(902, 10, "seeding");
    if (walk === "closing") fx.pending("T-hold", 1, 901);
    db.prepare("UPDATE memory_revoke_jobs SET phase='hold' WHERE revoke_id=901").run();
    const add = db.prepare("INSERT INTO memory_revoke_reached(revoke_id,thread_id,from_lsn) VALUES(?,?,?)");
    for (let i = 0; i < NOTES; i++) {
      const text = JSON.stringify({ c: { kind: "line", threadId: `T-late-${i}`, lsn: 100 + i }, r: [], g: [], e: false });
      add.run(marker.LATE_REVOKE, `${marker.LATE_PREFIX}${"5000".padStart(16, "0")}:${String(i + 1).padStart(8, "0")}:${"0".repeat(32)}:${text}`, 100 + i);
    }
  }
}

/** The real runner, owner idle, until no job row is queued and the marker owes nothing (or the cap). `stopAt`: a restart there (the runner
 * stopped, the connection closed, the process's pace ledger gone, the file opened again and the runner started on it). */
async function run(stopAt?: () => boolean, catchup = false, enough: () => boolean = () => starved > 0 || waitsQueued > 0): Promise<boolean> {
  vi.spyOn(ioBudget, "admissionIdle").mockImplementation(() => true);
  vi.spyOn(ioBudget, "nextAdmissionMs").mockReturnValue(37_000);
  vi.spyOn(console, "warn").mockImplementation(() => {}); vi.spyOn(console, "log").mockImplementation(() => {});
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] }); setRevokeBudgetClock();
  // FULL: this minute's write ledger already holds twice its budget when the runner starts (charged on the runner's own clock)
  if (fullLedger) noteRevokeBytes(2 * REVOKE_WRITE_BUDGET.bytesPerMinute);
  const real = performance.now.bind(performance);
  vi.spyOn(performance, "now").mockImplementation(() => real() + marker.LATE_RESCAN.judged * NOTE_MS);
  const start = () => wakeMemoryRevocation(() => db!, { busy: () => false, ...(catchup ? { catchup: true } : {}) });
  counting = true;
  start();
  let restarted = false;
  for (let i = 0; i < MAX_TICKS && (jobsOpen() > 0 || markerWorkPending(db!)) && !enough(); i++) {
    if (stopAt && !restarted && !db!.isTransaction && stopAt()) {
      restarted = true; stopMemoryRevocation(); db!.close(); resetRevokeWriteBudget(); db = open(); start();
    }
    await loopTurn(); await vi.advanceTimersByTimeAsync(1000); await loopTurn();
  }
  counting = false;
  return restarted;
}

it.each([
  ["N=10 records, deleted by the real deletion commit", 10, "delete", false],
  ["N=1000 records, deleted by the real deletion commit", 1000, "delete", false],
  // DESIGN-REVOKE-SIMPLE-1026 :256 (start / restart -> 0 rows) and P3 (0 rows at restart): the restart comes with every job queued, right
  // after the runner started (a SIMPLE runner ends the jobs inside one tick, so "half ended" is never seen); the jobs still end unpaced,
  // and a second restart on the ended store writes 0 rows
  ["N=1000 records, restart with the jobs queued, then a restart on the ended store", 1000, "delete", true],
  ["N=1000 records, jobs v1.0.20 left queued, upgraded", 1000, "v1.0.20", false],
  ["N=100 records beside a CLOSING walk (a pending row stands)", 100, "delete", false, "closing"],
  ["N=100 records beside the start's CATCH-UP walk", 100, "delete", false, "catchup"],
  ["N=100 records beside a TIDY walk (no closing work, no catch-up)", 100, "delete", false, "tidy"],
  // FULL: v1.0.20's queued jobs hold no pending row (a deletion by this build does, and that is closing work), so this is the one queue the
  // write-ledger gate meets: a tidy walk, no closing work, no catch-up
  ["N=100 records, jobs v1.0.20 left queued, beside a TIDY walk, the write ledger FULL at the first tick", 100, "v1.0.20", false, "full"],
] as const)("W-JOB-PACE: a thread-deletion job takes no pace wait and no starved slice while it is queued, and every record's text is empty when the queue is (%s)", async (_label, records, queue, restart, walk: "closing" | "catchup" | "tidy" | "full" | null = null) => {
  store(records, queue, walk);
  expect({ jobs: jobsOpen() >= THREADS, text: withText(), walk: walk === null || markerWorkPending(db!) }, "setup: the deletions' jobs are queued, every record has its text, the walk is owed").toEqual({ jobs: true, text: records, walk: true });
  if (walk === "tidy") REVOKE_WRITE_BUDGET.bytesPerMinute = PACE_BYTES;
  // FULL: the write ledger is full at the first tick (a 1-byte minute charged 2 bytes); the tidy walk stays held by it after the jobs end,
  // so the run stops when they have (a held job is counted and the run goes on to the minute the ledger has room: the outcome is decided by
  // the job transactions, never by a run stopped before its first BEGIN)
  if (walk === "full") { REVOKE_WRITE_BUDGET.bytesPerMinute = 1; fullLedger = true; }
  // TIDY (DESIGN-REVOKE-SIMPLE-1026 D-1: the hold and tidy phases are deleted, an older build's revoke is settled by the open's one pass,
  // database.ts:441 settleOlderBuildRevokes) and FULL: the run stops when the jobs have ended; the walk is not the runner's to end
  const restarted = await run(restart ? () => true : undefined, walk === "catchup", walk === "full" || walk === "tidy" ? () => starved > 0 || jobsOpen() === 0 : undefined);
  expect(queuedTx, "setup: runner transactions began with a job row queued (an unhooked BEGIN counts nothing)").toBeGreaterThan(0);
  // the behaviour (r27 rig, MAIN-RULING :22187 (2)): slices with a job row queued in which no job row moved
  expect(starved, "starved runner transactions while a thread-deletion job was queued").toBe(0);
  // the behaviour (MAIN-RULING :22187 (1)): pace holds taken while a job row was queued
  expect(waitsQueued, "pace waits while a thread-deletion job was queued").toBe(0);
  if (walk === "closing" || walk === "catchup") {
    expect(spentTx, "setup: slices the walk spent before a queued job step began").toBeGreaterThan(0);
    // the behaviour (OPUS :22484 / FABLE :22490 High 1): what a job adds to a slice whose deadline had passed: one row, never half a slice
    expect(pastDeadline, "records a job step emptied in a slice whose deadline had passed").toBeLessThanOrEqual(1);
  }
  // the jobs ENDED: the queue is empty and no record keeps its words; the walk beside them ended too (it was not starved in their place)
  // TIDY: the walk beside the jobs is an older build's hold-phase revoke; the open settles it in one pass and then nothing is owed
  if (walk === "tidy") revokeCommit.settleOlderBuildRevokes?.(db!);
  expect({ jobs: jobsOpen(), text: withText(), walk: walk !== "full" && markerWorkPending(db!) }, "the jobs ended and emptied every record, and the walk ended").toEqual({ jobs: 0, text: 0, walk: false });
  if (restart) {
    expect(restarted, "setup: the runner was restarted with the jobs queued").toBe(true);
    // design :256 / P3: a restart on the ended store, then two idle minutes: the runner writes 0 rows (this connection's total_changes)
    stopMemoryRevocation(); db!.close(); resetRevokeWriteBudget(); db = open();
    wakeMemoryRevocation(() => db!, { busy: () => false });
    for (let i = 0; i < 120; i++) { await loopTurn(); await vi.advanceTimersByTimeAsync(1000); await loopTurn(); }
    expect(n("SELECT total_changes()"), "rows written by the runner after a restart on the ended store").toBe(0);
  }
}, 600_000);

it("W-JOB-PACE GUARD: with no job row queued, the marker's tidy walk still waits on the pace", async () => {
  // the marker's walk with no closing work and no catch-up (tidy): the hold step's late notes, no job row
  store(0, "none", "tidy");
  expect({ jobs: jobsOpen(), marker: markerWorkPending(db!) }, "setup: marker work, no job row").toEqual({ jobs: 0, marker: true });
  // runs until the walk ends or its first pace wait
  await run(undefined, false, () => waits > 0);
  expect(waits, "pace waits the marker's tidy walk took").toBeGreaterThan(0);
}, 600_000);
