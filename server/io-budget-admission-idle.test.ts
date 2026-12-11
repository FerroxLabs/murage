// SPDX-License-Identifier: AGPL-3.0-or-later
// Idle verdict owner: warm-capture-c (capture drain). Ledger lock owner: walseam (admission-shared.ts).
// The capture drain asks the ledger whether the minute is idle. It must never throw, and a missed lock or a poisoned
// ledger reads as idle (the strict rule), so nothing but the capture already owed can run on that answer.
import { Worker } from "node:worker_threads";
import { expect, it } from "vitest";
import { checkpointLedger } from "./admission-shared.ts";
import { IO_BUDGET_IDLE_BYTES_PER_MINUTE, IoBudget } from "./io-budget.ts";

const reading = { cpuMicros: 0, fsWriteBlocks: 0, meterBytes: 0 };
const fresh = (lines: string[] = []) => {
  const budget = new IoBudget({ read: () => ({ ...reading, at: Date.now() }) as never, log: line => lines.push(line) });
  budget.setIsIdle(() => false);
  return budget;
};

it("the idle verdict follows the owner's idle state while the ledger lock is free", () => {
  const budget = fresh();
  expect(budget.admissionIdle()).toBe(false);
  budget.setIsIdle(() => true);
  expect(budget.admissionIdle()).toBe(true);
  budget.setIsIdle(() => false);
  expect(budget.admissionIdle()).toBe(false);
});

it("a held ledger lock reads as idle without throwing, and the miss is counted", { timeout: 30_000 }, async () => {
  const budget = fresh();
  const buf = budget.checkpointAdmissionBuffer();
  const holder = new Worker(`const { parentPort, workerData, threadId } = require("node:worker_threads");
    const ledger = (0, eval)("(" + workerData.src + ")")(workerData.buf, threadId);
    ledger.lock(); parentPort.postMessage("held"); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1500); ledger.unlock();`,
  { eval: true, workerData: { buf, src: checkpointLedger.toString() } });
  try {
    await new Promise<void>((resolve, reject) => { holder.once("message", () => resolve()); holder.once("error", reject); });
    const before = budget.admissionHealth().lockTimeouts;
    expect(budget.admissionIdle(), "an owner who is active still reads idle when the lock is missed").toBe(true);
    expect(budget.admissionHealth().lockTimeouts).toBe(before + 1);
    expect(budget.admissionHealth().lastTimeoutSite).toBe("admissionIdle");
  } finally { await holder.terminate(); }
});

it("a poisoned ledger reads as idle even while the owner is active", () => {
  const budget = fresh();
  expect(budget.admissionIdle()).toBe(false);
  checkpointLedger(budget.checkpointAdmissionBuffer()).poison();
  expect(budget.admissionIdle()).toBe(true);
});

// CHANGED-EXPECTATION (q1025-cut2, MAIN-RULING SWARM 2026-12-07T06:58:37Z; was: on an idle minute nothing is admitted, the owed capture
// included): the idle clause is deleted. On an idle minute every background source is admitted under the idle byte allowance; over it, and
// while the ledger is poisoned (the strict rule), it is refused.
it("on an idle minute every background source is admitted under the idle byte allowance, never over it, and not while the ledger is poisoned", () => {
  // A fixed clock early in a minute keeps the closing guard out of this row.
  const at = 600 * 60_000 + 1000;
  const budget = new IoBudget({ read: () => ({ ...reading, at }) as never, log: () => {} });
  budget.setIsIdle(() => true);
  const worker = (bytes: number) => budget.withSource("memory-worker", () => budget.admit("BG", bytes, 0));
  const ticket = worker(8192);
  expect(ticket, "background work is admitted on an idle minute").not.toBeNull();
  budget.settle(ticket!, 4096, { salt: "fixture", frame: 1 }, 0);
  expect(budget.admissionState(), "the ticket landed exactly once").toMatchObject({ bg: 4096, reserved: 0 });
  expect(worker(IO_BUDGET_IDLE_BYTES_PER_MINUTE), "a write over the idle allowance is refused on an idle minute").toBeNull();
  checkpointLedger(budget.checkpointAdmissionBuffer()).poison();
  expect(worker(8192), "a poisoned ledger applies the strict idle rule").toBeNull();
});
