// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// q1026-revokestorm W-CKPT-STORM (MAIN-RULING :20081 (d), ledger M03). Owners: witness + controller gate = q1026-revokestorm; the debt
// back-off (checkpointRetry) = q1022-idlerest; rulings = MAIN. Real store (seandb-1209 copy, q1026-revokestorm-r5 ev/idle-1209.txt F2/F4):
// two checkpoint markers whose evidence is still being checked were rolled about 120 times a minute while the index scrub woke the
// controller about once a second, because every tick ran the marker walk (worker-controller.ts:1315) and the back-off only set the idle
// timer. Minutes with those rolls wrote 6.9-10.2 MiB, minutes without 2.8-3.9 (M03 bar 4). Now a walk pass runs when its back-off is due,
// whatever woke the tick; a debt that changed or moved is still looked at at once.
// The real controller, its own timers, the real database and debt markers; other work wakes it through the production notice
// (notifyMemoryWork, the io-budget memory-work wake). Only the shared roll (consolidate.ts refreshMemoryCheckpoint) answers "checking".
import type { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { closeDatabase, database, transaction } from "../database.ts";
import { ioBudget } from "../io-budget.ts";
import { ownerFirst } from "../owner-first.ts";
import { stopWalMaintenance } from "../wal-maintenance.ts";
import { captureMessage } from "./capture.ts";
import { resetHealthScan } from "./health.ts";
import { notifyMemoryWork } from "./jobs.ts";
import { reconcileMemoryRoster } from "./policy.ts";
import { setMemoryMode } from "./repository.ts";
import { resetRetentionScan } from "./retention.ts";
import { storeAnchorMessage } from "./testing/anchor-message.ts";
import { freshDataDir } from "./testing/recall-fixture.ts";
import { WritetimeFixture } from "./testing/writetime-fixture.ts";
import { MEMORY_IDLE_SWEEP_MS, MemoryWorkerController } from "./worker-controller.ts";
import type { Message } from "../store.ts";

const fault = vi.hoisted(() => ({ checking: true, calls: 0 }));
vi.mock("./consolidate.ts", async original => {
  const actual = await original<typeof import("./consolidate.ts")>();
  return { ...actual, refreshMemoryCheckpoint: (...args: Parameters<typeof actual.refreshMemoryCheckpoint>) => {
    fault.calls++;
    if (fault.checking) return { status: "deferred" as const, reason: "evidence-checking" };
    return actual.refreshMemoryCheckpoint(...args);
  } };
});

const THREADS = ["t-0", "t-1"], ROSTER = [...THREADS, "t-2"];
let controller: MemoryWorkerController | undefined, waker: ReturnType<typeof setInterval> | undefined;
beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "setImmediate", "clearImmediate", "Date", "performance"] });
  vi.setSystemTime(new Date("2026-12-09T00:00:00Z"));
  freshDataDir("active");
  closeDatabase(); await stopWalMaintenance(); // in this order: stopped under an open database it drops this process's SQLite locks on it
  reconcileMemoryRoster({ memoryRosterRevision: 1, bots: ROSTER.map((threadId, n) => ({ id: `bot-${n}`, threadId })), groups: [] });
  const fixture = new WritetimeFixture(database()).cert(true);
  for (const thread of ROSTER) fixture.ready(thread, true);
  resetHealthScan(); resetRetentionScan();
  vi.spyOn(ownerFirst, "admit").mockReturnValue({ admitted: true, forced: false });
  fault.checking = true; fault.calls = 0;
});
afterEach(async () => { if (waker) clearInterval(waker); waker = undefined; await controller?.stop(); controller = undefined; ioBudget.setIsIdle(() => false); closeDatabase(); vi.restoreAllMocks(); vi.useRealTimers(); });

const debts = (db: DatabaseSync) => db.prepare("SELECT id FROM memory_scope_bindings WHERE subject_type='system' AND subject_id='checkpoint-pending'").all().length;
function owedToolRow(db: DatabaseSync, thread: string, id: string) {
  transaction(() => {
    storeAnchorMessage(db, thread, id, "notes.md: 3 lines kept", "bot");
    captureMessage(db, thread, { at: 1, id, role: "bot", kind: "activity", turnId: `turn-${id}`, text: "notes.md: 3 lines kept", tool: { name: "read_file", ok: true } } as unknown as Message);
  });
}

it("W-CKPT-STORM two checking markers while other work wakes the controller twice a second: rolls stay at the idle-sweep rate (base: every tick), a new marker is looked at at once, and the drained debt is rolled within one sweep", async () => {
  const db = database();
  for (const thread of THREADS) owedToolRow(db, thread, "tool-1");
  expect(debts(db), "fixture: two threads owe a checkpoint marker each").toBe(2);
  setMemoryMode("capture");
  controller = new MemoryWorkerController({});
  controller.start();
  // other work (the index scrub on the real copy) wakes the controller twice a second through the production notice
  waker = setInterval(() => notifyMemoryWork(), 500);
  await vi.advanceTimersByTimeAsync(60_000);
  const wakes = () => (controller as unknown as { wakes: number }).wakes;
  const perMinute: number[] = [], wokenPerMinute: number[] = [];
  for (let minute = 0; minute < 5; minute++) { const before = fault.calls, w0 = wakes(); await vi.advanceTimersByTimeAsync(60_000); perMinute.push(fault.calls - before); wokenPerMinute.push(wakes() - w0); }
  expect(Math.min(...wokenPerMinute), `fixture: other work woke the controller every minute: ${JSON.stringify(wokenPerMinute)}`).toBeGreaterThanOrEqual(60);
  // the idle-sweep rate the back-off allows checking debt (controller-checkpoint-wait-1022 W-CHECKPOINT-CHECKING): a whole walk per sweep
  expect(Math.max(...perMinute), `rolls tried per checking minute while woken by other work: ${JSON.stringify(perMinute)}`).toBeLessThanOrEqual(THREADS.length * (60_000 / MEMORY_IDLE_SWEEP_MS + 1));
  // new debt met during the back-off is rolled within one idle sweep (the bound W-CHECKPOINT-CHECKING sets for checking debt), whatever
  // the phase of the back-off it lands in
  await vi.advanceTimersByTimeAsync(7_300);
  const before = fault.calls;
  owedToolRow(db, "t-2", "tool-1");
  expect(debts(db), "fixture: a third thread owes its marker").toBe(3);
  await vi.advanceTimersByTimeAsync(MEMORY_IDLE_SWEEP_MS + 1_000);
  expect(fault.calls, "a new marker is rolled within one idle sweep").toBeGreaterThan(before);
  // the check drains: only the controller's own pace may roll the debt, within one idle sweep
  fault.checking = false;
  await vi.advanceTimersByTimeAsync(MEMORY_IDLE_SWEEP_MS + 1_000);
  expect(debts(db), "the drained debt is rolled within one idle sweep").toBe(0);
}, 60_000);
