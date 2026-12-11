// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// Owner: q1026-kill-helperskips (worker-controller.ts indexBatchFailed / pendingIndexRecords / search, projection.ts PENDING).
// Consumers: memory search (search.ts, through the controller as its MemorySearchBridge) and the memory helper's index batches.
//
// KILLLIST-1025 L5. M18: a record whose index batch failed 3 times on its own was marked MEMORY_INDEX_RECORD_SKIPPED on its receipt and
// never tried again (the owner's save stayed out of the index for good). M3: the 65th search while the helper was starting was refused
// MEMORY_WORKER_NOT_READY. The helper process is faked at the fork boundary only; the controller, its timers and the database are real.
import { EventEmitter } from "node:events";
import { fork } from "node:child_process";
import { mkdirSync } from "node:fs";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DATA_DIR } from "../config.ts";
import { closeDatabase, database } from "../database.ts";
import { ioBudget } from "../io-budget.ts";
import { removeTempDirSync } from "../testing/cleanup.ts";
import { ownerMemoryTicket } from "./authority.ts"; import { forgetMemory } from "./forget.ts";
import { reconcileMemoryRoster } from "./policy.ts";
import { setMemoryMode } from "./repository.ts";
import { MemoryWorkerController } from "./worker-controller.ts";
import type { MemorySearchInput } from "./worker-protocol.ts";

vi.mock("node:child_process", async importOriginal => ({ ...await importOriginal<typeof import("node:child_process")>(), fork: vi.fn() }));
type Fault = "error" | "crash" | "none";
type Message = { type?: string; requestId?: string; records?: Array<{ id: string; version: number; deleted: boolean }> };
/** A helper that indexes every batch, except one holding `bad-record`: that batch fails the way `fault` says. Queries are answered. */
class Helper extends EventEmitter {
  connected = true; stderr = null;
  constructor(public fault: Fault, public batches: Array<{ id: string[]; deleted: string[]; at: number }>, public queries: string[]) { super(); }
  send = vi.fn((message: Message) => {
    if (message.type === "init") setTimeout(() => { this.emit("message", { type: "index-opening" }); this.emit("message", { type: "initialised" }); }, 0);
    if (message.type === "query") { this.queries.push(message.requestId!); setTimeout(() => this.emit("message", { type: "query-result", requestId: message.requestId, result: { hits: [], vectorRows: 0 } }), 0); }
    if (message.type === "index") {
      const records = message.records ?? [];
      this.batches.push({ id: records.map(r => r.id), deleted: records.filter(r => r.deleted).map(r => r.id), at: Date.now() });
      setTimeout(() => {
        if (this.fault === "none" || !records.some(r => r.id === "bad-record")) this.emit("message", { type: "index-result", requestId: message.requestId, records: records.map(r => ({ id: r.id, version: r.version, deleted: r.deleted })), embeddingStatus: "indexed" });
        else if (this.fault === "error") this.emit("message", { type: "index-error" });
        else this.crash(1);
      }, 0);
    }
    return true;
  });
  kill() { this.crash(0); return true; } disconnect() { this.crash(0); }
  crash(code: number) { if (!this.connected) return; this.connected = false; this.emit("exit", code, null); }
}
let controller: MemoryWorkerController | undefined;
beforeEach(() => { closeDatabase(); removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true }); ioBudget.resetAdmissionForFixture(); });
afterEach(async () => { await controller?.stop(); controller = undefined; closeDatabase(); vi.useRealTimers(); vi.restoreAllMocks(); });

function fixture(fault: Fault, rows: Array<[string, string | null]>) {
  vi.useFakeTimers(); vi.setSystemTime(new Date("2026-12-02T00:00:00Z"));
  reconcileMemoryRoster({ bots: [{ id: "a", threadId: "thread-a" }], groups: [] }); setMemoryMode("capture");
  const db = database(), scope = String(db.prepare("SELECT id FROM memory_scopes LIMIT 1").get()!.id);
  for (const [id, error] of rows) {
    db.prepare("INSERT INTO memory_records(id,version,scope_id,kind,text,assertion,state,valid_from,created_at) VALUES(?,1,?,'fact','fixture text','owner-statement','active',0,0)").run(id, scope);
    db.prepare("INSERT INTO memory_projection_receipts VALUES(?,1,0,'pending','pending',?)").run(id, error);
  }
  const batches: Array<{ id: string[]; deleted: string[]; at: number }> = [], queries: string[] = [];
  vi.mocked(fork).mockImplementation(() => { const helper = new Helper(fault, batches, queries); setTimeout(() => helper.emit("message", { type: "ready" }), 0); return helper as unknown as ReturnType<typeof fork>; });
  vi.spyOn(ioBudget, "backgroundRoom").mockReturnValue(1 << 30);
  // a removal (owner delete) is admitted on the copy room, not the background room: open it too, so its wait never depends on an earlier case
  vi.spyOn(ioBudget, "copyRoom").mockReturnValue(1 << 30);
  const receipt = (id: string) => db.prepare("SELECT lexical_status AS status,error FROM memory_projection_receipts WHERE record_id=?").get(id) as { status: string; error: string | null };
  return { batches, queries, receipt };
}

it.each<[Fault]>([["error"], ["crash"]])("W-M18-RETRY (%s) a record whose batch keeps failing is held, never skipped: the records beside it are indexed and it is sent again", async fault => {
  const { batches, receipt } = fixture(fault, [["bad-record", null], ["good-1", null], ["good-2", null]]);
  controller = new MemoryWorkerController({ startHoldMs: 0 });
  controller.start();
  await vi.advanceTimersByTimeAsync(40 * 60_000);
  const bad = () => batches.filter(batch => batch.id.includes("bad-record"));
  expect(bad().length, "fixture: the bad record was sent").toBeGreaterThanOrEqual(3);
  expect([receipt("good-1").status, receipt("good-2").status], "the records beside the bad one are indexed").toEqual(["indexed", "indexed"]);
  expect(receipt("bad-record").error, "the bad record's receipt is never marked skipped").toBeNull();
  const sent = bad().length, forks = vi.mocked(fork).mock.calls.length, ticks = controller.wakeCount;
  await vi.advanceTimersByTimeAsync(60 * 60_000);
  expect(bad().length, "the held record is sent again once its hold runs out").toBeGreaterThan(sent);
  expect(bad().slice(sent).every(batch => batch.id.length === 1), "a retry goes alone").toBe(true);
  // the hold doubles (1, 2, 4 ... 60 min): an hour of a record that always fails costs a handful of solo batches, never a hot loop
  expect(bad().length - sent, "retries are paced by the hold").toBeLessThanOrEqual(8);
  expect(vi.mocked(fork).mock.calls.length - forks, "no helper is started for a held record alone").toBeLessThanOrEqual(bad().length - sent);
  // memv2 E6: a held record alone arms no 30 s sweep. A retry costs its batch's own ticks, and after a crash one helper start, whose start
  // gates tick at the 30 s sweep until its first batch (about 14 min, so at most 32 ticks)
  expect(controller.wakeCount - ticks, "a held record alone does not keep the 30 s sweep going").toBeLessThanOrEqual(4 * (bad().length - sent) + 32 * (vi.mocked(fork).mock.calls.length - forks) + 4);
});

it("W-M18-HOLD-GONE a hold whose record is no longer pending (written again, forgotten) runs out quietly: no tick loop", async () => {
  const { batches, receipt } = fixture("error", [["bad-record", null], ["good-1", null]]);
  controller = new MemoryWorkerController({ startHoldMs: 0 });
  controller.start();
  await vi.advanceTimersByTimeAsync(40 * 60_000);
  expect(receipt("good-1").status, "fixture: the record beside the bad one is indexed").toBe("indexed");
  expect(batches.filter(batch => batch.id.includes("bad-record")).length, "fixture: the bad record was held").toBeGreaterThanOrEqual(3);
  // the owner forgets the record: its receipt leaves the pending set while its hold is still live
  database().prepare("DELETE FROM memory_projection_receipts WHERE record_id='bad-record'").run();
  const ticks = controller.wakeCount;
  // in 5 s steps past the longest hold (1 h), stopping at the first step a tick loop shows in (a loop is an assertion, not a hang)
  for (let step = 0; step < 750 && controller.wakeCount - ticks <= 4; step++) await vi.advanceTimersByTimeAsync(5_000);
  expect(controller.wakeCount - ticks, "the hold running out wakes the tick once, not in a loop").toBeLessThanOrEqual(4);
});

it("W-M18-FORGET-HELD a held record the owner then forgets has its removal sent before its hold runs out", async () => {
  const { batches, receipt } = fixture("error", [["bad-record", null], ["good-1", null]]);
  controller = new MemoryWorkerController({ startHoldMs: 0 });
  controller.start();
  await vi.advanceTimersByTimeAsync(40 * 60_000);
  const bad = () => batches.filter(batch => batch.id.includes("bad-record")).length;
  expect(bad(), "fixture: the bad record was held").toBeGreaterThanOrEqual(3);
  // wait for its next solo retry to fail: its hold is fresh from there, and at least 8 min long (1 min doubling past 3 failures)
  const before = bad();
  for (let step = 0; step < 900 && bad() === before; step++) await vi.advanceTimersByTimeAsync(5_000);
  await vi.advanceTimersByTimeAsync(5_000);
  expect(bad(), "fixture: the held record was retried and failed again").toBeGreaterThan(before);
  // the owner forgets it (the production forget: its revocation job ends the record and flips the same version's receipt to delete-pending)
  const sent = batches.length;
  forgetMemory(ownerMemoryTicket(), { kind: "record", id: "bad-record" });
  // 5 min, in steps (the revocation job and the wake's work run between them): well inside the hold, room for the removal's own copy admission
  for (let step = 0; step < 60; step++) await vi.advanceTimersByTimeAsync(5_000);
  expect(receipt("bad-record").status === "delete-pending" || receipt("bad-record").status === "deleted", "fixture: the forget reached the receipt").toBe(true);
  expect(batches.slice(sent).some(batch => batch.deleted.includes("bad-record")), "the removal (deleted) of a held record is sent before its hold runs out").toBe(true);
});

it("W-M18-UPGRADE a receipt an older build marked MEMORY_INDEX_RECORD_SKIPPED is pending again and gets indexed", async () => {
  const { batches, receipt } = fixture("none", [["bad-record", "MEMORY_INDEX_RECORD_SKIPPED"]]);
  controller = new MemoryWorkerController({ startHoldMs: 0 });
  controller.start();
  await vi.advanceTimersByTimeAsync(40 * 60_000);
  expect(receipt("bad-record").status, "the skipped receipt of an older build is retried and indexed").toBe("indexed");
  expect(batches.some(batch => batch.id.includes("bad-record")), "it was sent to the helper").toBe(true);
});

it("W-M3-NOCAP the 65th search while the helper starts is queued and answered, not refused MEMORY_WORKER_NOT_READY", async () => {
  const { queries } = fixture("none", []);
  controller = new MemoryWorkerController({ startHoldMs: 0 });
  const input: MemorySearchInput = { query: "notebook", scopeIds: [], policyRevision: 0, deletionEpoch: 0, historical: false, cursor: "", limit: 10, semantic: false };
  // outcomes are read as they settle (an unanswered search stays undefined; the assertion, not a hang, says so)
  const outcomes: string[] = [];
  for (let n = 0; n < 65; n++) void controller.search(input, new AbortController().signal).then(() => { outcomes[n] = "answered"; }, (error: Error) => { outcomes[n] = error.message; });
  await vi.advanceTimersByTimeAsync(1000);
  expect(outcomes[64], "the 65th search is answered").toBe("answered");
  expect(outcomes.filter(outcome => outcome === "answered").length, "every search is answered").toBe(65);
  expect(queries.length, "every search reached the helper").toBe(65);
});
