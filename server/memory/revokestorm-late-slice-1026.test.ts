// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// Owners: the late-child rescan's slice (revoke-commit.ts rescanLateChildren, revoke-marker.ts advance hold step) + this witness =
// q1026-revokestorm (ledger M06, F1); the late notes' writer (revoke-commit.ts lateNote) = q1023-denyfable, unchanged; rulings = MAIN.
// M06 F1 (MAIN-RULING :20812, slice size, never a pace): on the owner's copy every runner slice over 12 ms (807 in 8 minutes, up to 51.5 ms
// against the 8 ms slice) was ONE hold step of a job reading its page of late notes (seat r26 ev/f1-gaps.txt: the gap from the hold step's
// start to the next deadline check). Each note's lookups are many small reads; the page ran to its end past the deadline.
// Entry point: the real runner (memory-revocation.ts wakeMemoryRevocation -> its slice -> markerSlice -> advance hold -> the rescan), closing
// work standing (a pending row), the production 8 ms slice. The clock charges each note judged NOTE_MS (performance.now, which the runner's
// deadline reads), so a note costs the same on any box: the witness counts notes judged inside each runner transaction.
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ioBudget } from "../io-budget.ts";
import * as runner from "./memory-revocation.ts";
import { resetRevokeWriteBudget, setRevokeBudgetClock } from "./revoke-budget.ts";
import * as marker from "./revoke-marker.ts";
import "./revoke-commit.ts";
import { WritetimeFixture } from "./testing/writetime-fixture.ts";

const NOTES = 200, NOTE_MS = 4, SLICE_MS = 8;
// at most the notes judged before the clock reaches the slice's deadline, plus the one a step always takes (the base read a page: 8-64)
const MOST_PER_COMMIT = Math.ceil(SLICE_MS / NOTE_MS);
let f: WritetimeFixture | null = null;
const loopTurn = (): Promise<void> => new Promise(resolve => setImmediate(resolve));
beforeEach(() => { resetRevokeWriteBudget(); marker.LATE_RESCAN.judged = 0; });
afterEach(() => {
  vi.restoreAllMocks(); vi.useRealTimers();
  runner.stopMemoryRevocation(); setRevokeBudgetClock(); resetRevokeWriteBudget();
  f?.close(); f = null;
});

/** Job 1 at its hold step (every mark written, its frontier empty), closing work standing (its pending row), NOTES late notes in write
 * order, none of them denied by job 1 (the common case on the copy). `others`: a second revoke in flight, so the notes stay and job 1's
 * place in them (its cursor) is all that moves it on. */
function holdFixture(others: boolean): WritetimeFixture {
  const fx = new WritetimeFixture().cert(true);
  fx.job(1, 10).pending("T-hold", 1, 1);
  fx.db.prepare("UPDATE memory_revoke_jobs SET phase='hold' WHERE revoke_id=1").run();
  if (others) fx.job(2, 10, "seeding");
  const add = fx.db.prepare("INSERT INTO memory_revoke_reached(revoke_id,thread_id,from_lsn) VALUES(?,?,?)");
  for (let i = 0; i < NOTES; i++) {
    const text = JSON.stringify({ c: { kind: "line", threadId: `T-late-${i}`, lsn: 100 + i }, r: [], g: [], e: false });
    add.run(marker.LATE_REVOKE, `${marker.LATE_PREFIX}${"5000".padStart(16, "0")}:${String(i + 1).padStart(8, "0")}:${"0".repeat(32)}:${text}`, 100 + i);
  }
  return fx;
}
const notesLeft = (fx: WritetimeFixture) => Number(fx.db.prepare("SELECT count(*) AS n FROM memory_revoke_reached WHERE thread_id>='late:' AND thread_id<'late;'").get()!.n);
const job1 = (fx: WritetimeFixture) => String(fx.db.prepare("SELECT state FROM memory_revoke_jobs WHERE revoke_id=1").get()?.state ?? "pruned");

/** Runs the runner until job 1 leaves its hold step (or the cap): the notes judged inside each runner transaction. */
async function run(fx: WritetimeFixture): Promise<number[]> {
  vi.spyOn(ioBudget, "admissionIdle").mockImplementation(() => true);
  vi.spyOn(ioBudget, "nextAdmissionMs").mockReturnValue(37_000);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] }); setRevokeBudgetClock();
  vi.spyOn(console, "warn").mockImplementation(() => {});
  const real = performance.now.bind(performance);
  vi.spyOn(performance, "now").mockImplementation(() => real() + marker.LATE_RESCAN.judged * NOTE_MS);
  const perCommit: number[] = [], exec = fx.db.exec.bind(fx.db);
  let at = 0;
  (fx.db as { exec: (sql: string) => void }).exec = (sql: string) => {
    exec(sql);
    if (/^\s*COMMIT\b/i.test(sql)) { perCommit.push(marker.LATE_RESCAN.judged - at); at = marker.LATE_RESCAN.judged; }
  };
  runner.wakeMemoryRevocation(() => fx.db, { busy: () => false, sliceMs: SLICE_MS });
  for (let i = 0; i < 2_000 && job1(fx) === "active"; i++) { await loopTurn(); await vi.advanceTimersByTimeAsync(50); await loopTurn(); }
  return perCommit;
}

it.each([
  ["another revoke in flight (the notes stay; job 1 moves on by its place in them)", true],
  ["job 1 the last in flight (it removes each note it reads)", false],
])(`W-LATE-SLICE: the hold step's late-note rescan ends at the runner slice's deadline: no runner transaction judges more than ${MOST_PER_COMMIT} notes of ${NOTE_MS} ms in an ${SLICE_MS} ms slice, and the job still judges every note once and leaves its hold (%s)`, async (_label, others) => {
  f = holdFixture(others);
  expect(notesLeft(f), "setup: the notes are written").toBe(NOTES);
  const perCommit = await run(f);
  // the walk is not stalled by the shorter step: every note judged exactly once, the job past its hold step
  expect({ judged: marker.LATE_RESCAN.judged, job1: job1(f) !== "active", notesLeft: notesLeft(f) }, "the rescan finished")
    .toEqual({ judged: NOTES, job1: true, notesLeft: others ? NOTES : 0 });
  // the behaviour (F1): the most notes one runner transaction judged
  expect(Math.max(...perCommit), "notes judged in one runner transaction").toBeLessThanOrEqual(MOST_PER_COMMIT);
  expect(perCommit.filter(k => k > 0).length, "runner transactions that judged notes were measured (an unhooked COMMIT measures nothing)").toBeGreaterThan(1);
}, 120_000);
