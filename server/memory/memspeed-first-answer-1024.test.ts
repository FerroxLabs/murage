// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// q1024-memspeed (MAIN-RULING memint-5 H4): on the owner's real store the first memory answer after a helper start was keyword-only and the
// full answer came 5-9 s later. Two waits sat inside that first answer, both on the helper's cold start:
// (1) a native helper was never asked to warm its model, so the owner's first query paid the model's verification and load and missed the
//     1 s tool cutoff (words only); now a turn's start (or the owner's intent) warms whichever helper runs;
// (2) the helper's init waited for this process to hash the bundled model first (1.3-2 s on the first start after a launch), although the
//     helper verifies every file itself before it loads it and falls back to the downloaded copy; now init goes out with "ready".
// The controller is driven through its own entry points (start, holdForTurn, warmForIntent, search); only the helper process is stood in.
import { EventEmitter } from "node:events";
import { fork } from "node:child_process";
import { mkdirSync, truncateSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DATA_DIR } from "../config.ts";
import { closeDatabase } from "../database.ts";
import { setMemoryMode } from "./repository.ts";
import { resetBundledModelVerdicts } from "./model-location.ts";
import { MemoryWorkerController } from "./worker-controller.ts";
import { removeTempDirSync } from "../testing/cleanup.ts";

vi.mock("node:child_process", async importOriginal => ({ ...await importOriginal<typeof import("node:child_process")>(), fork: vi.fn() }));
type Sent = { type?: string; requestId?: string; modelDirectory?: string; fallbackModelDirectory?: string; strictModelRoot?: boolean };
/** A native helper (the shipped backend on every desktop): it never idle-exits and says wasm:false when it initialises. */
class NativeHelper extends EventEmitter {
  sent: Sent[] = [];
  send = vi.fn((message: Sent) => {
    this.sent.push(message);
    if (message.type === "init") setTimeout(() => this.emit("message", { type: "initialised", wasm: false }), 0);
    if (message.type === "warm") setTimeout(() => this.emit("message", { type: "model-ready" }), 0);
    if (message.type === "query") setTimeout(() => this.emit("message", { type: "query-result", requestId: message.requestId, result: { hits: [], vectorRows: 0, unvectored: [] } }), 0);
    return true;
  });
  kill = vi.fn(() => { this.emit("exit", 0); return true; });
  disconnect() { this.emit("exit", 0); }
}
let helpers: NativeHelper[];
let controller: MemoryWorkerController;
const BUNDLED = join(DATA_DIR, "memspeed-bundled-model");
beforeEach(() => {
  closeDatabase(); removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true });
  vi.useFakeTimers(); vi.setSystemTime(new Date("2026-11-28T00:00:00Z"));
  setMemoryMode("active");
  helpers = [];
  vi.mocked(fork).mockImplementation(() => { const helper = new NativeHelper(); helpers.push(helper); setTimeout(() => helper.emit("message", { type: "ready" }), 0); return helper as unknown as ReturnType<typeof fork>; });
});
afterEach(async () => { await controller?.stop(); closeDatabase(); delete process.env.MURAGE_MEMORY_MODEL_DIR; resetBundledModelVerdicts(); vi.useRealTimers(); vi.restoreAllMocks(); vi.clearAllMocks(); });

const input = { query: "car fuel", scopeIds: ["s"], policyRevision: 0, deletionEpoch: 0, historical: false, cursor: "", limit: 10, semantic: true } as const;
const search = () => controller.search(input as never, new AbortController().signal);
const settle = (ms = 20) => vi.advanceTimersByTimeAsync(ms);
const warms = (helper: NativeHelper) => helper.sent.filter(m => m.type === "warm").length;

it("W1 a turn that starts the native helper has its model warmed as soon as it initialises, before recall asks", async () => {
  controller = new MemoryWorkerController();
  controller.start();
  const release = controller.holdForTurn();                 // the owner's turn forks the helper (cold start)
  expect(helpers).toHaveLength(1);
  await settle(20);                                         // ready -> init -> initialised
  expect(warms(helpers[0])).toBe(1);
  expect(controller.modelWarm).toBe(true);
  release();
});

it("W2 a turn that begins while a native helper is still starting (forked by other work) has its model warmed when it initialises", async () => {
  controller = new MemoryWorkerController();
  controller.start();
  const first = search();                                    // a search forks the helper; it has not said ready yet
  expect(helpers).toHaveLength(1);
  const release = controller.holdForTurn();                 // the owner's turn starts during that start
  await settle(20);
  await first;
  expect(warms(helpers[0])).toBe(1);
  release();
});

it("W3 the owner's intent warms a live native helper whose model is not loaded, once", async () => {
  controller = new MemoryWorkerController();
  controller.start();
  const first = search();
  await settle();
  await first;
  expect(warms(helpers[0])).toBe(0);                         // background work alone never loads the model
  controller.warmForIntent();
  await settle(5);
  expect(warms(helpers[0])).toBe(1);
  controller.warmForIntent();                                // already warm: nothing more is sent
  expect(warms(helpers[0])).toBe(1);
});

it("W4 init goes out with ready: it never waits for this process to hash the bundled model; the helper is told to verify it strictly and fall back", async () => {
  // a bundled copy whose one file is large enough that hashing it takes real time (sparse: no disk), and whose digest is wrong
  mkdirSync(BUNDLED, { recursive: true });
  writeFileSync(join(BUNDLED, "model.bin"), ""); truncateSync(join(BUNDLED, "model.bin"), 512 * 1024 * 1024);
  process.env.MURAGE_MEMORY_MODEL_DIR = BUNDLED;
  const manifest = { model: "memspeed/test", revision: "r1", files: [{ path: "model.bin", bytes: 512 * 1024 * 1024, sha256: "0".repeat(64) }] };
  controller = new MemoryWorkerController({ manifest } as never);
  controller.start();
  const first = search();
  await settle(5);                                           // ready arrived; the 512 MiB hash cannot have finished in this time
  const init = helpers[0].sent.find(m => m.type === "init");
  expect(init).toBeDefined();
  expect(init).toMatchObject({ modelDirectory: BUNDLED, fallbackModelDirectory: join(DATA_DIR, "memory-model"), strictModelRoot: true });
  await settle(5);
  await first;
});
