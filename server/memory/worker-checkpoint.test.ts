// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Msearch review round 8: the helper that owns the index writer answers a "checkpoint" message by truncating the log and
// acknowledging, and acknowledges `ok: false` when the checkpoint was blocked.
import { expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ checkpoints: 0, result: true, throwDeferred: false, throwFailure: false, gate: null as null | Promise<void>, stopped: false }));
vi.mock("./embeddings.ts", () => ({ MemoryEmbeddings: class { identity = "fixture"; embed(texts: string[]) { return Promise.resolve(texts.map(() => [1])); } } }));
vi.mock("./index.ts", () => ({ MemoryIndex: class {
  static async create() { return new this(); }
  resetDone() { return null; }
  stopInfo() { return null; }
  opened() { return !state.stopped; }
  rebuilt = false;
  prepareModel() {}
  async sealAndTruncate() { state.checkpoints++; if (state.gate) await state.gate; if (state.throwDeferred) throw new (await import("../bg-admission.ts")).BgDeferred(); if (state.throwFailure) throw new Error("disk gone"); return { truncated: state.result }; }
  purgeRolledCheckpoints() { return { removed: 0, examined: 0, merged: false, done: true }; }
  maintenanceOwed() { return false; }
} }));
vi.mock("./eligibility.ts", () => ({ MemoryEligibility: class { pipRecordIds() { return []; } warm() {} close() {} } }));

async function withWorker(run: (ctx: { emit: (m: unknown) => void; sent: Array<{ type: string; requestId?: string; ok?: boolean }> }) => Promise<void>) {
  vi.resetModules(); state.checkpoints = 0; state.result = true; state.throwDeferred = false; state.throwFailure = false; state.gate = null; state.stopped = false;
  const realProcess = process, listeners = new Map<string, (message: unknown) => void>(), sent: Array<{ type: string; requestId?: string; ok?: boolean }> = [];
  const workerProcess = Object.create(realProcess) as NodeJS.Process;
  Object.defineProperties(workerProcess, {
    on: { value: (event: string, listener: (message: unknown) => void) => { if (event === "message" || event === "disconnect") { listeners.set(event, listener); return workerProcess; } return workerProcess; } },
    send: { value: (message: { type: string; requestId?: string; ok?: boolean }, cb?: (e: Error | null) => void) => { if (typeof cb === "function") cb(null); sent.push(message); return true; } },
    resourceUsage: { value: () => realProcess.resourceUsage() },
  });
  vi.stubGlobal("process", workerProcess);
  try {
    await import("./worker.ts");
    const emit = listeners.get("message")!;
    await emit({ type: "init", indexPath: "/unused/index", authorityPath: "/unused/authority", modelDirectory: "/unused/model", manifest: { model: "fixture", revision: "1", dimensions: 1, files: [] } });
    await run({ emit, sent });
  } finally { vi.unstubAllGlobals(); vi.resetModules(); }
}

it("a checkpoint message truncates through the index writer and is acknowledged", async () => {
  await withWorker(async ({ emit, sent }) => {
    await emit({ type: "checkpoint", requestId: "c1" });
    expect(state.checkpoints).toBe(1);
    expect(sent.find(message => message.type === "checkpoint-result")).toEqual({ type: "checkpoint-result", requestId: "c1", ok: true });
  });
});

it("a blocked checkpoint is acknowledged as not done", async () => {
  await withWorker(async ({ emit, sent }) => {
    state.result = false;
    await emit({ type: "checkpoint", requestId: "c2" });
    expect(sent.find(message => message.type === "checkpoint-result")).toEqual({ type: "checkpoint-result", requestId: "c2", ok: false });
  });
});

// q1024-ckptquiet (field: "[memory-worker] stderr checkpoint failed: Error: BG_DEFERRED" every ~10 s, 10,370 lines).
const ticket = () => ({ id: "t1", bytes: 64 * 1024 * 1024, expiresAt: Date.now() + 60_000 });

it("no checkpoint is tried while background writes are deferred: idle 10 min = 0 attempts, 0 log lines, then it runs when the budget opens", async () => {
  vi.useFakeTimers();
  const logged = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    await withWorker(async ({ emit, sent }) => {
      await emit({ type: "bg-grant", ticket: null, retryInMs: 601_000 });
      // the reader's ask every CHECKPOINT_RETRY_MS (10 s) for 10 minutes
      for (let at = 0; at < 60; at++) { await emit({ type: "checkpoint", requestId: `d${at}` }); await vi.advanceTimersByTimeAsync(10_000); }
      expect(state.checkpoints).toBe(0);
      expect(logged).not.toHaveBeenCalled();
      expect(sent.filter(message => message.type === "checkpoint-result").every(message => message.ok === false)).toBe(true);
      // the budget opens: a grant arrives and the owed checkpoint runs once
      await emit({ type: "bg-grant", ticket: ticket(), retryInMs: 0 });
      await vi.advanceTimersByTimeAsync(0);
      expect(state.checkpoints).toBe(1);
      expect(logged).not.toHaveBeenCalled();
    });
  } finally { logged.mockRestore(); vi.useRealTimers(); }
});

it("a BG_DEFERRED thrown by the seal is a quiet not-now, never logged as an error, and the checkpoint stays owed", async () => {
  const logged = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    await withWorker(async ({ emit, sent }) => {
      state.throwDeferred = true;
      await emit({ type: "checkpoint", requestId: "q1" });
      expect(logged).not.toHaveBeenCalled();
      expect(sent.find(message => message.type === "checkpoint-result")).toMatchObject({ requestId: "q1", ok: false });
      state.throwDeferred = false;
      await emit({ type: "bg-grant", ticket: ticket(), retryInMs: 0 });
      expect(state.checkpoints).toBe(2);
    });
  } finally { logged.mockRestore(); }
});

it("a real failure of the checkpoint is still logged", async () => {
  const logged = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    await withWorker(async ({ emit }) => {
      state.throwFailure = true;
      await emit({ type: "checkpoint", requestId: "f1" });
      expect(logged).toHaveBeenCalledWith(expect.stringContaining("checkpoint failed: Error: disk gone"));
    });
  } finally { logged.mockRestore(); }
});

// The helper asks for no grant (MAIN-RULING 2026-12-09, pacing deleted: "no grant/ack handshake - it runs"; e5cca00840d removed the ask): the one
// wake at the refusal's end runs the owed checkpoint itself.
it("an idle worker with an owed checkpoint runs it when the refusal expires (one wake, no attempt before, no ask, no poll)", async () => {
  vi.useFakeTimers();
  const logged = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    await withWorker(async ({ emit, sent }) => {
      const asks = () => sent.filter(message => message.type === "bg-grant-request").length;
      await emit({ type: "bg-grant", ticket: null, retryInMs: 60_000 });
      await emit({ type: "checkpoint", requestId: "w1" });
      await vi.advanceTimersByTimeAsync(59_000);
      expect(state.checkpoints).toBe(0);
      await vi.advanceTimersByTimeAsync(2_000);
      expect(state.checkpoints).toBe(1);
      // done: nothing is owed any more, so nothing wakes again
      await vi.advanceTimersByTimeAsync(600_000);
      expect(state.checkpoints).toBe(1);
      expect(asks()).toBe(0);
      expect(logged).not.toHaveBeenCalled();
    });
  } finally { logged.mockRestore(); vi.useRealTimers(); }
});

it("a grant that finds the worker busy with another checkpoint asks again shortly: the owed checkpoint is not dropped", async () => {
  vi.useFakeTimers();
  try {
    await withWorker(async ({ emit }) => {
      await emit({ type: "bg-grant", ticket: null, retryInMs: 60_000 });
      await emit({ type: "checkpoint", requestId: "b1" });
      let release!: () => void;
      state.gate = new Promise<void>(resolve => { release = resolve; });
      state.result = false;
      await emit({ type: "bg-grant", ticket: ticket(), retryInMs: 0 });
      await vi.advanceTimersByTimeAsync(0);
      expect(state.checkpoints).toBe(1);
      await emit({ type: "bg-grant", ticket: ticket(), retryInMs: 0 });
      state.gate = null; release();
      await vi.advanceTimersByTimeAsync(1_500);
      expect(state.checkpoints).toBe(2);
    });
  } finally { vi.useRealTimers(); }
});

it("a checkpoint that ran but could not truncate stays owed and is tried again later, quietly", async () => {
  vi.useFakeTimers();
  const logged = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    await withWorker(async ({ emit, sent }) => {
      await emit({ type: "bg-grant", ticket: null, retryInMs: 60_000 });
      await emit({ type: "checkpoint", requestId: "n1" });
      state.result = false;
      await emit({ type: "bg-grant", ticket: ticket(), retryInMs: 0 });
      await vi.advanceTimersByTimeAsync(0);
      expect(state.checkpoints).toBe(1);
      await vi.advanceTimersByTimeAsync(59_000);
      expect(state.checkpoints).toBe(1);
      await vi.advanceTimersByTimeAsync(2_000);
      expect(state.checkpoints).toBe(2);
      expect(sent.filter(message => message.type === "bg-grant-request").length).toBe(0);
      expect(logged).not.toHaveBeenCalled();
    });
  } finally { logged.mockRestore(); vi.useRealTimers(); }
});

it("a stopped writer's checkpoint that cannot truncate is not owed: no wake, no further attempt", async () => {
  vi.useFakeTimers();
  try {
    await withWorker(async ({ emit, sent }) => {
      await emit({ type: "bg-grant", ticket: null, retryInMs: 60_000 });
      await emit({ type: "checkpoint", requestId: "s1" });
      state.result = false; state.stopped = true;
      await emit({ type: "bg-grant", ticket: ticket(), retryInMs: 0 });
      await vi.advanceTimersByTimeAsync(0);
      expect(state.checkpoints).toBe(1);
      await vi.advanceTimersByTimeAsync(600_000);
      expect(sent.filter(message => message.type === "bg-grant-request").length).toBe(0);
      expect(state.checkpoints).toBe(1);
    });
  } finally { vi.useRealTimers(); }
});

it("a writer that stops while its checkpoint is owed and the parent keeps refusing grants never re-arms the wake", async () => {
  vi.useFakeTimers();
  try {
    await withWorker(async ({ emit, sent }) => {
      const asks = () => sent.filter(message => message.type === "bg-grant-request").length;
      await emit({ type: "bg-grant", ticket: null, retryInMs: 60_000 });
      await emit({ type: "checkpoint", requestId: "r1" });
      state.result = false;
      await vi.advanceTimersByTimeAsync(61_000);
      expect(state.checkpoints).toBe(1); // the wake ran it; it could not truncate, so it is still owed
      state.stopped = true;
      await emit({ type: "bg-grant", ticket: null, retryInMs: 60_000 });
      await vi.advanceTimersByTimeAsync(600_000);
      expect(state.checkpoints).toBe(1);
      expect(asks()).toBe(0);
    });
  } finally { vi.useRealTimers(); }
});

it("a grant that arrives while the helper is stopping starts no checkpoint", async () => {
  vi.useFakeTimers();
  try {
    await withWorker(async ({ emit }) => {
      await emit({ type: "bg-grant", ticket: null, retryInMs: 60_000 });
      await emit({ type: "checkpoint", requestId: "s1" });
      void emit({ type: "io-stop" });
      await vi.advanceTimersByTimeAsync(0);
      await emit({ type: "bg-grant", ticket: ticket(), retryInMs: 0 });
      await vi.advanceTimersByTimeAsync(61_000);
      expect(state.checkpoints).toBe(0);
    });
  } finally { vi.useRealTimers(); }
});
