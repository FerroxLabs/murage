// SPDX-License-Identifier: AGPL-3.0-or-later
// Witness owner: q1026-batchfix (1.0.26, round 2: Medium 1 of 5d3557ad76). Scheduler owner: worker-controller.ts (wake, schedule,
// pauseFloorMs, the idle pass's continuation, scheduleLineageWarm, scheduleStatusScan). Rulings: MAIN (ROUND 2 q1026-batchfix: each
// family gets its own retry clock; DELETE PACING :19285(1): learning runs its owed work back to back).
//
// On 5d3557ad76 the learning pass an arrival owes (wake :1000), the idle pass's continuation (:1313) and the lineage-warm and status-scan
// continuations (:1532, :1561) all waited for the background pause, whichever family's refusal had set it. Here the refusal is the
// maintenance pass's (the budget refuses it: the only scripted part); the pause, the timers and the passes are the controller's own.
// Round 3 (MAIN ROUND 3 q1026-batchfix): row :596 witnesses the learning pass's own refusal clock (bgRetryMs, family "learning").
import { mkdirSync } from "node:fs";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { BgDeferred } from "../bg-admission.ts";
import { DATA_DIR } from "../config.ts";
import { closeDatabase } from "../database.ts";
import { resetParkSweep } from "./park.ts";
import { setMemoryMode } from "./repository.ts";
import { noteStatusAsked } from "./status-scan.ts";
import { MemoryWorkerController } from "./worker-controller.ts";
import { stopWithFakeTimers } from "./testing/stop-controller.ts";
import { removeTempDirSync } from "../testing/cleanup.ts";

const scan = vi.hoisted(() => ({ more: 0, steps: 0 }));
vi.mock("./health.ts", async importOriginal => {
  const actual = await importOriginal<typeof import("./health.ts")>();
  // the status scan has more to measure for `more` slices
  return { ...actual, stepHealthScan: (rows: number) => { actual.stepHealthScan(rows); scan.steps++; return scan.more-- > 0; } };
});
const PAUSE_MS = 60_000;
let controller: MemoryWorkerController, refuse = false, refusals = 0;
beforeEach(() => {
  closeDatabase(); removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true }); setMemoryMode("capture"); resetParkSweep();
  refuse = false; refusals = 0; scan.more = 0; scan.steps = 0;
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "setImmediate", "clearImmediate", "Date", "performance"] });
  vi.setSystemTime(new Date("2026-10-10T00:00:00Z"));
});
afterEach(async () => { await stopWithFakeTimers(controller); vi.restoreAllMocks(); });

const pauseLeft = () => (controller as unknown as { bgRetryAt: number }).bgRetryAt - performance.now();
/** A controller with an idle pass, a warmer and a maintenance pass; its 30 s sweep has run the first idle pass. */
async function started(pass: () => Promise<boolean>, warm: () => boolean = () => false) {
  const passes: number[] = [];
  controller = new MemoryWorkerController({
    onIdleConsolidation: async () => { passes.push(performance.now()); return pass(); },
    onLineageWarm: warm,
    onMaintenance: async () => { if (refuse) { refusals++; throw new BgDeferred(PAUSE_MS, true); } },
  });
  controller.start();
  await vi.advanceTimersByTimeAsync(30_250);
  expect(passes.length, "fixture: the first idle pass ran").toBe(1);
  return passes;
}
/** The maintenance pass the next 30 s sweep runs is refused: the background pause is up for a minute. */
async function refusedMaintenance() {
  refuse = true;
  await vi.advanceTimersByTimeAsync(30_000);
  expect(refusals, "fixture: the maintenance pass was refused").toBeGreaterThan(0);
  expect(pauseLeft(), "fixture: the refusal set the background pause").toBeGreaterThan(PAUSE_MS / 2);
}

it("row :1000: the learning pass an arrival owes runs at once inside another family's pause", async () => {
  const passes = await started(async () => false);
  await refusedMaintenance();
  await vi.advanceTimersByTimeAsync(2_000);
  const before = passes.length, arrival = performance.now();
  controller.wake();
  await vi.advanceTimersByTimeAsync(1_500);
  expect(pauseLeft(), "the pause is still set").toBeGreaterThan(PAUSE_MS / 4);
  expect(passes.length, "the owed learning pass is not parked behind the refused maintenance pass").toBe(before + 1);
  expect(passes.at(-1)! - arrival).toBeLessThan(1_500);
});

it("row :1313: the continuation of an idle pass that did work runs after the drain gap inside another family's pause", async () => {
  let finish: (worked: boolean) => void = () => {}, calls = 0;
  const passes = await started(() => ++calls === 2 ? new Promise<boolean>(resolve => { finish = resolve; }) : Promise.resolve(false));
  await vi.advanceTimersByTimeAsync(2_000);
  controller.wake();
  await vi.advanceTimersByTimeAsync(1_500);
  expect(passes.length, "fixture: the second pass is running").toBe(2);
  await refusedMaintenance();
  const done = performance.now();
  finish(true);
  await vi.advanceTimersByTimeAsync(2_000);
  expect(pauseLeft(), "the pause is still set").toBeGreaterThan(PAUSE_MS / 4);
  expect(passes.length, "the continuation is not parked behind the refused maintenance pass").toBe(3);
  expect(passes[2]! - done).toBeLessThan(2_000);
});

it("row :1532: a lineage-warm slice with more to warm is followed by the next slice inside another family's pause", async () => {
  let slices = 0;
  await started(async () => false, () => { slices++; return slices < 3; });
  await refusedMaintenance();
  slices = 0;
  controller.wakeLineageWarm(0);
  await vi.advanceTimersByTimeAsync(1_000);
  expect(pauseLeft(), "the pause is still set").toBeGreaterThan(PAUSE_MS / 4);
  expect(slices, "the warming continues back to back, not at the other family's refusal time").toBe(3);
});

it("row :1561: a status-scan slice with more to measure is followed by the next slice inside another family's pause", async () => {
  await started(async () => false);
  await refusedMaintenance();
  scan.more = 2; scan.steps = 0;
  noteStatusAsked();
  await vi.advanceTimersByTimeAsync(1_000);
  expect(pauseLeft(), "the pause is still set").toBeGreaterThan(PAUSE_MS / 4);
  expect(scan.steps, "the scan continues back to back, not at the other family's refusal time").toBe(3);
});

it("row :596: a refused learning pass is tried again at its own refusal time, even when an arrival during it owes a continuation", async () => {
  const OWN_MS = 5_000;
  let refuse2: (error: unknown) => void = () => {}, calls = 0;
  const passes = await started(() => ++calls === 2 ? new Promise<boolean>((_, reject) => { refuse2 = reject; }) : Promise.resolve(false));
  await vi.advanceTimersByTimeAsync(2_000);
  controller.wake();
  await vi.advanceTimersByTimeAsync(1_500);
  expect(passes.length, "fixture: the second pass is running").toBe(2);
  // an arrival during the run owes the pass its continuation (consolidationWake), after the drain gap and its one-second deadline
  controller.wake();
  await vi.advanceTimersByTimeAsync(500);
  const refused = performance.now();
  refuse2(new BgDeferred(OWN_MS, true));
  await vi.advanceTimersByTimeAsync(OWN_MS - 500);
  expect(passes.length, "the refused pass is not tried again before the time its refusal named").toBe(2);
  await vi.advanceTimersByTimeAsync(1_000);
  expect(passes.length, "and is tried again once that time has passed").toBe(3);
  expect(passes[2]! - refused).toBeGreaterThanOrEqual(OWN_MS);
});
