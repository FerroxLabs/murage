// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// Owners: these witnesses and the held-source retry rule (worker-controller.ts heldRetryAt, heldRetryDue) = q1025-idledrain (MAIN-RULING
// :18718 (2)); the held completed source itself = q1025-int (c4bd648b23); the write gate and its refusals = scperf-p1; rulings = MAIN.
// The owner's store on build #3 and #4, idle (the q1025-rcfinal idle rig, counted by stack): the reveal capture of a completed source
// (index.ts onCompletedSource -> reveal-capture.ts:314) read the learning fence and was refused its write (the minute's background room
// was spent) about 4 times a second for as long as the app ran: the controller held the refused source and EVERY tick ran it again (a
// capture tick comes through the refusal's minute every 250 ms; so does an owner deletion's).
// Driven through the real MemoryWorkerController (start, completedSource, notifyMemoryWork -> wake, tick, the helper's answers) on the
// real database and io budget; the forked helper is a stand-in and the hook is the option index.ts passes, here 50 ms and refused as
// the write gate refuses it (BgDeferred naming the minute). The store-level witness is the rig itself.
//   W-ID1  a tick inside the refusal's minute (an owner Forget's, which no refusal holds back) does not run the refused source again;
//          the Forget's removal still goes out at once (in this fixture the Forget's own writes leave the next minutes no room: G-ID3 has the rerun)
//   W-ID2  a minute with no background room does not run it either (the write would be refused again); it runs once room is back
//   G-ID3  (guard) a source refused once is run again at the refusal's time and is then done with (it is not lost, not run a third time)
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
/** A started controller on an idle server. The hook is refused its first `refusals` runs (the gate names the minute), then succeeds. */
async function fixture(refusals: number) {
  reconcileMemoryRoster({ bots: [{ id: "a", threadId: "thread-a" }], groups: [] }); setMemoryMode("capture");
  // (the log checkpointer runs on real time: under the fake clock it reads as stalled and its recovery steps become ticks of their own)
  await stopWalMaintenance();
  vi.useFakeTimers(); vi.setSystemTime(new Date("2026-12-08T00:00:00Z"));
  const batches: string[][] = [], runs: number[] = [], t0 = Date.now();
  vi.mocked(fork).mockImplementation(() => {
    const helper = new Helper(batches, "removed");
    setTimeout(() => helper.emit("message", { type: "ready" }), 0);
    return helper as unknown as ReturnType<typeof fork>;
  });
  ioBudget.setIsIdle(() => true);
  const started = controller = new MemoryWorkerController({ startHoldMs: 0, onCompletedSource: async () => {
    runs.push(Math.round((Date.now() - t0) / 1000)); await new Promise(resolve => setTimeout(resolve, 50));
    if (runs.length <= refusals) throw new BgDeferred(60_000);
  } });
  started.start();
  return { batches, runs, controller: started };
}
const seconds = async (n: number) => { for (let s = 0; s < n; s++) await vi.advanceTimersByTimeAsync(1_000); };

it("W-ID1: a tick inside the refusal's minute does not run the refused completed source again", async () => {
  const run = await fixture(Infinity);
  await seconds(10);
  run.controller.completedSource("captured"); // the capture publication's own call; refused 50 ms in, for the minute
  await seconds(5);
  expect(run.runs, "setup: the source was run once and refused").toEqual([10]);
  forget("forgotten-1"); notifyMemoryWork(); // forget.ts: the Forget's commit, then its notifyMemoryWork: an owner tick, inside the minute
  await seconds(5);
  expect({ batches: run.batches, receipt: receipt("forgotten-1") }, "setup: the owner tick ran inside the refusal's minute and sent the removal").toEqual({ batches: [["forgotten-1"]], receipt: "deleted" });
  expect(run.runs, "runs of the refused source (seconds since the start) 10 s into its refusal's minute").toEqual([10]);
  await seconds(40);
  expect(run.runs, "at one minute: still the one run").toEqual([10]);
}, 120_000);

it("W-ID2: a minute with no background room does not run the refused completed source", async () => {
  const run = await fixture(Infinity);
  // (the room the write gate itself reads, io-budget.ts beforeWrite; null: the real ledger's)
  let room: number | null = null; const real = ioBudget.backgroundRoom.bind(ioBudget);
  vi.spyOn(ioBudget, "backgroundRoom").mockImplementation(() => { const left = real(); return room ?? left; });
  await seconds(10);
  run.controller.completedSource("captured");
  await seconds(5);
  expect(run.runs, "setup: the source was run once and refused").toEqual([10]);
  room = 0; // the minute's background allowance is spent, as on the owner's store (an owed capture's writes)
  await seconds(60); const wakes0 = run.controller.wakeCount;
  await seconds(3 * 60);
  const spent = [...run.runs], ticksPerMinute = (run.controller.wakeCount - wakes0) / 3;
  console.log(`ID2 ${JSON.stringify({ spent, ticksPerMinute })}`);
  room = null;
  await seconds(2 * 60);
  expect(run.runs.length, `setup: the source is run again once a minute has room: ${JSON.stringify(run.runs)}`).toBeGreaterThan(spent.length);
  expect(spent, "runs of the refused source over four minutes with no background room").toEqual([10]);
  // (the base ran it twice a minute, a tick each; a tick that finds no room starts nothing)
  expect(ticksPerMinute, "ticks a minute while the held source waits for room").toBeLessThanOrEqual(4);
}, 120_000);

it("G-ID3: a completed source refused once is run again at the refusal's time and is then done", async () => {
  const run = await fixture(1);
  await seconds(10);
  run.controller.completedSource("captured");
  await seconds(5 * 60);
  expect(run.runs.length, `runs (seconds since the start): ${JSON.stringify(run.runs)}`).toBe(2);
  expect(run.runs[1], "the second run is the refusal's time (its minute), not later").toBeLessThanOrEqual(75);
}, 120_000);
