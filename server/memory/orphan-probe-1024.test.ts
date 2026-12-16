// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// Owners: orphan look + these witnesses = q1024-orphanprobe; the orphan sweep itself (H1) = q1022-closing-batch; the start's catch-up =
// q1024-revokecatchup; walker and pace (revoke-marker.ts, revoke-budget.ts) = their 1.0.3-1.0.23 lanes; ruling = MAIN (ADVISOR n4:10902).
// The runner's orphan look (memory-revocation.ts ORPHAN_SQL) reads every pending row and looks up each one's job row. Every slice's own
// commit wakes the runner (its job cursor update raises `revoke`), and the look ran again on each such wake: on a store with a long owed
// walk it was over half of the start's catch-up. It is now owed only when an orphan can have appeared. Every row drives the real runner
// (runner.wakeMemoryRevocation, as index.ts wakes it at listen with `catchup: true`) on a real file whose handle is opened as
// database.ts opens the server's (instrumentDatabase + installMemoryWake + observeConnection: the commit wake bus with its real triggers,
// which is what wakes the runner after each of its own commits). The only instrument is a counter on the handle's own prepared statement
// (the statement runs unchanged), so the same file runs on the pre-fix base.
//   SLICE    the cause: orphan looks over a whole owed walk against the walk's slices (base: one a slice)
//   INPROC   a job row this process deletes while its pending row stands (revoke-commit.ts policy commit prune) is found at the next
//            slices, not at the 64-slice re-look
//   PRUNE    the same through the walker's own prune of finished job rows (revoke-marker.ts pruneFinished), in the runner's slice
//   INLINE   the same through an owner's own forget commit, whose inline walk prunes finished job rows in the committing transaction
//   RESTART  a runner stopped and started again mid-walk looks at its start (an orphan left meanwhile is cleared at once)
//   STOP     an orphan an unseen writer leaves near the end of a short walk (no 64-slice re-look due) is cleared before the runner stops
//   FOREIGN  a job row deleted by a writer this process cannot see is found by the 64-slice re-look, mid-walk
//   SWEPT    a handle this runner swept earlier, holding an orphan and no job: a resuming wake clears it (the first tick's empty-queue
//            shortcut looked only on a handle not yet swept); SWEPTFAIL: the same when that tick's read fails once
//   STOPFAIL the orphan read failing through the end of a walk and once after it (a busy file): the runner does not stop on it, it reads again
//   BOUNDED  an orphan read that keeps failing: one retry, then the runner stops (never a loop), and the next start clears the orphan
//   RELOOK60 an unseen writer's orphan is found a minute after the last look (a walk that writes few slices), before 64 slices pass
//   START    an orphan standing at the start is cleared at the start (closing-batch-1022 ORPHAN keeps the idle rows)
//   FOLD     a folded member whose job row the walker's tidy deletes (revoke-marker.ts advance, the fold-members site) while its pending
//            row stands is found at the next slices, not at the 64-slice re-look
//   HELD     an orphan an unseen writer leaves while every job left sits out a failure (the runner waits on a backoff, it does not stop):
//            the look owed by the slice that moved nothing clears it when the runner comes back, not a minute later
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { instrumentDatabase, observeConnection, rawConnection } from "../io-budget.ts";
import { detachMemoryWake, installMemoryWake } from "./wake.ts";
import * as runner from "./memory-revocation.ts";
import * as budget from "./revoke-budget.ts";
import * as commit from "./revoke-commit.ts";
import { WritetimeFixture } from "./testing/writetime-fixture.ts";
import { seedRevokeBacklog } from "./testing/revoke-catchup-backlog.ts";

const SHAPE = { inherit: 1200, thread: 4, line: 1, bulkMark: 60, bulkFlow: 6 };
const REPROBE_SLICES = 64; // memory-revocation.ts CLOSING_REPROBE_SLICES
let f: WritetimeFixture;
let release: (() => void) | null = null;
/** As database.ts opens the main connection (instrumentDatabase, installWakeBus): every COMMIT on the handle reaches the wake bus. */
function openAsServer(): void {
  release = instrumentDatabase(f.db);
  const wake = installMemoryWake(f.db, rawConnection(f.db)!);
  expect({ installed: wake.installed, observed: wake.events ? observeConnection(f.db, wake.events) : false }, "the commit wake bus is on this handle").toEqual({ installed: true, observed: true });
}
const newProcess = () => { (runner as unknown as { resetRevokeCatchupForTest?: () => void }).resetRevokeCatchupForTest?.(); runner.resetMemoryRevocationStats(); budget.resetRevokeWriteBudget(); };
beforeEach(() => { newProcess(); f = new WritetimeFixture().cert(true); });
afterEach(() => {
  vi.restoreAllMocks(); vi.useRealTimers(); runner.stopMemoryRevocation();
  observeConnection(f.db, null); detachMemoryWake(f.db); release?.(); release = null; f.close();
  budget.setRevokeBudgetClock(); budget.resetRevokeWriteBudget(); runner.resetMemoryRevocationStats();
});
const count = (sql: string, ...args: Array<string | number>) => Number(Object.values(f.db.prepare(sql).get(...args) ?? { n: NaN })[0]);
const activeJobs = () => count("SELECT count(*) AS n FROM memory_revoke_jobs WHERE state IN ('active','undoing','seeding')");
const pendingRows = () => count("SELECT count(*) AS n FROM memory_deny_pending") + count("SELECT count(*) AS n FROM memory_deny_pending_scope");
const pendingOf = (revoke: number) => count("SELECT count(*) AS n FROM memory_deny_pending WHERE revoke_id=?", revoke);
const slices = () => runner.memoryRevocationStats.slices;
const LISTEN = { busy: () => false, catchup: true } as Parameters<typeof runner.wakeMemoryRevocation>[1];

/** Counts the runs of the runner's orphan read on this handle. The statement itself is the real one and runs unchanged. */
function orphanLooks(fail?: () => boolean): () => number {
  let n = 0;
  const prepare = f.db.prepare.bind(f.db);
  f.db.prepare = ((sql: string) => {
    const statement = prepare(sql);
    if (/^SELECT 1 FROM memory_deny_pending p WHERE NOT EXISTS \(SELECT 1 FROM memory_revoke_jobs j/.test(sql)) {
      const get = statement.get.bind(statement);
      statement.get = ((...args: never[]) => { n++; if (fail?.()) throw new Error("database is locked"); return get(...args); }) as typeof statement.get;
    }
    return statement;
  }) as typeof f.db.prepare;
  return () => n;
}
function listen(): void {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  // The runner ends a slice at a performance.now() deadline and pauses REVOCATION_PAUSE_FACTOR (3) times its measured ms (memory-revocation.ts), and
  // the byte ledger it waits on runs on the faked Date. On the real clock the slice count followed CPU and fsync jitter (390 to 531
  // slices over 6 runs on one box), and past about 500 slices the extra commits outran the 60,000 steps below: drained false, 4 to 6
  // runs in 10. Each read of the runner's clock costs a fixed 10 us instead, so the walk splits the same way every run (366 slices).
  { let virtual = 0; vi.spyOn(performance, "now").mockImplementation(() => (virtual += 0.01)); }
  budget.setRevokeBudgetClock();
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "log").mockImplementation(() => {});
  runner.wakeMemoryRevocation(() => f.db, LISTEN);
}
/** Steps the fake wall clock 4 ms at a time (the runner's shortest pause: at most a slice or two a step) until `until` holds. */
async function step(until: () => boolean, maxSteps: number): Promise<boolean> {
  for (let i = 0; i < maxSteps; i++) { if (until()) return true; await vi.advanceTimersByTimeAsync(4); }
  return until();
}
/** Mid-walk, right after an orphan look, so the next 64-slice re-look is a whole period away (or, on a runner that never looks again, a
 * fixed point of the walk: the row's own assertion then says what was lost). */
async function midWalkAfterALook(looks: () => number): Promise<void> {
  let seen = looks();
  await step(() => { const now = looks(); if ((slices() > REPROBE_SLICES && now > seen) || slices() > 2 * REPROBE_SLICES) return true; seen = now; return false; }, 20_000);
}
/** A finished revoke whose pending row was left standing (what a tidy or prune of an earlier build left): not an orphan while its job row is there. */
function leftBehind(revoke: number): void {
  f.job(revoke, 5).pending(`left-${revoke}`, 1, revoke);
  f.db.prepare("UPDATE memory_revoke_jobs SET phase='done',cursor='',state='done' WHERE revoke_id=?").run(revoke);
}

it("SLICE the owed walk at a start: the orphan read runs a bounded number of times, not once a slice", async () => {
  seedRevokeBacklog(f, SHAPE);
  const owed = activeJobs();
  openAsServer();
  const looks = orphanLooks();
  listen();
  const drained = await step(() => activeJobs() === 0 && pendingRows() === 0, 60_000);
  const n = slices();
  console.info(`ORPHANPROBE SLICE slices=${n} orphanLooks=${looks()} owedJobs=${owed} drained=${drained}`);
  expect({ drained, walked: n > 4 * REPROBE_SLICES, looked: looks() >= 1 }, "the walk ran to its end over many slices and the start looked for orphans").toEqual({ drained: true, walked: true, looked: true });
  expect(looks(), `orphan reads over ${n} slices (one at the start, one every ${REPROBE_SLICES} slices, one more when a deleted job row left a pending row)`).toBeLessThanOrEqual(Math.ceil(n / REPROBE_SLICES) + 4);
}, 600_000);

it("INPROC a job row this process deletes mid-walk while its pending row stands: the orphan is cleared within a few slices", async () => {
  seedRevokeBacklog(f, SHAPE);
  openAsServer();
  const looks = orphanLooks();
  listen();
  await midWalkAfterALook(looks);
  const R = 900_001;
  leftBehind(R);
  // the real prune of a policy commit (revoke-commit.ts): finished job rows below the new one go, the pending row of R stays
  f.db.exec("BEGIN IMMEDIATE"); commit.commitRevoke(f.db, { kind: "policy", cause: "policy-bump" }); f.db.exec("COMMIT");
  expect({ job: count("SELECT count(*) AS n FROM memory_revoke_jobs WHERE revoke_id=?", R), pending: pendingOf(R), walking: activeJobs() > 0 }, "the pending row has lost its job row, mid-walk").toEqual({ job: 0, pending: 1, walking: true });
  const at = slices();
  await step(() => pendingOf(R) === 0 || slices() - at > 2 * REPROBE_SLICES, 20_000);
  console.info(`ORPHANPROBE INPROC clearedAfterSlices=${slices() - at} pendingLeft=${pendingOf(R)} cleared=${runner.memoryRevocationStats.orphanPendingCleared}`);
  expect({ left: pendingOf(R), soon: slices() - at <= 8 }, "the orphan pending row is cleared within 8 slices of the delete").toEqual({ left: 0, soon: true });
}, 600_000);

it("FOREIGN a job row deleted by a writer this process cannot see: the 64-slice re-look finds the orphan mid-walk", async () => {
  seedRevokeBacklog(f, SHAPE);
  openAsServer();
  const looks = orphanLooks();
  listen();
  await midWalkAfterALook(looks);
  const R = 900_002;
  leftBehind(R);
  // no code of this process deletes the row: a bare statement, as another process's commit would leave the file
  f.db.prepare("DELETE FROM memory_revoke_jobs WHERE revoke_id=?").run(R);
  expect({ pending: pendingOf(R), walking: activeJobs() > 0 }).toEqual({ pending: 1, walking: true });
  const at = slices();
  await step(() => pendingOf(R) === 0 || slices() - at > 3 * REPROBE_SLICES, 40_000);
  console.info(`ORPHANPROBE FOREIGN clearedAfterSlices=${slices() - at} pendingLeft=${pendingOf(R)} walking=${activeJobs() > 0}`);
  expect({ left: pendingOf(R), within: slices() - at <= REPROBE_SLICES + 8 }, "the orphan pending row is cleared by the next 64-slice re-look").toEqual({ left: 0, within: true });
}, 600_000);

it("START an orphan standing when the runner starts is cleared at the start, before the walk's first re-look", async () => {
  seedRevokeBacklog(f, SHAPE);
  const R = 900_003;
  f.pending(`left-${R}`, 1, R); // no job row at all
  openAsServer();
  const looks = orphanLooks();
  listen();
  await step(() => pendingOf(R) === 0 || slices() > REPROBE_SLICES, 20_000);
  console.info(`ORPHANPROBE START clearedAtSlices=${slices()} pendingLeft=${pendingOf(R)} looks=${looks()}`);
  expect({ left: pendingOf(R), atStart: slices() <= 4 }, "cleared within the first slices of the start").toEqual({ left: 0, atStart: true });
}, 600_000);

it("PRUNE a finished job row the walker's own prune deletes while its pending row stands: the orphan is cleared within a few slices", async () => {
  seedRevokeBacklog(f, SHAPE);
  // a finished revoke with a pending row left standing, below the newest finished row (the prune keeps only the newest)
  const R = 900_004;
  leftBehind(R); f.job(R + 1, 5);
  f.db.prepare("UPDATE memory_revoke_jobs SET phase='done',cursor='',state='done' WHERE revoke_id=?").run(R + 1);
  openAsServer();
  const looks = orphanLooks();
  listen();
  // the start's own look runs before the first slice, while the job row is still there: nothing to find yet
  await step(() => count("SELECT count(*) AS n FROM memory_revoke_jobs WHERE revoke_id=?", R) === 0 || slices() > 3 * REPROBE_SLICES, 20_000);
  const at = slices();
  await step(() => pendingOf(R) === 0 || slices() - at > 2 * REPROBE_SLICES, 20_000);
  console.info(`ORPHANPROBE PRUNE prunedAtSlice=${at} clearedAfterSlices=${slices() - at} pendingLeft=${pendingOf(R)} looks=${looks()}`);
  expect({ pruned: count("SELECT count(*) AS n FROM memory_revoke_jobs WHERE revoke_id=?", R) === 0, left: pendingOf(R), soon: at <= REPROBE_SLICES - 16 && slices() - at <= 8 }, "the walker pruned the job row early in the walk and the orphan pending row is cleared within 8 slices of it").toEqual({ pruned: true, left: 0, soon: true });
}, 600_000);

it("INLINE a finished job row an owner's forget commit prunes inline while its pending row stands: the commit succeeds and the orphan is cleared within a few slices", async () => {
  seedRevokeBacklog(f, SHAPE);
  const lsn = count("SELECT next FROM memory_lsn WHERE id=1") + 100;
  f.owner("own-thread", "u", lsn).reply("own-thread", "reply", lsn + 1, { turnLsn: lsn });
  f.db.prepare("UPDATE memory_lsn SET next=? WHERE id=1").run(lsn + 10);
  openAsServer();
  const looks = orphanLooks();
  listen();
  await midWalkAfterALook(looks);
  const R = 900_006;
  leftBehind(R);
  // the owner's own revoke, walked inline in the committing transaction (revoke-commit.ts markInline): its finish prunes finished rows
  let mine = 0;
  f.db.exec("BEGIN IMMEDIATE");
  try { mine = commit.commitRevoke(f.db, { kind: "line", threadId: "own-thread", messageIds: ["reply"], cause: "forget" }); f.db.exec("COMMIT"); }
  catch (error) { if (f.db.isTransaction) f.db.exec("ROLLBACK"); mine = -1; console.info(`ORPHANPROBE INLINE commit threw ${error instanceof Error ? error.message : String(error)}`); }
  const prunedInCommit = count("SELECT count(*) AS n FROM memory_revoke_jobs WHERE revoke_id=?", R) === 0;
  const at = slices();
  await step(() => pendingOf(R) === 0 || slices() - at > 2 * REPROBE_SLICES, 20_000);
  console.info(`ORPHANPROBE INLINE mine=${mine} prunedInCommit=${prunedInCommit} clearedAfterSlices=${slices() - at} pendingLeft=${pendingOf(R)}`);
  expect({ committed: mine > 0, prunedInCommit, left: pendingOf(R), soon: slices() - at <= 8 }, "the forget commit succeeded, pruned the finished row inline, and the orphan pending row is cleared within 8 slices").toEqual({ committed: true, prunedInCommit: true, left: 0, soon: true });
}, 600_000);

it("RESTART a runner stopped and started again mid-walk on the same handle looks at its start: an orphan left meanwhile is cleared at once", async () => {
  seedRevokeBacklog(f, SHAPE);
  openAsServer();
  const looks = orphanLooks();
  listen();
  await midWalkAfterALook(looks);
  runner.stopMemoryRevocation();
  const R = 900_007;
  f.pending(`left-${R}`, 1, R); // no job row: left while no runner ran
  runner.wakeMemoryRevocation(() => f.db, LISTEN);
  const at = slices();
  await step(() => pendingOf(R) === 0 || slices() - at > 2 * REPROBE_SLICES, 20_000);
  console.info(`ORPHANPROBE RESTART clearedAfterSlices=${slices() - at} pendingLeft=${pendingOf(R)} walking=${activeJobs() > 0}`);
  expect({ left: pendingOf(R), soon: slices() - at <= 8 }, "cleared within 8 slices of the new start").toEqual({ left: 0, soon: true });
}, 600_000);

it("STOP an orphan an unseen writer leaves during a walk shorter than the re-look period is cleared before the runner stops", async () => {
  seedRevokeBacklog(f, { inherit: 60, thread: 0, line: 0, bulkMark: 0, bulkFlow: 0 });
  openAsServer();
  const looks = orphanLooks();
  listen();
  // after the start's own look, while the walk still has work
  await step(() => slices() >= 2, 2_000);
  const midWalk = activeJobs() > 0, R = 900_008;
  f.pending(`left-${R}`, 1, R); // no job row, and no code of this process wrote it
  // 8 simulated seconds at most: well inside the one-minute re-look, and the walk is over long before
  await step(() => pendingOf(R) === 0 && activeJobs() === 0, 2_000);
  const walkOver = activeJobs() === 0;
  console.info(`ORPHANPROBE STOP midWalk=${midWalk} slices=${slices()} walkOver=${walkOver} pendingLeft=${pendingOf(R)} looks=${looks()}`);
  expect({ midWalk, walkOver, beforeARelook: slices() < REPROBE_SLICES, left: pendingOf(R) }, "the walk ended in fewer slices than the re-look period and the orphan is cleared, not left for the next start").toEqual({ midWalk: true, walkOver: true, beforeARelook: true, left: 0 });
}, 600_000);

/** A short walk run to its end on this handle: the runner has swept the handle and stopped on an empty queue. */
async function sweptAndStopped(fail: () => boolean): Promise<{ drained: boolean; looks: () => number }> {
  seedRevokeBacklog(f, { inherit: 20, thread: 0, line: 0, bulkMark: 0, bulkFlow: 0 });
  openAsServer();
  const looks = orphanLooks(fail); // before the runner prepares its statement
  listen();
  const drained = await step(() => activeJobs() === 0 && pendingRows() === 0, 4_000);
  await vi.advanceTimersByTimeAsync(2_000); // every pause and retry of the finished run is over
  return { drained, looks };
}
it.each([["SWEPT", 0], ["SWEPTFAIL", 1]] as const)("%s an orphan and no job on a handle the runner swept earlier: a resuming wake clears it (orphan reads that fail first: %i)", async (name, failures) => {
  let failed = 0, armed = false;
  const { drained, looks } = await sweptAndStopped(() => armed && failed < failures && ++failed > 0);
  const R = 900_009;
  f.pending(`left-${R}`, 1, R); // no job row
  armed = true;
  const before = runner.memoryRevocationStats.orphanPendingCleared;
  runner.wakeMemoryRevocation(() => f.db, LISTEN);
  await step(() => pendingOf(R) === 0, 2_000);
  console.info(`ORPHANPROBE ${name} drained=${drained} pendingLeft=${pendingOf(R)} looks=${looks()} failed=${failed} cleared=${runner.memoryRevocationStats.orphanPendingCleared - before}`);
  expect({ drained, jobs: activeJobs(), left: pendingOf(R) }, "the orphan pending row on the already-swept handle is cleared after the wake").toEqual({ drained: true, jobs: 0, left: 0 });
  expect(failed, "the row's failing reads were really made").toBe(failures);
}, 600_000);

it("STOPFAIL the orphan read fails through the end of a walk (a busy file) and once more after it: the runner reads again and clears the orphan before it stops", async () => {
  seedRevokeBacklog(f, { inherit: 60, thread: 0, line: 0, bulkMark: 0, bulkFlow: 0 });
  openAsServer();
  let armed = false, duringWalk = 0, afterWalk = 0;
  // from the moment the orphan is left, every orphan read fails while the walk still has a job, and so does the first one made after
  // the walk's last job; every later read runs
  const looks = orphanLooks(() => {
    if (!armed) return false;
    if (activeJobs() > 0) { duringWalk++; return true; }
    return afterWalk < 1 && ++afterWalk > 0;
  });
  listen();
  await step(() => slices() >= 2, 2_000);
  const midWalk = activeJobs() > 0, R = 900_010;
  f.pending(`left-${R}`, 1, R); // no job row, and no code of this process wrote it
  armed = true;
  await step(() => pendingOf(R) === 0 && activeJobs() === 0, 2_000);
  console.info(`ORPHANPROBE STOPFAIL midWalk=${midWalk} slices=${slices()} failedDuringWalk=${duringWalk} failedAfterWalk=${afterWalk} pendingLeft=${pendingOf(R)} looks=${looks()}`);
  expect({ midWalk, walkOver: activeJobs() === 0, left: pendingOf(R) }, "the orphan is cleared after the read that failed, not left for the next start").toEqual({ midWalk: true, walkOver: true, left: 0 });
  expect(afterWalk, "the read after the walk's last job really failed once").toBe(1);
}, 600_000);

it("RELOOK60 an orphan an unseen writer leaves is found a minute after the last look, before the 64-slice re-look is due", async () => {
  seedRevokeBacklog(f, SHAPE);
  openAsServer();
  const looks = orphanLooks();
  listen();
  await midWalkAfterALook(looks);
  const R = 900_011;
  f.pending(`left-${R}`, 1, R); // no job row, and no code of this process wrote it
  await step(() => false, 2); // a few slices: nothing looks yet
  const early = pendingOf(R);
  vi.setSystemTime(Date.now() + 61_000); // the wall clock only: no timer is run by it
  const at = slices();
  await step(() => pendingOf(R) === 0 || slices() - at > REPROBE_SLICES, 20_000);
  console.info(`ORPHANPROBE RELOOK60 earlyLeft=${early} clearedAfterSlices=${slices() - at} pendingLeft=${pendingOf(R)} walking=${activeJobs() > 0}`);
  expect({ left: pendingOf(R), soon: slices() - at <= 8 }, "cleared within 8 slices of the minute passing").toEqual({ left: 0, soon: true });
}, 600_000);

it("BOUNDED an orphan read that keeps failing costs one retry and the runner stops; the next start, when the read works again, clears the orphan", async () => {
  seedRevokeBacklog(f, { inherit: 60, thread: 0, line: 0, bulkMark: 0, bulkFlow: 0 });
  openAsServer();
  let failing = false;
  const looks = orphanLooks(() => failing);
  listen();
  await step(() => slices() >= 2, 2_000);
  const midWalk = activeJobs() > 0, R = 900_012;
  f.pending(`left-${R}`, 1, R); // no job row, and no code of this process wrote it
  failing = true; // every orphan read fails from here on
  await step(() => activeJobs() === 0, 2_000);
  const atWalkEnd = looks();
  await vi.advanceTimersByTimeAsync(30_000); // half a simulated minute after the walk: a runner that retried in a loop reads all through it
  const after = looks() - atWalkEnd, kept = pendingOf(R);
  failing = false;
  runner.wakeMemoryRevocation(() => f.db, LISTEN);
  await step(() => pendingOf(R) === 0, 2_000);
  console.info(`ORPHANPROBE BOUNDED midWalk=${midWalk} readsAtWalkEnd=${atWalkEnd} readsIn30sAfter=${after} keptWhileFailing=${kept} pendingLeft=${pendingOf(R)}`);
  expect({ midWalk, walkOver: activeJobs() === 0, bounded: after <= 4 }, `orphan reads in the 30 s after the walk while every read fails (${after}): the stop's look, one retry, no more`).toEqual({ midWalk: true, walkOver: true, bounded: true });
  expect({ kept, left: pendingOf(R) }, "the orphan no read could see is kept, and cleared at the next start once the read works").toEqual({ kept: 1, left: 0 });
}, 600_000);

it("FOLD a folded member's job row the walker's tidy deletes (revoke-marker.ts advance, fold members) while its pending row stands: the orphan is cleared within a few slices", async () => {
  seedRevokeBacklog(f, SHAPE);
  // a member an earlier fold left in the map with its pending row standing; its bulk is the walk's first job, whose tidy deletes the
  // member's 'folded' job row. Not an orphan while that row is there.
  const R = 900_013, bulk = count("SELECT min(revoke_id) AS n FROM memory_revoke_jobs WHERE state='active'");
  f.job(R, 5).pending(`left-${R}`, 1, R);
  f.db.prepare("UPDATE memory_revoke_jobs SET phase='done',cursor='',state='folded' WHERE revoke_id=?").run(R);
  f.db.prepare("INSERT INTO memory_revoke_fold(old_id,bulk_id) VALUES(?,?)").run(R, bulk);
  openAsServer();
  const looks = orphanLooks();
  listen();
  // the start's own look runs before the first slice, while the member's job row is still there: nothing to find yet
  await step(() => count("SELECT count(*) AS n FROM memory_revoke_jobs WHERE revoke_id=?", R) === 0 || slices() > 3 * REPROBE_SLICES, 20_000);
  const at = slices(), walking = activeJobs() > 0;
  await step(() => pendingOf(R) === 0 || slices() - at > 2 * REPROBE_SLICES, 20_000);
  console.info(`ORPHANPROBE FOLD bulk=${bulk} memberGoneAtSlice=${at} clearedAfterSlices=${slices() - at} pendingLeft=${pendingOf(R)} looks=${looks()} walking=${walking}`);
  expect({ gone: count("SELECT count(*) AS n FROM memory_revoke_jobs WHERE revoke_id=?", R) === 0, walking, left: pendingOf(R), soon: at <= REPROBE_SLICES - 16 && slices() - at <= 8 }, "the bulk's tidy deleted the member's job row early in the walk and the orphan pending row is cleared within 8 slices of it").toEqual({ gone: true, walking: true, left: 0, soon: true });
}, 600_000);

it("HELD an orphan an unseen writer leaves while every job left sits out a failure: the look owed by the slice that moved nothing clears it when the runner comes back, long before the one-minute re-look", async () => {
  seedRevokeBacklog(f, { inherit: 3, thread: 0, line: 0, bulkMark: 0, bulkFlow: 0 });
  const owed = activeJobs();
  // every job's last write fails (memv2-c-inherit-1021's simulated step failure): each job is charged its own backoff and stays queued
  f.db.exec("CREATE TEMP TRIGGER orphanprobe_step_fails BEFORE UPDATE OF state ON main.memory_revoke_jobs WHEN NEW.state='done' BEGIN SELECT RAISE(ABORT,'simulated: step failed'); END");
  openAsServer();
  const looks = orphanLooks();
  listen();
  // every job has failed once and the runner has run the slice that found none of them runnable: it waits on the earliest backoff
  const allHeld = await step(() => runner.memoryRevocationStats.jobBackoffs >= owed, 400);
  await step(() => false, 5);
  const R = 900_014, looksBefore = looks(), slicesBefore = slices(), t0 = Date.now();
  f.pending(`left-${R}`, 1, R); // no job row, and no code of this process wrote it
  await step(() => pendingOf(R) === 0 || Date.now() - t0 > 20_000, 6_000);
  const ms = Date.now() - t0;
  console.info(`ORPHANPROBE HELD allHeld=${allHeld} owed=${owed} jobsLeft=${activeJobs()} clearedAfterMs=${ms} slices=${slicesBefore}->${slices()} looks=${looksBefore}->${looks()} pendingLeft=${pendingOf(R)} backoffs=${runner.memoryRevocationStats.jobBackoffs}`);
  expect({ allHeld, held: activeJobs() === owed && owed > 0, beforeARelook: slices() < REPROBE_SLICES }, "every job still sits out its failure: the runner has not stopped (no stop look) and no 64-slice re-look was due").toEqual({ allHeld: true, held: true, beforeARelook: true });
  expect({ left: pendingOf(R), soon: ms <= 10_000 }, "the orphan is cleared within 10 s of being left (the jobs' first backoff is 1 s), not at the one-minute re-look").toEqual({ left: 0, soon: true });
}, 600_000);
