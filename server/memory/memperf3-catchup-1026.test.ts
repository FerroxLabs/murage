// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// Owner: q1026-memperf3 (worker-controller.ts catch-up batch: turn hold (A)). Consumers: the memory helper's index batches.
//
// G04M-1026: on first launch the receipt catch-up drained 112,576 owed receipts in 5,000-record index transactions, one about every
// 2 min, beside the owner's turns (turn start p95 5.9 s). (A) a turn between POST and engine start holds the next catch-up batch, past the
// 3 s main-thread hold too; a batch in flight finishes. A batch of removals (an owner's Forget) is not held. The batch size stays
// INDEX_BATCH_RECORDS (nopace-1025 W6). The helper process is faked at the fork boundary only; the controller, its timers and the
// database are real.
import { EventEmitter } from "node:events";
import { fork } from "node:child_process";
import { mkdirSync } from "node:fs";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DATA_DIR } from "../config.ts";
import { closeDatabase, database, transaction } from "../database.ts";
import { ioBudget } from "../io-budget.ts";
import { removeTempDirSync } from "../testing/cleanup.ts";
import { reconcileMemoryRoster } from "./policy.ts";
import { setMemoryMode } from "./repository.ts";
import { MemoryWorkerController, TURN_HOLD_MAX_MS } from "./worker-controller.ts";
import { INDEX_BATCH_RECORDS } from "./worker-protocol.ts";

vi.mock("node:child_process", async importOriginal => ({ ...await importOriginal<typeof import("node:child_process")>(), fork: vi.fn() }));
type Message = { type?: string; requestId?: string; records?: Array<{ id: string; version: number; deleted: boolean }> };
type Batch = { size: number; deleted: number; at: number };
/** A helper that indexes every batch it is sent. */
class Helper extends EventEmitter {
  connected = true; stderr = null;
  constructor(public batches: Batch[], public onIndex: () => void) { super(); }
  send = vi.fn((message: Message) => {
    if (message.type === "init") setTimeout(() => { this.emit("message", { type: "index-opening" }); this.emit("message", { type: "initialised" }); }, 0);
    if (message.type === "index") {
      const records = message.records ?? [];
      this.batches.push({ size: records.length, deleted: records.filter(r => r.deleted).length, at: Date.now() });
      this.onIndex();
      setTimeout(() => this.emit("message", { type: "index-result", requestId: message.requestId, records: records.map(r => ({ id: r.id, version: r.version, deleted: r.deleted })), embeddingStatus: "indexed" }), 0);
    }
    return true;
  });
  kill() { this.crash(0); return true; } disconnect() { this.crash(0); }
  crash(code: number) { if (!this.connected) return; this.connected = false; this.emit("exit", code, null); }
}
let controller: MemoryWorkerController | undefined;
beforeEach(() => { closeDatabase(); removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true }); ioBudget.resetAdmissionForFixture(); });
afterEach(async () => { await controller?.stop(); controller = undefined; closeDatabase(); vi.useRealTimers(); vi.restoreAllMocks(); });

const OWED = 3_000;
/** The catch-up turn hold's bound (worker-controller.ts CATCHUP_TURN_HOLD_MAX_MS), as the owner-visible rule: a turn that has not started
 * in 60 s is not starting. */
const CATCHUP_HOLD_BOUND_MS = 60_000;
/** `count` owed receipts in `status` ('pending': the catch-up; 'delete-pending': an owner's Forget of that many records), of records in
 * `state` ('deleted': records already gone whose index copies are owed a removal on a plain 'pending' receipt). */
function fixture(count: number, status: "pending" | "delete-pending", onIndex: () => void = () => {}, state: "active" | "deleted" = "active") {
  vi.useFakeTimers(); vi.setSystemTime(new Date("2026-12-20T00:00:00Z"));
  reconcileMemoryRoster({ bots: [{ id: "a", threadId: "thread-a" }], groups: [] }); setMemoryMode("capture");
  const db = database(), scope = String(db.prepare("SELECT id FROM memory_scopes LIMIT 1").get()!.id);
  transaction(() => {
    const record = db.prepare("INSERT INTO memory_records(id,version,scope_id,kind,text,assertion,state,valid_from,created_at) VALUES(?,1,?,'fact','fixture text','owner-statement',?,0,0)");
    const receipt = db.prepare("INSERT INTO memory_projection_receipts VALUES(?,1,0,?,'pending',NULL)");
    for (let n = 0; n < count; n++) { const id = `rec-${String(n).padStart(5, "0")}`; record.run(id, scope, state); receipt.run(id, status); }
  });
  const batches: Batch[] = [];
  vi.mocked(fork).mockImplementation(() => { const helper = new Helper(batches, () => onIndex()); setTimeout(() => helper.emit("message", { type: "ready" }), 0); return helper as unknown as ReturnType<typeof fork>; });
  vi.spyOn(ioBudget, "backgroundRoom").mockReturnValue(1 << 30);
  vi.spyOn(ioBudget, "copyRoom").mockReturnValue(1 << 30);
  const owed = () => Number(db.prepare("SELECT count(*) AS n FROM memory_projection_receipts WHERE lexical_status IN ('pending','delete-pending')").get()!.n);
  return { batches, owed };
}

it("W-A a turn arriving during the catch-up holds the next catch-up batch until it has started, past the 3 s hold; the catch-up then goes on", async () => {
  // the owner's turn is accepted (index.ts holdForTurn) while the first catch-up batch is with the helper
  let release: (() => void) | undefined;
  // more than one batch of either size is owed, so the hold (not the batch size) decides whether a second batch starts
  const { batches, owed } = fixture(2 * INDEX_BATCH_RECORDS, "pending", () => { release ??= controller!.holdForTurn(); });
  controller = new MemoryWorkerController({ startHoldMs: 0 });
  controller.start();
  for (let step = 0; step < 600 && !release; step++) await vi.advanceTimersByTimeAsync(100);
  expect(release, "fixture: the turn arrived during the catch-up").toBeDefined();
  // its engine has not started for 6 x the 3 s hold: the batch in flight finishes, no next one starts
  await vi.advanceTimersByTimeAsync(6 * TURN_HOLD_MAX_MS);
  expect(batches.length, "no catch-up batch starts while the owner's turn is between POST and engine start").toBe(1);
  expect(owed(), "fixture: receipts are still owed").toBeGreaterThan(0);
  // the engine has the prompt: the catch-up goes on at once and finishes
  release!();
  await vi.advanceTimersByTimeAsync(2_000);
  expect(batches.length, "the next catch-up batch starts once the turn has started").toBeGreaterThan(1);
  for (let step = 0; step < 600 && owed() > 0; step++) await vi.advanceTimersByTimeAsync(1_000);
  expect(owed(), "the catch-up finishes").toBe(0);
});

it("W-A-FORGET an owner's Forget is not held by a starting turn: its removals go in one batch before the turn has started, as before", async () => {
  const { batches } = fixture(OWED, "delete-pending");
  controller = new MemoryWorkerController({ startHoldMs: 0 });
  // the owner's turn was accepted before the helper came up and has not reached its engine
  const release = controller.holdForTurn();
  controller.start();
  for (let step = 0; step < 50 && batches.length === 0; step++) await vi.advanceTimersByTimeAsync(100);
  expect(batches[0] && [batches[0].size, batches[0].deleted], "the removals go in one batch while the turn is starting").toEqual([OWED, OWED]);
  release();
});

it("W-A-BOUND a turn that never reaches its engine holds the catch-up for at most 60 s; the catch-up then goes on without its release", async () => {
  const { batches, owed } = fixture(OWED, "pending");
  controller = new MemoryWorkerController({ startHoldMs: 0 });
  // the owner's turn was accepted before the helper came up and is never released (its engine never starts, its release is lost)
  controller.holdForTurn();
  controller.start();
  await vi.advanceTimersByTimeAsync(CATCHUP_HOLD_BOUND_MS - 5_000);
  expect(batches.length, "no catch-up batch starts while the turn is starting, within the bound").toBe(0);
  for (let step = 0; step < 600 && owed() > 0; step++) await vi.advanceTimersByTimeAsync(1_000);
  expect(owed(), "past the bound the catch-up goes on and finishes though the turn was never released").toBe(0);
});

it("W-A-REMOVAL a removal owed on a plain receipt (a deleted record) is not held by a starting turn either: it goes in one batch at once", async () => {
  // Fable :42490 note 1: the hold kept only delete-pending receipts, narrower than the removal rule (indexHeldNow: state deleted too)
  const { batches } = fixture(OWED, "pending", () => {}, "deleted");
  controller = new MemoryWorkerController({ startHoldMs: 0 });
  const release = controller.holdForTurn();
  controller.start();
  for (let step = 0; step < 50 && batches.length === 0; step++) await vi.advanceTimersByTimeAsync(100);
  expect(batches[0] && [batches[0].size, batches[0].deleted], "the removals go in one batch while the turn is starting").toEqual([OWED, OWED]);
  release();
});

it("W-A-REMOVAL-DEEP a removal sorting after a full page of catch-up rows still goes at once while a turn is starting; the catch-up stays held", async () => {
  // Fable :42541 note 1: the starting-turn hold read one page of every pending row (delete-pending first, then by record id) and kept
  // its removals; a deleted record on a plain receipt behind INDEX_BATCH_RECORDS active rows was outside that page and waited 60 s
  const { batches, owed } = fixture(INDEX_BATCH_RECORDS + 1, "pending");
  const db = database(), scope = String(db.prepare("SELECT id FROM memory_scopes LIMIT 1").get()!.id);
  db.prepare("INSERT INTO memory_records(id,version,scope_id,kind,text,assertion,state,valid_from,created_at) VALUES('zz-removed',1,?,'fact','fixture text','owner-statement','deleted',0,0)").run(scope);
  db.prepare("INSERT INTO memory_projection_receipts VALUES('zz-removed',1,0,'pending','pending',NULL)").run();
  controller = new MemoryWorkerController({ startHoldMs: 0 });
  const release = controller.holdForTurn();
  controller.start();
  for (let step = 0; step < 50 && batches.length === 0; step++) await vi.advanceTimersByTimeAsync(100);
  expect(batches[0] && [batches[0].size, batches[0].deleted], "the removal goes by itself while the turn is starting").toEqual([1, 1]);
  await vi.advanceTimersByTimeAsync(5_000);
  expect([batches.length, owed()], "the catch-up rows stay held while the turn is starting").toEqual([1, INDEX_BATCH_RECORDS + 1]);
  release();
});
