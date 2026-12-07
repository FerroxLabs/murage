// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Owners: lane q1025-warmkeep (ported from MurageCloud warmkeep1/warmkeep2 a908cfabb9) owns this witness and the rule it pins (a capture's publication is the capture family whatever lane its
// helper's answer arrived in); io-budget.ts owns the lanes and the idle gate (bgLane, captureForeground, beforeWrite); worker-controller.ts
// owns the helper's message handler and the deferred publication (deliver, later).
//
// warm-keep stall (billingv5o trace, 2 stalls in 22 natural rows): the owner line's capture publication (jobs.ts publishMemoryWork) was
// refused by the native grant on a nearly spent minute (io-budget.ts finishGrant). deliver re-armed itself for the next roll. Every retry
// then met the idle gate (io-budget.ts beforeWrite: !captureForeground() && idleQuiet() && no relief grant) and was refused, because the
// answer had arrived in a background family's lane (a helper forked inside a lane keeps it for its life: W-LANE-CHILD), so
// captureForeground() was false. The lease never ended (this.work stayed set), and the reply's capture was never claimed.
//
// W-CAPROLL-CKPT and W-CAPROLL-BEAT (q1025-warmkeep class sweep): the delivered capture's checkpoint refresh and the held lease's beats are
// the capture family too; in the answer's lane they met the same idle gate. Each is recorded through the real gate and asserted below.
//
// W-CAPROLL (forced, no timing loop): the clock is vitest's; its timers run their callback in the context that armed them, as Node's do.
// The stand-in helper answers inside lane "learning". The owner capture's first publication is refused the way finishGrant refuses it
// (noteBgRefusal, then BgDeferred naming the next admission), every later one goes to the real publication through the real gate. The
// owner is idle from then on. Base: the owner capture stays leased through every later roll and the reply is never claimed (RED).
import { AsyncResource } from "node:async_hooks";
import { mkdirSync } from "node:fs";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { BgDeferred } from "../bg-admission.ts";
import { DATA_DIR } from "../config.ts";
import { closeDatabase, database } from "../database.ts";
import { ioBudget } from "../io-budget.ts";
import { appendMessage } from "../message-db.ts";
import { removeTempDirSync } from "../testing/cleanup.ts";
import { resetMemoryClaimCursor } from "./jobs.ts";
import { resetParkSweep } from "./park.ts";
import { setMemoryMode } from "./repository.ts";
import { settleFixtureIndexGrant } from "./testing/helper-permits.ts";
import { MemoryWorkerController } from "./worker-controller.ts";
import { resetWorkerLog } from "./worker-log.ts";
import { stopWalMaintenance } from "../wal-maintenance.ts";
import type { MemoryWork } from "./worker-protocol.ts";

// the grant control: the next publication of the named job is refused as the native grant refuses it; the rest are real
const grant = vi.hoisted(() => ({ refuse: "", refused: 0, lanes: [] as Array<string | undefined>, beats: [] as string[] }));
vi.mock("./jobs.ts", async importOriginal => {
  const real = await importOriginal<typeof import("./jobs.ts")>();
  return { ...real, publishMemoryWork: (...args: Parameters<typeof real.publishMemoryWork>) => {
    const lane = (ioBudget as unknown as { bgLane: { getStore(): string | undefined } }).bgLane.getStore();
    grant.lanes.push(lane);
    if (grant.refuse && args[0].id === grant.refuse) { grant.refuse = ""; grant.refused++; ioBudget.noteBgRefusal(); throw new BgDeferred(ioBudget.nextAdmissionMs()); }
    return real.publishMemoryWork(...args);
  }, heartbeatMemoryJob: (...args: Parameters<typeof real.heartbeatMemoryJob>) => {
    // W-CAPROLL-BEAT: every lease beat through the real gate, recorded as written or as the error that refused it
    try { const alive = real.heartbeatMemoryJob(...args); grant.beats.push("written"); return alive; } catch (error) { grant.beats.push(error instanceof BgDeferred ? "refused" : "error"); throw error; }
  } };
});

type Internals = { child: unknown; ready: boolean; work: MemoryWork | null; onWorkerMessage(child: unknown, message: unknown): void };
let controller: MemoryWorkerController, internals: Internals;
const resultFor = (work: MemoryWork) => ({ type: "result", result: { id: work.id, leaseGeneration: work.leaseGeneration, status: "complete", nextCursor: work.totalBytes, chunks: [{ text: work.text, startByte: 0, endByte: Buffer.byteLength(work.text) }] } });

beforeEach(() => {
  closeDatabase(); removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true }); setMemoryMode("capture"); resetParkSweep(); resetMemoryClaimCursor();
  resetWorkerLog(); grant.refuse = ""; grant.refused = 0; grant.lanes = []; grant.beats = [];
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "setImmediate", "clearImmediate", "Date"] });
  // Node's timers run their callback in the async context that armed them; vitest's run it in the advancer's. Bind at arming time.
  for (const name of ["setTimeout", "setInterval", "setImmediate"] as const) {
    const fake = globalThis[name] as (run: (...args: unknown[]) => void, ...rest: unknown[]) => unknown;
    vi.spyOn(globalThis, name).mockImplementation(((run: (...args: unknown[]) => void, ...rest: unknown[]) => fake(AsyncResource.bind(run), ...rest)) as never);
  }
  // one second into a fresh minute (a different hour for every test: the ledger's minute never repeats)
  vi.setSystemTime(Math.ceil((Date.now() + 3_600_000) / 3_600_000) * 3_600_000 + 1_000);
  vi.spyOn(performance, "now").mockImplementation(() => Date.now());
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "log").mockImplementation(() => {});
  (ioBudget as unknown as { resetBgRelief?: () => void }).resetBgRelief?.();
  controller = new MemoryWorkerController();
  internals = controller as unknown as Internals;
  internals.child = { kill() {}, on() {}, send: (message: any) => {
    settleFixtureIndexGrant(message, event => internals.onWorkerMessage(internals.child, event));
    if (message.type === "index") setTimeout(() => internals.onWorkerMessage(internals.child, { type: "index-result", requestId: message.requestId, records: message.records.map((record: any) => ({ id: record.id, version: record.version, deleted: record.deleted })), embeddingStatus: "indexed" }), 10);
    // the helper's answer to a capture, a moment later, in the lane the helper was forked in (a learning pass's)
    if (message.stage === "capture") ioBudget.withBgReliefLane("learning", () => setTimeout(() => internals.onWorkerMessage(internals.child, resultFor(message as MemoryWork)), 10));
  } };
  internals.ready = true;
});
afterEach(async () => {
  ioBudget.setIsIdle(() => false);
  vi.restoreAllMocks(); vi.useRealTimers(); internals.child = null; internals.work = null;
  await controller.stop().catch(() => {});
  closeDatabase();
});

const jobs = () => database().prepare("SELECT s.speaker AS speaker,j.status AS status FROM memory_jobs j JOIN memory_sources s ON s.id=j.source_id ORDER BY j.rowid").all().map(row => `${String(row.speaker)}:${String(row.status)}`);

it("W-CAPROLL an owner capture whose publication the native grant refused publishes at the next roll of an idle minute, and the reply's capture is claimed in that minute (base: the owner capture stays leased, the reply is never claimed)", async () => {
  const stopped = stopWalMaintenance(); await vi.advanceTimersByTimeAsync(2_000); await stopped;
  appendMessage("thread", { id: "m0", at: 1, role: "user", kind: "text", text: "Durable evidence: the fixture shed is blue." });
  const owner = String(database().prepare("SELECT id FROM memory_jobs ORDER BY rowid LIMIT 1").get()!.id);
  grant.refuse = owner;
  // W-CAPROLL-CKPT: every checkpoint refresh a delivered capture runs (deliver's refresh and its later() retries), through the real gate
  const refreshes: string[] = [];
  const refreshCheckpoint = (internals as any).refreshCheckpoint.bind(controller);
  vi.spyOn(internals as any, "refreshCheckpoint").mockImplementation((...args: unknown[]) => {
    try { const out = refreshCheckpoint(...args); refreshes.push(String(out?.status ?? out?.reason ?? "none")); return out; } catch (error) { refreshes.push(error instanceof BgDeferred ? "refused" : "error"); throw error; }
  });
  controller.start();
  await vi.advanceTimersByTimeAsync(2_000);
  expect({ refused: grant.refused, jobs: jobs() }, "the owner capture's first publication was refused by the grant; its lease is held").toEqual({ refused: 1, jobs: ["owner:leased"] });
  // the reply arrives while the owner capture's publication waits; the owner is idle from now on
  appendMessage("thread", { id: "m1", at: 2, role: "bot", kind: "text", text: "Noted: the fixture shed is blue." });
  ioBudget.setIsIdle(() => true);
  const idleRefusal = ioBudget.idleRefusal.bind(ioBudget);
  let idleRefusals = 0;
  vi.spyOn(ioBudget, "idleRefusal").mockImplementation(() => { idleRefusals++; return idleRefusal(); });
  const roll = (Math.floor(Date.now() / 60_000) + 1) * 60_000;
  await vi.advanceTimersByTimeAsync(roll - Date.now() + 30_000);
  const oneRoll = jobs();
  await vi.advanceTimersByTimeAsync(3 * 60_000);
  const later = jobs();
  process.stderr.write(`[W-CAPROLL] one roll ${JSON.stringify(oneRoll)}, three more ${JSON.stringify(later)}, publish lanes ${JSON.stringify(grant.lanes)}, idle refusals ${idleRefusals}, refreshes ${JSON.stringify(refreshes)}, beats ${JSON.stringify(grant.beats)}\n`);
  // soft: each row reaches its own assertion on base
  expect.soft(oneRoll[0], "the owner capture published at the roll").toBe("owner:complete");
  expect.soft(oneRoll[1] === "assistant:leased" || oneRoll[1] === "assistant:complete", `the reply's capture was claimed within one roll (${oneRoll[1]})`).toBe(true);
  // W-CAPROLL-CKPT: the capture's checkpoint is the capture family too; in the answer's lane its refresh (and every retry) met the idle gate
  expect.soft({ updated: refreshes.includes("updated"), refused: refreshes.filter(out => out === "refused") }, `the delivered capture's checkpoint was refreshed, none refused by the idle gate (${JSON.stringify(refreshes)})`).toEqual({ updated: true, refused: [] });
  // W-CAPROLL-BEAT: the held lease's beats are the capture family; in the answer's lane the idle gate refused each one before it reached
  // the job row (withBusyBudget's own write), so none was written and the lease lapsed while the publication waited
  expect.soft({ written: grant.beats.some(beat => beat === "written"), refused: grant.beats.filter(beat => beat !== "written") }, `the held lease beat while its publication waited (${JSON.stringify(grant.beats)})`).toEqual({ written: true, refused: [] });
}, 60_000);
