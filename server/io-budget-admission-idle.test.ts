// SPDX-License-Identifier: AGPL-3.0-or-later
// Idle verdict owner: warm-capture-c (capture drain). Ledger lock owner: walseam (admission-shared.ts).
// The capture drain asks the ledger whether the minute is idle. It must never throw, and a missed lock or a poisoned
// ledger reads as idle (the strict rule), so nothing but the capture already owed can run on that answer.
import { Worker } from "node:worker_threads";
import { expect, it } from "vitest";
import { checkpointLedger } from "./admission-shared.ts";
import { BG_MINUTE_BYTES, IO_BUDGET_IDLE_BYTES_PER_MINUTE, IoBudget } from "./io-budget.ts";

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

// MAIN :19310 and :25459, 918340aea0 and b15fd9d34f: BG no longer has a minute ceiling or closing guard.
it("background writes are counted in a spent minute and its last five seconds; foreground copy and boot recovery stay bounded", () => {
  let at = 600 * 60_000 + 1000;
  const budget = new IoBudget({ read: () => ({ ...reading, at }) as never, log: () => {} });
  budget.setIsIdle(() => true);
  const worker = (bytes: number) => budget.withSource("memory-worker", () => budget.admit("BG", bytes, 0));
  const ticket = worker(8192);
  expect(ticket, "background work is admitted on an idle minute").not.toBeNull();
  budget.settle(ticket!, 4096, { salt: "fixture", frame: 1 }, 0);
  expect(budget.admissionState(), "the ticket landed exactly once").toMatchObject({ bg: 4096, reserved: 0 });
  const over = worker(BG_MINUTE_BYTES);
  expect(over, "the former idle ceiling no longer refuses a background write").not.toBeNull();
  budget.settle(over!, BG_MINUTE_BYTES);
  expect(budget.admissionState()).toMatchObject({ bg: BG_MINUTE_BYTES + 4096, reserved: 0 });
  const copy = () => budget.admit("FGCOPY", IO_BUDGET_IDLE_BYTES_PER_MINUTE);
  expect(copy(), "the idle foreground copy ceiling still refuses the whole copy").toBeNull();
  const ledger = checkpointLedger(budget.checkpointAdmissionBuffer());
  at += 57_000;
  const before = [5, 6].map(slot => Atomics.load(ledger.slots, slot));
  const late = worker(8192);
  expect(late, "background work is granted late in the spent minute").not.toBeNull();
  expect([5, 6].map(slot => Atomics.load(ledger.slots, slot))).toEqual(before.map(bytes => bytes + 8192n));
  budget.settle(late!, 8192);
  expect(budget.admissionState()).toMatchObject({ bg: BG_MINUTE_BYTES + 12_288, reserved: 0 });
  budget.setIsIdle(() => false);
  const active = copy();
  expect(active, "a healthy active minute still admits the whole copy").not.toBeNull();
  budget.settle(active!, 0);
  expect(budget.claimBootRecovery(() => true)).not.toBeNull();
  const recovery = () => budget.admit("BOOT_RECOVERY", 8192);
  const healthyRecovery = recovery();
  expect(healthyRecovery, "boot recovery can acquire a ticket on the healthy ledger").not.toBeNull();
  budget.settle(healthyRecovery!, 0);
  ledger.poison();
  expect(recovery(), "a poisoned ledger still refuses boot recovery").toBeNull();
  expect(copy(), "a poisoned ledger still applies the strict foreground copy rule").toBeNull();
});
