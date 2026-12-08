// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// Owners: this witness and the stall rule = q1025-idlecpu (MAIN-RULING :18604, Sean-Mac idle finding on build #3 24ddcc9c43); the owner
// deletion fast path it bounds = q1025-forgetkill (MAIN-RULING :16617 (2)); rulings = MAIN.
// An owed owner deletion whose removals the helper answers but cannot settle (its record is not deleted, so the receipt update leaves
// it delete-pending; or the answer names none of the rows) must wait like background work: on 24ddcc9c43 every answer woke the tick at
// zero delay and the same batch was sent again, nonstop (idle CPU ~107% on the real store). Driven through the real
// MemoryWorkerController (start, wake, tick, the helper's index-result handler and its receipt writes); only the forked helper is a
// stand-in that answers each index batch.
import { EventEmitter } from "node:events";
import { fork } from "node:child_process";
import { mkdirSync } from "node:fs";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DATA_DIR } from "../config.ts";
import { closeDatabase, database, transaction } from "../database.ts";
import { removeTempDirSync } from "../testing/cleanup.ts";
import { ensureScope } from "./policy.ts";
import { setMemoryMode } from "./repository.ts";
import { MemoryWorkerController } from "./worker-controller.ts";

vi.mock("node:child_process", async importOriginal => ({ ...await importOriginal<typeof import("node:child_process")>(), fork: vi.fn() }));
type Answer = "removed" | "none";
type IndexAsk = { type: "index"; requestId: string; records: Array<{ id: string; version: number }> };
/** The helper stand-in: answers every index batch 5 ms later, naming each sent record as removed ("removed") or naming none ("none"). */
class Helper extends EventEmitter {
  asks = 0;
  constructor(private answer: Answer) { super(); }
  send = vi.fn((message: { type?: string }) => {
    if (message.type === "init") setTimeout(() => this.emit("message", { type: "initialised" }), 0);
    if (message.type === "index") {
      const ask = message as IndexAsk; this.asks++;
      const records = this.answer === "removed" ? ask.records.map(r => ({ id: r.id, version: r.version, deleted: true })) : [];
      setTimeout(() => this.emit("message", { type: "index-result", requestId: ask.requestId, records }), 5);
    }
    return true;
  });
  kill = vi.fn(() => { this.emit("exit", 0); return true; });
  disconnect() { this.emit("exit", 0); }
}
let controller: MemoryWorkerController | null = null;
let helper: Helper;
beforeEach(() => {
  closeDatabase(); removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true });
  vi.useFakeTimers(); vi.setSystemTime(new Date("2026-12-08T00:00:00Z")); setMemoryMode("capture");
});
afterEach(async () => { await controller?.stop(); controller = null; closeDatabase(); vi.useRealTimers(); vi.restoreAllMocks(); vi.clearAllMocks(); });

/** `n` records with receipts owing an owner deletion's removal; `state` is the record's own state. */
function owed(prefix: string, n: number, state: "deleted" | "active") {
  const scope = ensureScope("conversation", "idlecpu"), db = database();
  transaction(() => {
    for (let i = 0; i < n; i++) {
      db.prepare("INSERT INTO memory_records(id,version,scope_id,kind,text,assertion,state,valid_from,created_at) VALUES(?,1,?,'fact',?,'observed',?,0,0)").run(`${prefix}-${i}`, scope, state === "deleted" ? "" : "kept words", state);
      db.prepare("INSERT INTO memory_projection_receipts VALUES(?,1,0,'delete-pending','delete-pending',NULL)").run(`${prefix}-${i}`);
    }
  });
}
const pending = (prefix: string) => Number(database().prepare("SELECT count(*) AS n FROM memory_projection_receipts WHERE record_id LIKE ? AND lexical_status='delete-pending'").get(`${prefix}-%`)!.n);
function start(answer: Answer) {
  helper = new Helper(answer);
  vi.mocked(fork).mockImplementation(() => { setTimeout(() => helper.emit("message", { type: "ready" }), 0); return helper as unknown as ReturnType<typeof fork>; });
  controller = new MemoryWorkerController({ startHoldMs: 0 });
  controller.start();
}
/** Index batches and ticks in one idle minute after `settleMs`, read a second at a time; a storm is cut at 60 asks in the minute (it has
 * shown itself), and a settle that already shows one (over 120 asks) goes straight to the measured minute. */
async function idleMinute(settleMs: number) {
  const settle0 = helper.asks;
  for (let t = 0; t < settleMs && helper.asks - settle0 <= 120; t += 1000) await vi.advanceTimersByTimeAsync(Math.min(1000, settleMs - t));
  const asks0 = helper.asks, wakes0 = controller!.wakeCount, forks0 = vi.mocked(fork).mock.calls.length;
  for (let s = 0; s < 60 && helper.asks - asks0 <= 60; s++) await vi.advanceTimersByTimeAsync(1000);
  const minute = { asks: helper.asks - asks0, wakes: controller!.wakeCount - wakes0, starts: vi.mocked(fork).mock.calls.length - forks0 };
  console.info(`idle minute ${JSON.stringify(minute)}`);
  return minute;
}

// Bar: once the back-off has reached one idle sweep (1+2+4+8+16 s, then 30 s), an idle minute is at most two index batches and a
// background tick's cadence; 24ddcc9c43 sent the same batch every 5 ms (the helper's answer time), cut here at 60.
for (const [row, answer] of [["W-IC1 a removal whose record is not deleted (the answer cannot settle the receipt)", "removed"], ["W-IC2 an answer that names none of the batch", "none"]] as const) {
  it(`${row}: the owed removal waits like background work, not a zero-delay tick loop`, { timeout: 180_000 }, async () => {
    owed("stuck", 4, "active");
    start(answer);
    const minute = await idleMinute(90_000);
    expect(pending("stuck")).toBe(4); // the rows really cannot settle: what is measured is the wait
    expect(minute.asks, JSON.stringify(minute)).toBeLessThanOrEqual(2);
    expect(minute.wakes, JSON.stringify(minute)).toBeLessThanOrEqual(10);
  });
}

it("G1 an owner deletion that can settle is still removed at once (q1025-forgetkill fast path kept)", async () => {
  owed("gone", 4, "deleted");
  start("removed");
  await vi.advanceTimersByTimeAsync(1000);
  expect(pending("gone")).toBe(0);
});

it("W-IC3 a new owner deletion made while a stalled batch waits is removed at once (the stall holds only that batch), and the stuck rows do not start a loop again", { timeout: 180_000 }, async () => {
  owed("stuck", 4, "active");
  start("removed");
  await vi.advanceTimersByTimeAsync(5000);
  owed("gone", 4, "deleted");
  controller!.wake();
  await vi.advanceTimersByTimeAsync(1000);
  expect(pending("gone")).toBe(0);
  expect(pending("stuck")).toBe(4);
  const minute = await idleMinute(90_000);
  expect(minute.asks, JSON.stringify(minute)).toBeLessThanOrEqual(2);
  expect(minute.wakes, JSON.stringify(minute)).toBeLessThanOrEqual(10);
});

it("W-IC4 a batch that settles nothing for a moment (the Forget's job ends its records 2 s later) is still removed within 4 s", async () => {
  owed("late", 4, "active");
  start("removed");
  await vi.advanceTimersByTimeAsync(2000);
  database().prepare("UPDATE memory_records SET state='deleted',text='' WHERE id LIKE 'late-%'").run();
  await vi.advanceTimersByTimeAsync(2000);
  expect(pending("late")).toBe(0);
});
