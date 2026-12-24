// SPDX-License-Identifier: AGPL-3.0-or-later
// Witness owner: q1026-batchfix (1.0.26, BLOCKAUDIT-1216 row 5: q1025-batch 60e8a21b72 H2, the learning half). Scheduler owner:
// worker-controller.ts (scheduleLineageWarm, scheduleStatusScan, wake). Rulings: MAIN (DELETE PACING :19285(1): learning runs its owed
// work back to back, yielding only to an owner turn, no pace).
//
// On 8a2a1c3b98 a lineage-warm or status-scan slice still earned a pause of three times its length (holdFor), written to the shared
// deadline that wake() waits for: the learning pass an arrival owes waited behind it. The real MemoryWorkerController with a stand-in
// warmer step and idle pass; the slice's length is the clock it advances.
import { mkdirSync } from "node:fs";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DATA_DIR } from "../config.ts";
import { closeDatabase } from "../database.ts";
import { resetParkSweep } from "./park.ts";
import { setMemoryMode } from "./repository.ts";
import { noteStatusAsked } from "./status-scan.ts";
import { MemoryWorkerController } from "./worker-controller.ts";
import { stopWithFakeTimers } from "./testing/stop-controller.ts";
import { removeTempDirSync } from "../testing/cleanup.ts";

const scan = vi.hoisted(() => ({ slice: 0, bump: (_ms: number) => {} }));
vi.mock("./health.ts", async importOriginal => {
  const actual = await importOriginal<typeof import("./health.ts")>();
  // the status-scan slice's length: the real step, then the clock it held the loop for
  return { ...actual, stepHealthScan: (rows: number) => { const more = actual.stepHealthScan(rows); scan.bump(scan.slice); return more; } };
});
let controller: MemoryWorkerController, cost = 0;
beforeEach(() => {
  closeDatabase(); removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true }); setMemoryMode("capture"); resetParkSweep();
  cost = 0; scan.slice = 0; scan.bump = ms => { cost += ms; };
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "setImmediate", "clearImmediate", "Date"] });
  vi.setSystemTime(new Date("2026-10-10T00:00:00Z"));
  vi.spyOn(performance, "now").mockImplementation(() => Date.now() + cost);
});
afterEach(async () => { await stopWithFakeTimers(controller); vi.restoreAllMocks(); });

const learningAfterSlice = async (slice: () => void) => {
  const passes: number[] = [];
  controller = new MemoryWorkerController({
    onIdleConsolidation: async () => { passes.push(performance.now()); return false; },
    onLineageWarm: () => { cost += 1000; return false; },
  });
  controller.start();
  // An idle controller runs the idle pass on its 30 s sweep (controller-duty.test.ts).
  await vi.advanceTimersByTimeAsync(30_250);
  expect(passes.length, "fixture: the first idle pass ran").toBe(1);
  await vi.advanceTimersByTimeAsync(2_000);
  const before = cost;
  slice();
  await vi.advanceTimersByTimeAsync(1);
  expect(cost - before, "fixture: the slice ran and held the loop for one second").toBe(1000);
  const arrival = performance.now();
  controller.wake();
  await vi.advanceTimersByTimeAsync(500);
  return { passes, arrival };
};

it("a status-scan slice that held the loop for one second earns no pause: the learning pass an arrival owes runs at once", async () => {
  scan.slice = 1000;
  const { passes, arrival } = await learningAfterSlice(() => noteStatusAsked());
  expect(passes.length, "the learning pass is not held behind the scan slice's pause (was 3 s on 8a2a1c3b98)").toBe(2);
  expect(passes[1] - arrival).toBeLessThan(500);
});

it("a lineage-warm slice that held the loop for one second earns no pause: the learning pass an arrival owes runs at once", async () => {
  const { passes, arrival } = await learningAfterSlice(() => controller.wakeLineageWarm(0));
  expect(passes.length, "the learning pass is not held behind the warm slice's pause (was 3 s on 8a2a1c3b98)").toBe(2);
  expect(passes[1] - arrival).toBeLessThan(500);
});
