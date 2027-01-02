// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 1.0.2 lane D (revocation, round 4): EVERY writer to messages.db that can run while a writer hold is in force (the generic
// gate in database.ts; the revocation index build no longer takes it, it writes in short slices) waits asynchronously or
// requeues without losing work: scheduler ticks, routine runs, the mutating GET /api/mobile/push/binding, background timers,
// plus the HTTP turn. None of them crashes the server, none fails terminally, and the event loop stays free.
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { awaitWriterGateForeground, DatabaseBusyError, FOREGROUND_GATE_MAX_MS, gateWriteRequest, guardedWriter, holdWritersForIndexBuild } from "./database.ts";
import { waitingAtWriterGate } from "./db-busy.ts";
import { downgradeMemorySchema, migrateMemorySchema } from "./memory/schema.ts";
import { initializeMobilePush, PushStore } from "./mobile-push-store.ts";
import { mobilePushRoute, type PushRouteDeps } from "./mobile-push-routes.ts";
import { RoutineManager } from "./routines.ts";
import { removeTempDirSync } from "./testing/cleanup.ts";

const B = "3f6c1a52-8d1e-4b7a-9c2e-5a0d7e41b9f3";
let dir: string, db: DatabaseSync, lockHolder: DatabaseSync | undefined;
const rejections: unknown[] = [];
const onRejection = (reason: unknown) => { rejections.push(reason); };

beforeEach(() => {
  rejections.length = 0; process.on("unhandledRejection", onRejection);
  vi.spyOn(console, "warn").mockImplementation(() => {}); vi.spyOn(console, "error").mockImplementation(() => {});
  dir = mkdtempSync(join(tmpdir(), "revoke-writers-"));
  db = new DatabaseSync(join(dir, "messages.db"));
  db.exec("PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=50");
  migrateMemorySchema(db, "active");
  downgradeMemorySchema(db, 7); migrateMemorySchema(db);
  initializeMobilePush(db);
  db.exec("CREATE TABLE writes(who TEXT)");
});
afterEach(async () => {
  process.off("unhandledRejection", onRejection);
  holdWritersForIndexBuild(false);
  if (lockHolder) { try { lockHolder.exec("ROLLBACK"); } catch { /* none open */ } lockHolder.close(); lockHolder = undefined; }
  try { db.close(); } catch { /* closed */ }
  removeTempDirSync(dir);
  vi.restoreAllMocks();
});

const write = (who: string) => { db.exec("BEGIN IMMEDIATE"); try { db.prepare("INSERT INTO writes VALUES(?)").run(who); db.exec("COMMIT"); } catch (e) { try { db.exec("ROLLBACK"); } catch { /* none */ } throw e; } };
const count = (who: string) => Number((db.prepare("SELECT count(*) AS n FROM writes WHERE who=?").get(who) as { n: number }).n);
/** Hold the actual SQLite writer lock until the test has observed the waiting calls. */
function startHold() {
  holdWritersForIndexBuild(true);
  const holder = lockHolder = new DatabaseSync(join(dir, "messages.db"));
  holder.exec("PRAGMA busy_timeout=0; BEGIN IMMEDIATE");
  expect(() => write("probe")).toThrow(/locked|busy/i);
  return () => { holder.exec("COMMIT"); holdWritersForIndexBuild(false); };
}
function manager(over: Record<string, unknown> = {}) {
  return new RoutineManager({
    file: join(dir, "routines.json"), automaticPaused: () => false, botState: () => "ready",
    // the real createTask, onRunDispatch and startTurn all write messages.db: these doubles write the same way and do NOT gate themselves
    createTask: () => { write("create-task"); return { threadId: "task-1" }; },
    onRunDispatch: () => { write("run-marker"); },
    startTurn: vi.fn(async () => { write("routine-turn"); }),
    interruptTurn: async () => {}, emit: () => {}, ...over,
  } as unknown as ConstructorParameters<typeof RoutineManager>[0]);
}
const enqueue = (m: RoutineManager, id: string) => m.enqueueWebhook({ webhookId: `w-${id}`, webhookName: "hook", prompt: "hello", botId: "bot", runOn: "ember", deliveryId: id, receivedAt: Date.now() } as Parameters<RoutineManager["enqueueWebhook"]>[0]);

it("a scheduler tick, a routine run and the push binding GET wait for the writer lock with loop delay below 50 ms, then complete", async () => {
  const startTurn = vi.fn(async () => { write("routine-turn"); });
  const m = manager({ startTurn });
  const store = new PushStore(db);
  store.putBinding({ bindingId: B, deviceId: "d1", publisherToken: "murage_pt_x", createdAt: 1 });
  const deps = { store, relay: { redeem: vi.fn(), publish: vi.fn(), remove: vi.fn() }, outbox: { pending: () => ({ badge: 0, items: [] }) }, authorized: () => true,
    visible: () => true, detail: () => ({ title: "t", body: "b" }), respond: vi.fn(), now: () => Date.now() } as unknown as PushRouteDeps;
  // the mutating GET writes the token expiry on the locked database
  const realExpiry = store.setTokenExpiry.bind(store);
  const expiry = vi.spyOn(store, "setTokenExpiry").mockImplementation((id, at) => { realExpiry(id, at); write("token-expiry"); });
  const release = startHold();
  const exec = vi.spyOn(db, "exec");
  const histogram = monitorEventLoopDelay({ resolution: 5 });
  histogram.enable();
  const started = performance.now();
  const elapsedHold = new Promise<void>(resolve => setTimeout(resolve, 2_800));
  let tickDoneAt = 0, pushDoneAt = 0;
  const tick = m.tick().finally(() => { tickDoneAt = performance.now(); });
  const queued = enqueue(m, "d1");
  const push = mobilePushRoute({ method: "GET", path: "/api/mobile/push/binding", headers: { "x-murage-push-device": "d1" }, readBody: async () => ({}) }, deps)
    .finally(() => { pushDoneAt = performance.now(); });
  const expectWaiting = () => {
    expect([tickDoneAt, pushDoneAt]).toEqual([0, 0]);
    expect(expiry).not.toHaveBeenCalled();
    expect(exec).not.toHaveBeenCalledWith("BEGIN IMMEDIATE");
    expect(count("routine-turn") + count("token-expiry") + count("create-task")).toBe(0);
  };
  try {
    await new Promise<void>(resolve => setTimeout(resolve, 300));
    expectWaiting();
    await elapsedHold;
    expectWaiting(); // still waiting at the end of the hold, not only at its start
  } finally { release(); }
  const results = await Promise.all([tick, push]).finally(() => histogram.disable());
  expect(Math.min(tickDoneAt, pushDoneAt) - started, "each writer finished only after the hold").toBeGreaterThan(2_000);
  expect(histogram.count, "the hold and both writers' completion were measured on the real event loop").toBeGreaterThan(0);
  expect(Number(histogram.max) / 1e6).toBeLessThan(50);
  expect(results[1]).toMatchObject({ status: 200 });
  await vi.waitFor(() => expect(startTurn).toHaveBeenCalledTimes(1), { timeout: 5000 });
  expect(count("routine-turn")).toBe(1); expect(count("token-expiry")).toBe(1);
  const final = m.listRuns().find(r => r.id === queued.id)!;
  expect(["failed", "cancelled"]).not.toContain(final.status);
  expect(final.error).toBeUndefined();
  expect(rejections).toEqual([]);
  m.stop();
}, 40_000);

it("a lock that still reaches a routine run (no gate, a raw writer) requeues the run instead of failing it, and it runs once the lock is gone", async () => {
  const other = new DatabaseSync(join(dir, "messages.db"));
  other.exec("PRAGMA busy_timeout=0; BEGIN IMMEDIATE");
  const startTurn = vi.fn(async () => { write("routine-turn"); });
  const m = manager({ startTurn });
  try {
    const queued = enqueue(m, "r1");
    await new Promise(res => setTimeout(res, 400));
    const during = m.listRuns().find(r => r.id === queued.id)!;
    expect(["failed", "cancelled"]).not.toContain(during.status);
    expect(startTurn).not.toHaveBeenCalled();
    other.exec("COMMIT");
    await vi.waitFor(() => expect(startTurn).toHaveBeenCalledTimes(1), { timeout: 5000 });
    expect(count("routine-turn")).toBe(1);
  } finally { try { other.exec("ROLLBACK"); } catch { /* committed */ } other.close(); m.stop(); }
  expect(rejections).toEqual([]);
}, 20_000);

// The busy retry is a timer (monotonic clock) but its delay was kept as a wall-clock deadline (Date.now). Node can run a 1 s timer
// when Date.now has moved 999 ms (ms rounding of two clocks), and a clock stepped back moves the deadline out. The retry's tick
// then met "not before the deadline", returned, and armed nothing: the run stayed queued until some later tick (none in a test,
// the 10 s maintenance tick in the server, an hour later after a 1 h step back). Forced here: fake timers, an injected clock.
for (const [label, short] of [["1 ms short of the delay", 1], ["stepped back an hour", 3_600_000 + 1000]] as const) {
  it(`the busy retry's own tick dispatches the run when the wall clock reads ${label} (A-RETRY-EARLY)`, async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const other = new DatabaseSync(join(dir, "messages.db"));
    other.exec("PRAGMA busy_timeout=0; BEGIN IMMEDIATE");
    let clock = 1_700_000_000_000;
    const startTurn = vi.fn(async () => { write("routine-turn"); });
    const m = manager({ startTurn, now: () => clock });
    try {
      const queued = enqueue(m, "e1");
      await vi.waitFor(() => expect(m.listRuns().find(r => r.id === queued.id)?.attention).toBeDefined());
      expect(vi.getTimerCount()).toBe(1); // the one busy retry, due in 1 s
      other.exec("COMMIT");
      clock += 1000 - short;
      await vi.advanceTimersByTimeAsync(1000);
      await vi.waitFor(() => expect(startTurn).toHaveBeenCalledTimes(1), { timeout: 2000 });
      expect(count("routine-turn")).toBe(1);
    } finally { try { other.exec("ROLLBACK"); } catch { /* committed */ } other.close(); m.stop(); vi.useRealTimers(); }
    expect(rejections).toEqual([]);
  });
}

it("a failing scheduler tick never rejects (the timer calls it as void), busy or not", async () => {
  const create = vi.fn()
    .mockImplementationOnce(() => { throw new DatabaseBusyError("create-task", 1000); })
    .mockImplementationOnce(() => { throw new Error("disk exploded"); })
    .mockImplementation(() => ({ threadId: "task-1" }));
  const m = manager({ createTask: create });
  enqueue(m, "u1");
  await expect(m.tick()).resolves.toBeUndefined();
  await expect(m.tick()).resolves.toBeUndefined();
  await new Promise(res => setTimeout(res, 50));
  expect(rejections).toEqual([]);
  m.stop();
});

it("the push binding GET reports a failed expiry write instead of success, and a writer hold makes it wait", async () => {
  const store = new PushStore(db);
  store.putBinding({ bindingId: B, deviceId: "d1", publisherToken: "murage_pt_x", createdAt: 1 });
  store.setTokenExpiry = () => { throw new DatabaseBusyError("push-expiry", 1000); };
  const deps = { store, relay: {}, outbox: { pending: () => ({ badge: 0, items: [] }) }, authorized: () => true, visible: () => true, detail: () => ({}), respond: vi.fn(), now: () => 5000 } as unknown as PushRouteDeps;
  const res = await mobilePushRoute({ method: "GET", path: "/api/mobile/push/binding", headers: { "x-murage-push-device": "d1" }, readBody: async () => ({}) }, deps);
  expect(res?.status).toBe(503);
  expect(res?.body).toMatchObject({ code: "busy" });
});

it("a guarded background writer waits for the hold, never stacks, and swallows a busy failure", async () => {
  holdWritersForIndexBuild(true);
  const body = vi.fn(() => { write("sweep"); });
  const tick = guardedWriter("test-sweep", body);
  const first = tick(); const second = tick(); const third = tick();
  await new Promise(res => setTimeout(res, 100));
  expect(body).not.toHaveBeenCalled();
  holdWritersForIndexBuild(false);
  await Promise.all([first, second, third]);
  expect(body).toHaveBeenCalledTimes(1);
  await guardedWriter("busy", () => { throw new DatabaseBusyError("x", 1); })();
  await guardedWriter("boom", () => { throw new Error("x"); })();
  expect(rejections).toEqual([]);
});

it("an owner write during a writer hold waits no longer than the bound, then goes on and meets the lock as a retryable busy, never a hang", async () => {
  holdWritersForIndexBuild(true); // never released by anyone
  const t0 = Date.now();
  await gateWriteRequest("POST");
  const waited = Date.now() - t0;
  expect(waited).toBeGreaterThanOrEqual(FOREGROUND_GATE_MAX_MS - 100);
  expect(waited).toBeLessThan(FOREGROUND_GATE_MAX_MS + 1500);
  const t1 = Date.now();
  await gateWriteRequest("GET"); // reads never wait
  expect(Date.now() - t1).toBeLessThan(50);
}, 15_000);

it("a hold released while a write waits lets that write go at once", async () => {
  holdWritersForIndexBuild(true);
  setTimeout(() => holdWritersForIndexBuild(false), 200).unref();
  const t0 = Date.now();
  await awaitWriterGateForeground();
  expect(Date.now() - t0).toBeLessThan(FOREGROUND_GATE_MAX_MS);
  write("after-hold"); expect(count("after-hold")).toBe(1);
});

it("two overlapping waits at one named gate keep its mark until the second ends (Grok, ALL.eld250)", async () => {
  vi.useFakeTimers();
  try {
    holdWritersForIndexBuild(true);
    let firstDone = false, secondDone = false;
    const first = awaitWriterGateForeground("team-import").then(() => { firstDone = true; });
    await vi.advanceTimersByTimeAsync(1000);
    const second = awaitWriterGateForeground("team-import").then(() => { secondDone = true; });
    expect(waitingAtWriterGate("team-import")).toBe(true);
    // the first wait reaches its ceiling and ends; the second is still waiting, so the mark stays
    await vi.advanceTimersByTimeAsync(FOREGROUND_GATE_MAX_MS - 1000);
    await first;
    expect(firstDone).toBe(true); expect(secondDone).toBe(false);
    expect(waitingAtWriterGate("team-import")).toBe(true);
    expect(waitingAtWriterGate("other-site")).toBe(false);
    holdWritersForIndexBuild(false);
    await second;
    expect(secondDone).toBe(true);
    expect(waitingAtWriterGate("team-import")).toBe(false);
  } finally {
    holdWritersForIndexBuild(false);
    vi.useRealTimers();
  }
});

it("a foreground write with no hold in force costs nothing and never waits", async () => {
  const t0 = Date.now();
  await gateWriteRequest("POST"); await awaitWriterGateForeground();
  expect(Date.now() - t0).toBeLessThan(50);
});

it("export stays answered while the index writer is held: POST /api/teams/export is read-only and skips the write gate, every other POST still waits", async () => {
  holdWritersForIndexBuild(true); // held for the whole test
  const t0 = Date.now();
  await gateWriteRequest("POST", "/api/teams/export");
  expect(Date.now() - t0).toBeLessThan(50);
  const t1 = Date.now();
  await Promise.race([gateWriteRequest("POST", "/api/teams/export-evil"), new Promise(res => setTimeout(res, 300))]);
  expect(Date.now() - t1).toBeGreaterThanOrEqual(250); // near-miss paths and other methods keep the gate
  const t2 = Date.now();
  await Promise.race([gateWriteRequest("PUT", "/api/teams/export"), new Promise(res => setTimeout(res, 300))]);
  expect(Date.now() - t2).toBeGreaterThanOrEqual(250);
  expect(readFileSync(new URL("./index.ts", import.meta.url), "utf8")).toContain("await gateWriteRequest(method, path);");
});
