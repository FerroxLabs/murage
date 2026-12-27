// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// A helper on ONNX Runtime WebAssembly leaves when it has been idle (worker.ts) and the controller starts a new one on demand. Whatever
// arrives while the helper is leaving (a search, a record to work on) waits for the next helper and succeeds; a turn's start warms the
// next helper so its model is loaded before recall asks; a helper that never leaves (native) changes nothing.
import { EventEmitter } from "node:events";
import { fork } from "node:child_process";
import { mkdirSync } from "node:fs";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DATA_DIR } from "../config.ts";
import { closeDatabase, database } from "../database.ts";
import { captureSource } from "./capture.ts";
import { setMemoryMode } from "./repository.ts";
import { MemoryWorkerController } from "./worker-controller.ts";

import { removeTempDirSync } from "../testing/cleanup.ts";
vi.mock("node:child_process", async importOriginal => ({ ...await importOriginal<typeof import("node:child_process")>(), fork: vi.fn() }));
type Sent = { type?: string; requestId?: string };
class Helper extends EventEmitter {
  sent: Sent[] = [];
  /** How long after "idle-exit" the process is gone (a real process takes a moment to end). */
  exitAfterMs = 50;
  /** Whether this helper runs the model on WebAssembly (a native helper never idle-exits and ignores "warm"). */
  wasm = true;
  send = vi.fn((message: Sent) => {
    this.sent.push(message);
    if (message.type === "init") setTimeout(() => this.emit("message", { type: "initialised", wasm: this.wasm }), 0);
    if (message.type === "warm") setTimeout(() => this.emit("message", { type: "model-ready" }), 0);
    if (message.type === "query") setTimeout(() => this.emit("message", { type: "query-result", requestId: message.requestId, result: { hits: [], vectorRows: 0, unvectored: [], sentAtMs: replyStamp } }), 0);
    if (message.type === "idle-exit" || message.type === "reset-exit") setTimeout(() => this.leaveFinal(), this.exitAfterMs);
    return true;
  });
  /** idle-receipt-design-1123 rule 9 (as idle-relaunch.test.ts leaveFinal): a helper that leaves on the controller's ask leaves as the real
   *  one does, its FINAL receipt first; an exit with no final receipt is no planned end and backs the next start off. */
  leaveFinal() {
    const generation = (Reflect.get(controller, "childIo") as { receipts: { generation: string } } | null)?.receipts.generation;
    this.emit("message", { type: "io", ioProtocol: 1, generation, sequence: 1_000_000, fsWriteBlocks: 0, ioBytes: 0, known: true, final: true });
    this.emit("exit", 0);
  }
  kill = vi.fn(() => { this.emit("exit", 0); return true; });
  disconnect() { this.emit("exit", 0); }
}
let helpers: Helper[];
let replyStamp: number | undefined;
let controller: MemoryWorkerController;
beforeEach(() => {
  closeDatabase(); removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true });
  vi.useFakeTimers(); vi.setSystemTime(new Date("2026-10-17T00:00:00Z"));
  setMemoryMode("capture");
  helpers = [];
  replyStamp = undefined;
  vi.mocked(fork).mockImplementation(() => { const helper = new Helper(); helpers.push(helper); setTimeout(() => helper.emit("message", { type: "ready" }), 0); return helper as unknown as ReturnType<typeof fork>; });
  controller = new MemoryWorkerController();
});
afterEach(async () => { await controller.stop(); closeDatabase(); vi.useRealTimers(); vi.restoreAllMocks(); vi.clearAllMocks(); });

const input = { query: "car fuel", scopeIds: ["s"], policyRevision: 0, deletionEpoch: 0, historical: false, cursor: "", limit: 10, semantic: true } as const;
const search = () => controller.search(input as never, new AbortController().signal);
const settle = (ms = 20) => vi.advanceTimersByTimeAsync(ms);
const enqueue = (id: string) => captureSource(database(), { id, threadId: "thread", kind: "text", speaker: "owner", outcome: "recorded", text: "A notebook remembers the owner's context" });
/** A search starts a fully initialized helper. */
async function running() {
  controller.start();
  const first = search();
  await settle();
  await first;
  return helpers[0];
}
async function leaving() {
  const old = await running();
  old.emit("message", { type: "idle-exit-request" });
  expect(old.sent.some(m => m.type === "idle-exit")).toBe(true);
  return old;
}

it("a search that arrives while the helper is leaving waits for the next helper and succeeds", async () => {
  const old = await leaving();
  const late = search();                                   // the process has not ended yet
  expect(helpers).toHaveLength(1);
  await settle(200);                                       // it ends; the controller starts the next helper, which answers
  expect(helpers).toHaveLength(2);
  await expect(late).resolves.toMatchObject({ vectorRows: 0 });
  expect(old.sent.filter(m => m.type === "query")).toHaveLength(1);   // the first search only
  expect(helpers[1].sent.filter(m => m.type === "query")).toHaveLength(1);
});

it("an answer dated while the request was still queued uses receipt time", async () => {
  await leaving();
  const waiting = search();
  await settle(10);
  const queued = Number(process.hrtime.bigint() / 1000n) / 1000;
  replyStamp = queued;
  await settle(200);
  expect((await waiting).sentAtMs).toBeGreaterThan(queued);
});

it("a record that arrives while the helper is leaving is worked by the next helper, not after the 30 s sweep", async () => {
  const old = await leaving();
  enqueue("late");                                         // wakes the worker; the tick finds no ready helper and does nothing
  await settle(5);
  expect(helpers).toHaveLength(1);
  await settle(300);                                       // far inside the 30 s sweep
  expect(helpers).toHaveLength(2);
  expect(helpers[1].sent.some(m => m.type === "init")).toBe(true);
  expect(helpers[1].sent.some(m => m.type !== "init")).toBe(true);
  expect(database().prepare("SELECT count(*) AS n FROM memory_jobs WHERE status='leased'").get()!.n).toBe(1);
  expect(old.sent.some(m => m.type === "work")).toBe(false);
});

it("leave is refused while a search is owed", async () => {
  controller.start();
  const first = search();
  await settle();
  await first;
  const helper = helpers[0];
  helper.send.mockImplementation((message: Sent) => { helper.sent.push(message); return true; });   // this helper never answers
  const pending = search();
  pending.catch(() => {});
  await settle();
  helper.emit("message", { type: "idle-exit-request" });
  expect(helper.sent.some(m => m.type === "idle-exit")).toBe(false);
});

it("a turn that starts after the helper left warms the next helper at once; a second turn does not start another", async () => {
  const old = await leaving();
  await settle(200);
  expect(helpers).toHaveLength(1);
  expect(old.sent.some(m => m.type === "idle-exit")).toBe(true);
  const release = controller.holdForTurn();
  expect(helpers).toHaveLength(2);                         // started by the turn, before recall asks
  const release2 = controller.holdForTurn();
  expect(helpers).toHaveLength(2);
  await settle(20);
  const answered = search();                                // the helper is already loaded: the query goes out at once, not after a start
  expect(helpers[1].sent.filter(m => m.type === "query")).toHaveLength(1);
  await settle(5);
  await expect(answered).resolves.toMatchObject({ vectorRows: 0 });
  release(); release2();
});

it("a helper that never left (native, or not yet idle) is not started again by a turn", async () => {
  controller.start();
  const first = search();
  await settle();
  await first;
  const release = controller.holdForTurn();
  expect(helpers).toHaveLength(1);
  release();
});

it("a turn that starts after the helper left asks the next helper to load and warm its model, and the controller learns when it is ready", async () => {
  await leaving();
  await settle(200);
  expect(controller.modelWarm).toBe(false);
  const release = controller.holdForTurn();
  await settle(20);
  expect(helpers[1].sent.filter(m => m.type === "warm")).toHaveLength(1);
  expect(controller.modelWarm).toBe(true);
  controller.warmForIntent();                              // already warm: nothing more is sent
  expect(helpers[1].sent.filter(m => m.type === "warm")).toHaveLength(1);
  release();
});

// q1024-memspeed (MAIN-RULING memint-5 H4): a native helper is asked too. It loads its model lazily inside the owner's first query, which then
// missed the 1 s tool cutoff (keyword answer, full answer 5-9 s later on the owner's real store); the second half below used to assert no warm.
it("the owner's first key or window focus warms a live helper whose model is not loaded, WebAssembly or native", async () => {
  controller.start();
  const first = search();
  await settle();
  await first;
  controller.warmForIntent();
  expect(helpers[0].sent.filter(m => m.type === "warm")).toHaveLength(1);
  await settle(5);
  expect(controller.modelWarm).toBe(true);
  await controller.stop();
  helpers = [];
  replyStamp = undefined;
  vi.mocked(fork).mockImplementation(() => { const helper = new Helper(); helper.wasm = false; helpers.push(helper); setTimeout(() => helper.emit("message", { type: "ready" }), 0); return helper as unknown as ReturnType<typeof fork>; });
  controller = new MemoryWorkerController();
  controller.start();
  const second = search();
  await settle();
  await second;
  controller.warmForIntent();
  expect(helpers[0].sent.filter(m => m.type === "warm")).toHaveLength(1);
});

it("a search that arrives before the model is warm is sent at once (the helper answers from words past the cutoff); it does not wait for the warm-up", async () => {
  await leaving();
  await settle(200);
  const release = controller.holdForTurn();
  helpers[1].send.mockImplementation((message: Sent) => { helpers[1].sent.push(message); if (message.type === "init") setTimeout(() => helpers[1].emit("message", { type: "initialised", wasm: true }), 0); if (message.type === "query") setTimeout(() => helpers[1].emit("message", { type: "query-result", requestId: message.requestId, result: { hits: [], vectorRows: 0, unvectored: [] } }), 0); return true; });   // never says model-ready
  await settle(5);
  const early = search();
  await settle(5);
  await expect(early).resolves.toMatchObject({ vectorRows: 0 });
  expect(controller.modelWarm).toBe(false);
  release();
});

it.each(["idle", "reset"])("%s retirement preserves a queued capture's retry allowance", async retirement => {
  const old = await running();
  if (retirement === "reset") (controller as unknown as { plannedResetExit(child: unknown): void }).plannedResetExit(old);
  else old.emit("message", { type: "idle-exit-request" });
  old.emit("message", { type: "ready" }); // a queued readiness frame cannot revive a retiring helper
  expect(old.sent.filter(m => m.type === "init")).toHaveLength(1);
  enqueue("retirement-capture");
  await settle(5);
  expect(old.sent.filter(m => (m as { stage?: string }).stage === "capture")).toHaveLength(0);
  expect(database().prepare("SELECT status,attempts FROM memory_jobs").get()).toMatchObject({ status: "pending", attempts: 0 });
  await settle(300);
  expect(helpers).toHaveLength(2);
  expect(helpers[1].sent.filter(m => (m as { stage?: string }).stage === "capture")).toHaveLength(1);
  expect(database().prepare("SELECT attempts FROM memory_jobs").get()!.attempts).toBe(0);
});
