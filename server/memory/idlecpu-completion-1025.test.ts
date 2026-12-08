// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// Owners: these witnesses and the wake rule (worker-controller.ts ownerTickIdle) = q1025-idlecpu (MAIN-RULING :18604); the owner
// deletion fast path it bounds = q1025-forgetkill (MAIN-RULING :16617 (2)); the held completed source = q1025-int; rulings = MAIN.
// The Sean-Mac line on build #3 is the learning-fence read (learning-send.ts STAMP_SQL, main.memory_meta) under the memory-worker source,
// 450-900 a minute. The derived-work hook (index.ts onCompletedSource) reads that fence on every run; the idle gate refuses it
// (BG_DEFERRED), the controller holds it, the next tick runs it again, and its end is an arrival (wake). With an owner deletion owed that
// cannot progress, wake armed that tick at zero delay, past the pace and past the refusal's own minute: the refused run went round nonstop.
// Driven through the real MemoryWorkerController (start, completedSource, wake, tick, the helper's answers) on the real database and io
// budget; the forked helper is a stand-in and the hook is the option index.ts passes, here 50 ms and refused as the idle gate refuses it.
//   W-IC5  removals owed, the helper never starts: refused runs + ticks per idle minute <= the same server with nothing owed +20% (MAIN's bar)
//   W-IC6  only the index's scrub is owed: the same
//   W-IC7  an owner batch the helper answers and cannot settle (6add2fd242 held the batch, not the wake): the same
//   G-IC8  (guard) a new removal while only the scrub is owed, inside a refusal's minute, is sent within 2 s
//   G-IC9  (guard) removals owed at an idle start, inside a refusal's minute, are sent as soon as the helper is up (its answer gives the
//          priority back: worker-controller.ts scheduleTick)
import { EventEmitter } from "node:events";
import { fork } from "node:child_process";
import { mkdirSync } from "node:fs";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { BgDeferred } from "../bg-admission.ts";
import { DATA_DIR } from "../config.ts";
import { closeDatabase, database } from "../database.ts";
import { ioBudget } from "../io-budget.ts";
import { removeTempDirSync } from "../testing/cleanup.ts";
import { stopWalMaintenance } from "../wal-maintenance.ts";
import { notifyMemoryWork } from "./jobs.ts";
import { reconcileMemoryRoster } from "./policy.ts";
import { setMemoryMode } from "./repository.ts";
import { MemoryWorkerController } from "./worker-controller.ts";

vi.mock("node:child_process", async importOriginal => ({ ...await importOriginal<typeof import("node:child_process")>(), fork: vi.fn() }));
type IndexMessage = { type?: string; requestId?: string; records?: Array<{ id: string; version: number; deleted: boolean }> };
/** The helper stand-in. "removed": names every sent record removed; "scrub": the same, and its index still owes the scrub (worker.ts
 * index-result scrubOwed); "none": names none of them (the batch settles nothing). */
class Helper extends EventEmitter {
  connected = true; stderr = null;
  constructor(readonly batches: string[][], readonly answer: "removed" | "scrub" | "none", readonly openMs = 0) { super(); }
  send = vi.fn((message: IndexMessage) => {
    if (message.type === "init") setTimeout(() => { this.emit("message", { type: "index-opening" }); this.emit("message", { type: "initialised" }); }, this.openMs);
    if (message.type === "index") {
      const records = message.records ?? [];
      this.batches.push(records.map(r => r.id));
      const named = this.answer === "none" ? [] : records.map(r => ({ id: r.id, version: r.version, deleted: r.deleted }));
      setTimeout(() => this.emit("message", { type: "index-result", requestId: message.requestId, scrubOwed: this.answer === "scrub", records: named, embeddingStatus: "indexed" }), 10);
    }
    return true;
  });
  kill() { this.exit(); return true; } disconnect() { this.exit(); }
  exit() { if (!this.connected) return; this.connected = false; this.emit("exit", 0, null); }
}
let controller: MemoryWorkerController | undefined;
const reset = () => { closeDatabase(); removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true }); ioBudget.resetAdmissionForFixture(); ioBudget.resetBgRelief(); };
const end = async () => { await controller?.stop(); controller = undefined; closeDatabase(); vi.useRealTimers(); vi.restoreAllMocks(); ioBudget.setIsIdle(() => false); };
beforeEach(reset);
afterEach(end);

/** Ends a record as a Forget does (forget.ts): deleted, its words gone, its index removal owed. */
function forget(id: string) {
  const db = database(), scope = String(db.prepare("SELECT id FROM memory_scopes LIMIT 1").get()!.id);
  db.prepare("INSERT INTO memory_records(id,version,scope_id,kind,text,assertion,state,valid_from,created_at) VALUES(?,1,?,'fact','','owner-statement','deleted',0,0)").run(id, scope);
  db.prepare("INSERT INTO memory_projection_receipts VALUES(?,1,0,'delete-pending','delete-pending',NULL)").run(id);
}
const receipt = (id: string) => String(database().prepare("SELECT lexical_status FROM memory_projection_receipts WHERE record_id=?").get(id)!.lexical_status);
/** A started controller on an idle server whose derived-work hook is refused every time. `forgotten`: removals owed at the start;
 * `answer` undefined: the helper never says ready. */
async function fixture(forgotten: string[], answer?: "removed" | "scrub" | "none", openMs = 0) {
  reconcileMemoryRoster({ bots: [{ id: "a", threadId: "thread-a" }], groups: [] }); setMemoryMode("capture");
  for (const id of forgotten) forget(id);
  // (the log checkpointer runs on real time: under the fake clock it reads as stalled and its recovery steps become ticks of their own)
  await stopWalMaintenance();
  vi.useFakeTimers(); vi.setSystemTime(new Date("2026-12-08T00:00:00Z"));
  const batches: string[][] = [], runs: string[] = [];
  vi.mocked(fork).mockImplementation(() => {
    const helper = new Helper(batches, answer ?? "removed", openMs);
    if (answer) setTimeout(() => helper.emit("message", { type: "ready" }), 0);
    return helper as unknown as ReturnType<typeof fork>;
  });
  ioBudget.setIsIdle(() => true);
  const started = controller = new MemoryWorkerController({ startHoldMs: 0, onCompletedSource: async jobId => { runs.push(jobId); await new Promise(resolve => setTimeout(resolve, 50)); throw new BgDeferred(60_000); } });
  started.start();
  return { batches, runs, controller: started };
}
const seconds = async (n: number) => { for (let s = 0; s < n; s++) await vi.advanceTimersByTimeAsync(1_000); };
/** A capture's source completes ten seconds in (completedSource, the capture publication's own call); after a settling minute, refused runs
 * and ticks per minute over five idle minutes. */
async function idleMinutes(run: Awaited<ReturnType<typeof fixture>>) {
  await seconds(10);
  run.controller.completedSource("captured");
  await seconds(60);
  const runs0 = run.runs.length, wakes0 = run.controller.wakeCount;
  await seconds(5 * 60);
  expect(ioBudget.admissionIdle(), "setup: the server was idle throughout").toBe(true);
  expect(run.runs.length, "setup: the refused source was run at all").toBeGreaterThan(0);
  return { runsPerMinute: (run.runs.length - runs0) / 5, wakesPerMinute: (run.controller.wakeCount - wakes0) / 5 };
}
/** "Like background work": the same refused source on the same idle server with no deletion owed. */
async function background() {
  const measured = await idleMinutes(await fixture([]));
  await end(); reset();
  return measured;
}
/** MAIN's bar (:18604, nothing owed +20%); `extraWakes`: the deletion's own retries (helper start watch, the stalled batch's back-off). */
function bar(idle: { runsPerMinute: number; wakesPerMinute: number }, quiet: typeof idle, extraWakes: number, seen: string) {
  // 24ddcc9c43: about 1200 runs a minute, one every 50 ms (the run's own time): each refusal's end armed the next zero-delay tick
  expect(idle.runsPerMinute, `refused runs per idle minute: ${seen}`).toBeLessThanOrEqual(quiet.runsPerMinute * 1.2);
  expect(idle.wakesPerMinute, `ticks per idle minute: ${seen}`).toBeLessThanOrEqual(quiet.wakesPerMinute * 1.2 + extraWakes);
}

it("W-IC5: removals owed and a helper that never starts: an idle minute runs a refused completed source as often as with nothing owed", async () => {
  const quiet = await background();
  const run = await fixture(["forgotten-1"]);
  const idle = await idleMinutes(run);
  const seen = JSON.stringify({ idle, quiet, batches: run.batches.length, receipt: receipt("forgotten-1"), forks: vi.mocked(fork).mock.calls.length });
  console.log(`IC5 ${seen}`);
  expect({ batches: run.batches.length, receipt: receipt("forgotten-1"), started: vi.mocked(fork).mock.calls.length > 0 }, "setup: a helper was started for the removal and never took it")
    .toEqual({ batches: 0, receipt: "delete-pending", started: true });
  bar(idle, quiet, 6, seen);
}, 600_000);

it("W-IC6: only the index's scrub owed: an idle minute runs a refused completed source as often as with nothing owed", async () => {
  const quiet = await background();
  const run = await fixture(["forgotten-1"], "scrub");
  const idle = await idleMinutes(run);
  const seen = JSON.stringify({ idle, quiet, batches: run.batches, receipt: receipt("forgotten-1") });
  console.log(`IC6 ${seen}`);
  expect({ batches: run.batches, receipt: receipt("forgotten-1") }, "setup: the removal landed in one batch, the scrub stays owed").toEqual({ batches: [["forgotten-1"]], receipt: "deleted" });
  bar(idle, quiet, 0, seen);
}, 600_000);

it("W-IC7: an owner batch answered with nothing settled: an idle minute runs a refused completed source as often as with nothing owed", async () => {
  const quiet = await background();
  const run = await fixture(["forgotten-1"], "none");
  const idle = await idleMinutes(run);
  const seen = JSON.stringify({ idle, quiet, batches: run.batches.length, receipt: receipt("forgotten-1") });
  console.log(`IC7 ${seen}`);
  expect({ sent: run.batches.length > 0, receipt: receipt("forgotten-1") }, "setup: the batch went out and settled nothing").toEqual({ sent: true, receipt: "delete-pending" });
  // (the stalled batch's own back-off, 1 s doubling to 30 s: two a minute once it is there)
  bar(idle, quiet, 4, seen);
}, 600_000);

it("G-IC8: a new removal while only the scrub is owed and a refusal's minute is running is sent within 2 s", async () => {
  const run = await fixture(["forgotten-1"], "scrub");
  await seconds(10);
  run.controller.completedSource("captured");
  await seconds(5);
  expect({ batches: run.batches, refused: run.runs.length > 0 }, "setup: the first removal landed, the source was refused").toEqual({ batches: [["forgotten-1"]], refused: true });
  forget("forgotten-2"); notifyMemoryWork(); // forget.ts: the Forget's commit, then its notifyMemoryWork
  await seconds(2);
  expect({ batches: run.batches, receipt: receipt("forgotten-2") }, "two seconds after the second Forget").toEqual({ batches: [["forgotten-1"], ["forgotten-2"]], receipt: "deleted" });
}, 120_000);

it("G-IC9: removals owed at an idle start are sent as soon as the helper is up, also inside a refusal's minute", async () => {
  const run = await fixture(["forgotten-1"], "removed", 500);
  run.controller.completedSource("captured"); // refused 50 ms in: its minute (bgRetryAt) is running when the helper's index is open
  await seconds(3);
  expect({ batches: run.batches, receipt: receipt("forgotten-1"), refused: run.runs.length > 0 }, "three seconds after the idle start").toEqual({ batches: [["forgotten-1"]], receipt: "deleted", refused: true });
}, 120_000);
