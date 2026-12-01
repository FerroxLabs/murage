// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// Witness owner: q1024-memspeed. Controller and real helper owner: q1024-memspeed (worker-controller.ts requestWarm/warm, worker.ts "warm");
// ruling owner: MAIN (MAIN-RULING memint-5 H4).
//
// W5, with the REAL helper process: nothing is scripted or mocked. The controller's own start() forks the product's helper
// (SPAWNED_PROXIES.memoryWorker); a turn's hold (holdForTurn, the call every owner turn makes) must have that NATIVE helper load its model
// before recall asks. The fixture mounts no model, so the helper's load fails and it says so on stderr ("model warm-up failed"): that line is
// the helper acting on "warm" (with a mounted model it answers "model-ready" instead). Before q1024-memspeed a native helper ignored "warm"
// (worker.ts: wasm only) and was never asked (worker-controller.ts: wasm only): neither answer came, and its first query paid for the load.
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from "vitest";
import { DATA_DIR } from "../config.ts";
import { closeDatabase } from "../database.ts";
import { forgetExclusionAddon } from "../engine-exclusion.ts";
import { resetIoMeterForTest } from "../io-meter.ts";
import { stopSearchIndex } from "../message-search-index.ts";
import { stopWalMaintenance } from "../wal-maintenance.ts";
import { removeTempDirSync } from "../testing/cleanup.ts";
import { setMemoryMode } from "./repository.ts";
import { MemoryWorkerController } from "./worker-controller.ts";

const root = mkdtempSync(join(tmpdir(), "memspeed-real-"));
const prior = process.env.MURAGE_ENGINE_EXCLUSION_PATH, priorModel = process.env.MURAGE_MEMORY_MODEL_DIR, priorBackend = process.env.MURAGE_MEMORY_BACKEND;
const controllers: MemoryWorkerController[] = [];
beforeAll(() => {
  const binary = join(root, "meter.node");
  execFileSync("cc", ["-std=c11", "-D_GNU_SOURCE", "-O2", "-Wall", "-Werror", "-fPIC", "-shared", "-DNAPI_VERSION=9", "-I", resolve(dirname(process.execPath), "../include/node"), "native/engine-exclusion/exclusion.c", "native/engine-exclusion/meter.c", "-o", binary], { stdio: "pipe" });
  process.env.MURAGE_ENGINE_EXCLUSION_PATH = binary; forgetExclusionAddon(); resetIoMeterForTest();
  // the native path: no forced WebAssembly, no bundled model (the helper loads the user's downloaded copy path, absent here)
  delete process.env.MURAGE_MEMORY_BACKEND; delete process.env.MURAGE_MEMORY_MODEL_DIR;
});
beforeEach(async () => { closeDatabase(); removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true }); setMemoryMode("active"); await stopWalMaintenance(); await stopSearchIndex(); });
afterEach(async () => { for (const c of controllers.splice(0)) await c.stop(); closeDatabase(); });
afterAll(() => {
  for (const [name, value] of [["MURAGE_ENGINE_EXCLUSION_PATH", prior], ["MURAGE_MEMORY_MODEL_DIR", priorModel], ["MURAGE_MEMORY_BACKEND", priorBackend]] as const) { if (value === undefined) delete process.env[name]; else process.env[name] = value; }
  forgetExclusionAddon(); resetIoMeterForTest(); rmSync(root, { recursive: true, force: true });
});

type Seen = { wasm: boolean | null; warmAnswer: "model-ready" | "warm-up-failed" | null };
/** What the real helper said on its own channel and its stderr (read off the child the controller forked). */
function watch(controller: MemoryWorkerController, seen: Seen) {
  const watched = new WeakSet<object>();
  const timer = setInterval(() => {
    const child = Reflect.get(controller, "child") as import("node:child_process").ChildProcess | null;
    if (!child || watched.has(child)) return; watched.add(child);
    child.on("message", (m: { type?: string; wasm?: unknown }) => {
      if (m?.type === "initialised") seen.wasm = m.wasm === true;
      if (m?.type === "model-ready") seen.warmAnswer ??= "model-ready";
    });
    child.stderr?.on("data", chunk => { if (/model warm-up failed/.test(String(chunk))) seen.warmAnswer ??= "warm-up-failed"; });
  }, 2);
  return () => clearInterval(timer);
}

it("W5 a turn's hold has the real NATIVE helper load its model: the helper answers the warm (model-ready, or its load failure) with no search sent", async () => {
  const controller = new MemoryWorkerController({ startHoldMs: 0 }); controllers.push(controller);
  const seen: Seen = { wasm: null, warmAnswer: null };
  controller.start(); const stop = watch(controller, seen);
  try {
    const release = controller.holdForTurn();
    // setup (true on every sha): the turn's hold forks the real helper and it initialises on the native backend
    await expect.poll(() => seen.wasm, { timeout: 30_000, interval: 50, message: "setup: the real helper initialised" }).not.toBeNull();
    expect(seen.wasm, "setup: the helper runs the native backend").toBe(false);
    // behaviour: with no search sent, the helper acts on the warm the turn owes
    // no model is mounted: the only true answer is the load's failure (a "model-ready" here would be a warm that never loaded)
    await expect.poll(() => seen.warmAnswer, { timeout: 30_000, interval: 50, message: "the native helper tried to load its model for the turn's warm" }).toBe("warm-up-failed");
    release();
  } finally { stop(); }
}, 90_000);
