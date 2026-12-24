import {settleFixtureIndexGrant} from "./testing/helper-permits.ts";
// The real MemoryWorkerController with a stand-in worker. 918340aea0 (q1025-nopace-fable) removed the
// pause a cycle earned (three times the time it held the loop) and the idle consolidation pass's
// charge to that deadline: these rows pin that no pause is earned and a backlog is claimed back to back.
import { mkdirSync } from "node:fs";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DATA_DIR } from "../config.ts";
import { closeDatabase } from "../database.ts";
import { appendMessage } from "../message-db.ts";
import { resetParkSweep } from "./park.ts";
import { setMemoryMode } from "./repository.ts";
import { MemoryWorkerController } from "./worker-controller.ts";
import type { MemoryWork } from "./worker-protocol.ts";
import { stopWithFakeTimers } from "./testing/stop-controller.ts";
import { removeTempDirSync } from "../testing/cleanup.ts";

const state = vi.hoisted(() => ({ claimCost: 0, idleCost: 0, cost: 0, busy: [] as Array<[number, number]> }));
vi.mock("./jobs.ts", async importOriginal => {
  const actual = await importOriginal<typeof import("./jobs.ts")>();
  return { ...actual, claimMemoryJob: (...args: Parameters<typeof actual.claimMemoryJob>) => {
    const work = actual.claimMemoryJob(...args);
    if (work) { const start = performance.now(); state.cost += state.claimCost; state.busy.push([start, start + state.claimCost]); }
    return work;
  } };
});

type Internals = { child: unknown; ready: boolean; bgRetryAt: number; onWorkerMessage(child: unknown, message: unknown): void };
let controller: MemoryWorkerController, internals: Internals, sent: MemoryWork[], warms: unknown[];
const build = (options: ConstructorParameters<typeof MemoryWorkerController>[0] = {}) => {
  controller = new MemoryWorkerController(options);
  internals = controller as unknown as Internals;
  internals.child = { kill() {}, on() {}, send: (message: any) => {
    if (message.type === "index") { settleFixtureIndexGrant(message,event=>internals.onWorkerMessage(internals.child,event)); internals.onWorkerMessage(internals.child, { type: "index-result", requestId: message.requestId, records: message.records, embeddingStatus: "indexed" }); }
    else if (message.type === "checkpoint") internals.onWorkerMessage(internals.child, { type: "checkpoint-result", requestId: message.requestId, ok: true });
    // 27dc86e4d9 (reviewed in a089bd34e2): every helper, not only a WebAssembly one, is asked to warm at boot; a control message, not capture work
    else if (message.type === "warm") warms.push(message);
    else sent.push(message);
  } };
  internals.ready = true;
};
beforeEach(() => {
  closeDatabase(); removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true }); setMemoryMode("capture"); resetParkSweep();
  state.claimCost = 0; state.idleCost = 0; state.cost = 0; state.busy.length = 0; sent = []; warms = [];
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "setImmediate", "clearImmediate", "Date"] });
  vi.setSystemTime(new Date("2026-10-10T00:00:00Z"));
  vi.spyOn(performance, "now").mockImplementation(() => Date.now() + state.cost);
});
afterEach(async () => { await stopWithFakeTimers(controller); vi.restoreAllMocks(); });
const messages = (n: number) => { for (let i = 0; i < n; i++) appendMessage("thread", { id: `m${i}`, ...(i ? { parentId: `m${i - 1}` } : {}), at: i + 1, role: "user", kind: "text", text: `Durable evidence number ${i}` }); };
const finish = (work: MemoryWork) => internals.onWorkerMessage(internals.child, { type: "result", result: { id: work.id, leaseGeneration: work.leaseGeneration, status: "complete", nextCursor: work.totalBytes,
  chunks: [{ text: work.text, startByte: 0, endByte: Buffer.byteLength(work.text) }] } });

it("a capture claim that holds the loop for three seconds earns no pacing pause", async () => {
  messages(2);
  state.claimCost = 3000;
  build();
  controller.start();
  await vi.advanceTimersByTimeAsync(250);
  expect(sent).toHaveLength(1);
  // 918340aea0 (q1025-nopace-fable) removed the tick's pacing: the cycle no longer pushes the deadline (was >= t0 + 9000)
  expect(internals.bgRetryAt).toBe(0); // q1026-batchfix: the pacing deadline is deleted; the background pause is the only one left
});

it("a synchronous idle consolidation pass earns no pacing pause", async () => {
  build({ onIdleConsolidation: async () => { state.cost += 2000; } });
  controller.start();
  // An idle controller runs the idle pass on its 30 s sweep (int3 P5), not on a 250 ms poll.
  await vi.advanceTimersByTimeAsync(30_250);
  expect(state.cost).toBeGreaterThan(0);
  // 918340aea0 removed consolidation's holdTotal: two seconds of idle pass earn no pause (was >= t0 + 30 s + 6 s)
  expect(internals.bgRetryAt).toBe(0); // q1026-batchfix: the pacing deadline is deleted; the background pause is the only one left
});

it("one minute of polls claims all 40 captures without pacing pauses and services checkpoint and warm messages", async () => {
  messages(40);
  state.claimCost = 2000;
  build();
  const start = performance.now();
  controller.start();
  const checkpoint = controller.requestCheckpoint();
  for (let step = 0; step < 240; step++) {
    await vi.advanceTimersByTimeAsync(250);
    expect(sent.every(work => typeof work.text === "string"), "control messages are not capture work").toBe(true);
    while (sent.length) finish(sent.shift()!);
  }
  expect(await checkpoint).toBe(true);
  expect(warms).toEqual([{ type: "warm" }]);
  const end = performance.now();
  const busyTotal = state.busy.reduce((sum, [a, b]) => sum + (b - a), 0);
  expect(state.busy.length).toBeGreaterThan(2);
  // 918340aea0 removed tick pacing: no earned pause between claims, only the poll (was <= 0.27 of the time and <= 4.5 s in any 10 s)
  expect(busyTotal).toBe(40 * 2000);
  expect(end - start).toBe(240 * 250 + 40 * 2000);
  const gaps = state.busy.slice(1).map(([a], i) => a - state.busy[i][1]);
  expect(gaps).toEqual([252, ...Array<number>(38).fill(250)]);
});
