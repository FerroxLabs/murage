import {settleFixtureIndexGrant} from "./testing/helper-permits.ts";
// R3: the pacing deadline and the wake-up delay are measured on the monotonic
// clock (performance.now), so setting the wall clock back cannot hold work off
// beyond the pause a cycle earned (1 s at most). Persisted lease timestamps keep
// wall-clock time and are not touched by this.
import { mkdirSync } from "node:fs";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DATA_DIR } from "../config.ts";
import { closeDatabase, database } from "../database.ts";
import { appendMessage } from "../message-db.ts";
import { parkMaintenancePending, parkMaintenanceStep, resetParkReconcile, resetParkSweep } from "./park.ts";
import { setMemoryMode } from "./repository.ts";
import { MemoryWorkerController } from "./worker-controller.ts";
import type { MemoryWork } from "./worker-protocol.ts";
import { stopWithFakeTimers } from "./testing/stop-controller.ts";
import { removeTempDirSync } from "../testing/cleanup.ts";

const state = vi.hoisted(() => ({ claimCost: 0, cost: 0, mono: 0, claims: 0, crossRetryAt: null as number | null, probes: 0 }));
vi.mock("./jobs.ts", async importOriginal => {
  const actual = await importOriginal<typeof import("./jobs.ts")>();
  return {
    ...actual,
    claimMemoryJob: (...args: Parameters<typeof actual.claimMemoryJob>) => {
      const work = actual.claimMemoryJob(...args);
      if (work) { state.claims++; state.cost += state.claimCost; }
      return work;
    },
    hasClaimableMemoryJob: (...args: Parameters<typeof actual.hasClaimableMemoryJob>) => { state.probes++; return actual.hasClaimableMemoryJob(...args); },
    nextMemoryJobDelay: (...args: Parameters<typeof actual.nextMemoryJobDelay>) => {
      if (state.crossRetryAt !== null) {
        // H296: the wall clock reaches the retry after this site's claim probe and before its delay query (monotonic time stays continuous).
        expect(state.probes).toBeGreaterThan(0);
        state.mono -= state.crossRetryAt - Date.now();
        vi.setSystemTime(state.crossRetryAt);
        state.crossRetryAt = null;
      }
      return actual.nextMemoryJobDelay(...args);
    },
  };
});

type Internals = { child: unknown; ready: boolean; indexing: boolean; indexDeadline: number; onWorkerMessage(child: unknown, message: unknown): void };
let controller: MemoryWorkerController, internals: Internals, sent: MemoryWork[];

beforeEach(() => {
  closeDatabase(); removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true }); setMemoryMode("capture"); resetParkSweep(); resetParkReconcile();
  state.claimCost = 0; state.cost = 0; state.mono = 0; state.claims = 0; state.crossRetryAt = null; state.probes = 0; sent = [];
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "setImmediate", "clearImmediate", "Date"] });
  vi.setSystemTime(new Date("2026-10-10T00:00:00Z"));
  // Monotonic time: follows the fake wall clock while it advances, and is kept continuous when the wall clock is set back.
  vi.spyOn(performance, "now").mockImplementation(() => Date.now() + state.cost + state.mono);
  controller = new MemoryWorkerController();
  internals = controller as unknown as Internals;
  internals.child = { kill() {}, on() {}, send: (message: any) => {
    if (message.type === "index") { settleFixtureIndexGrant(message,event=>internals.onWorkerMessage(internals.child,event)); internals.onWorkerMessage(internals.child, { type: "index-result", requestId: message.requestId, records: message.records, embeddingStatus: "indexed" }); }
    else sent.push(message);
  } };
  internals.ready = true;
});
afterEach(async () => { await stopWithFakeTimers(controller); vi.restoreAllMocks(); });

const finish = (work: MemoryWork) => internals.onWorkerMessage(internals.child, { type: "result", result: { id: work.id, leaseGeneration: work.leaseGeneration, status: "complete", nextCursor: work.totalBytes,
  chunks: [{ text: work.text, startByte: 0, endByte: Buffer.byteLength(work.text) }] } });
const setWallClockBack = (ms: number) => { vi.setSystemTime(Date.now() - ms); state.mono += ms; };

it("a wall clock set back one hour does not delay work beyond the 1 s pacing cap", async () => {
  for (let i = 0; i < 2; i++) appendMessage("thread", { id: `m${i}`, ...(i ? { parentId: `m${i - 1}` } : {}), at: i + 1, role: "user", kind: "text", text: `Durable evidence number ${i}` });
  state.claimCost = 100;  // a 100 ms cycle earns a 300 ms pause
  controller.start();
  await vi.advanceTimersByTimeAsync(250);
  expect(state.claims).toBe(1);
  setWallClockBack(3_600_000);
  finish(sent[0]);  // the result arrives inside the pause; the next cycle waits for the deadline
  await vi.advanceTimersByTimeAsync(1_000);
  expect(state.claims).toBe(2);
});

// H296 (one clock per tick): every site that probes for a claimable job and then asks for the next retry reads the clock once, so a
// deferred retry that falls due between the two calls is either claimed or gets its timer, never left for the idle sweep.
it.each(["start", "tick", "capture beside an index batch"])("retries a deferred job when the wall clock crosses its deadline during %s", async phase => {
  const db = database();
  // Finish unrelated maintenance so its continuation cannot wake the retry.
  for (let step = 0; step < 3; step++) parkMaintenanceStep(db);
  expect(parkMaintenancePending()).toBe(false);
  if (phase !== "start") { controller.start(); await vi.advanceTimersByTimeAsync(0); }
  appendMessage("thread", { id: "retry", at: 1, role: "user", kind: "text", text: "A deferred capture retains its context" });
  const retryAt = Date.now() + 100;
  db.prepare("UPDATE memory_jobs SET status='deferred', attempts=1, retry_at=?").run(retryAt);
  const job = db.prepare("SELECT status, attempts FROM memory_jobs");
  expect(job.get()).toMatchObject({ status: "deferred", attempts: 1 });
  if (phase === "capture beside an index batch") { internals.indexing = true; internals.indexDeadline = 0; }
  state.probes = 0; state.crossRetryAt = retryAt;
  if (phase === "start") controller.start();
  else controller.wake();
  await vi.advanceTimersByTimeAsync(1_000);
  expect(job.get()).toMatchObject({ status: "leased", attempts: 1 });
  expect(sent).toHaveLength(1);
  // (the clock did cross between this site's probe and its delay query)
  expect(state.crossRetryAt).toBeNull();
  internals.indexing = false;
  finish(sent[0]);
  await vi.advanceTimersByTimeAsync(1);
  expect(job.get()).toMatchObject({ status: "complete", attempts: 1 });
});
