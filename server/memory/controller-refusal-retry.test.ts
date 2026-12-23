// SPDX-License-Identifier: AGPL-3.0-or-later
// Witness owner: thrust-crashlock (1.0.19). Controller retry owner: scperf-p1 (worker-controller.ts).
//
// C4/C6: startup recovery retries live SQLite contention. 918340aea0 and b15fd9d34f retired the pacing and helper grant (MAIN :25558).
import { EventEmitter } from "node:events";
import { execFileSync, fork } from "node:child_process";
import { mkdtempSync, rmSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { DATA_DIR } from "../config.ts";
import { closeDatabase, database } from "../database.ts";
import { ioBudget } from "../io-budget.ts";
import { forgetExclusionAddon } from "../engine-exclusion.ts";
import { resetIoMeterForTest } from "../io-meter.ts";
import { appendMessage } from "../message-db.ts";
import { stopWalMaintenance } from "../wal-maintenance.ts";
import { removeTempDirSync } from "../testing/cleanup.ts";
import { setMemoryMode } from "./repository.ts";
import { MemoryWorkerController } from "./worker-controller.ts";
import { claimMemoryJob, releaseDeadProcessLeases, resetProcessLeaseOwnersForTests } from "./jobs.ts";
vi.mock("./jobs.ts", async original => {
  const actual = await original<typeof import("./jobs.ts")>();
  return { ...actual, releaseDeadProcessLeases: vi.fn(actual.releaseDeadProcessLeases) };
});
vi.mock("node:child_process", async original => ({ ...await original<typeof import("node:child_process")>(), fork: vi.fn() }));
const root = mkdtempSync(join(tmpdir(), "controller-refusal-retry-"));
const prior = process.env.MURAGE_ENGINE_EXCLUSION_PATH;
let at = 0, controller: MemoryWorkerController, writerLock: DatabaseSync | undefined;
const realRead = Reflect.get(ioBudget, "read") as () => unknown;
const realAdmissionRead = Reflect.get(ioBudget, "admissionRead") as () => unknown;
class Child extends EventEmitter {
  send = vi.fn((_message: unknown) => true); connected = true; stderr = null;
  kill() { this.emit("exit", 0); return true; } disconnect() { this.emit("exit", 0); }
}
type Internals = { bgRetryAt: number; child: Child | null; ready: boolean; owner: string; work: unknown; bootRecoveryTimer: unknown; deferredFailure: unknown; failWork(reason: string): void; bootSteps: { redrive: boolean; release: boolean }; bootRecovery(): void };
/** A scripted helper for the real spawn path: ready at once, initialised on `init`, holds every capture it is sent (never answers). */
class Helper extends EventEmitter {
  works: Array<{ id: string }> = []; connected = true; stderr = null;
  send = vi.fn((message: { type?: string; id?: string; leaseGeneration?: number }) => {
    if (message.type === "init") setTimeout(() => { this.emit("message", { type: "index-opening" }); this.emit("message", { type: "initialised" }); }, 0);
    else if (typeof message.id === "string" && "leaseGeneration" in message) this.works.push({ id: message.id });
    return true;
  });
  kill() { this.crash(0); return true; } disconnect() { this.crash(0); }
  crash(code: number) { this.connected = false; this.emit("exit", code, null); }
}
beforeAll(() => {
  const binary = join(root, "meter.node");
  execFileSync("cc", ["-std=c11", "-D_GNU_SOURCE", "-O2", "-Wall", "-Werror", "-fPIC", "-shared", "-DNAPI_VERSION=9", "-I", resolve(dirname(process.execPath), "../include/node"), "native/engine-exclusion/exclusion.c", "native/engine-exclusion/meter.c", "-o", binary], { stdio: "pipe" });
  process.env.MURAGE_ENGINE_EXCLUSION_PATH = binary; forgetExclusionAddon(); resetIoMeterForTest();
});
beforeEach(async () => {
  closeDatabase(); removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true }); setMemoryMode("capture");
  await stopWalMaintenance();
  // the ledger's clock is the fixture's: 54 s into minute 0, so the full-ledger fixture below is admitted
  at = 54_000; const read = () => ({ at, fsWriteBlocks: 0, cpuMicros: 0 });
  Reflect.set(ioBudget, "read", read); Reflect.set(ioBudget, "admissionRead", read); ioBudget.resetAdmissionForFixture(); ioBudget.setIsIdle(() => false);
  controller = new MemoryWorkerController({ startHoldMs: 0 }); const i = controller as unknown as Internals; i.child = new Child(); i.ready = true;
  vi.mocked(releaseDeadProcessLeases).mockClear(); vi.mocked(fork).mockClear();
});
afterEach(async () => { releaseWriter(); await controller.stop(); closeDatabase(); Reflect.set(ioBudget, "read", realRead); Reflect.set(ioBudget, "admissionRead", realAdmissionRead); ioBudget.setIsIdle(() => false); ioBudget.resetAdmissionForFixture(); });
afterAll(() => { if (prior === undefined) delete process.env.MURAGE_ENGINE_EXCLUSION_PATH; else process.env.MURAGE_ENGINE_EXCLUSION_PATH = prior; forgetExclusionAddon(); resetIoMeterForTest(); rmSync(root, { recursive: true, force: true }); });

function holdWriter() {
  writerLock = new DatabaseSync(join(DATA_DIR, "messages.db"));
  writerLock.exec("PRAGMA busy_timeout=0; BEGIN IMMEDIATE");
}
function releaseWriter() {
  writerLock?.close();
  writerLock = undefined;
}
/** Spend the old BG minute as a control for the current unpaced path. */
function fill() { const t = ioBudget.admit("BG", 12 * 1024 * 1024)!; expect(t, "full-ledger fixture").not.toBeNull(); ioBudget.settle(t, t.bytes); }
/** One owner ask with its capture job, leased by a process that is gone (this process's lease-owner record starts empty, as after a restart). */
function deadLease() {
  appendMessage("fixture-thread", { id: "fixture-message", at: 1, role: "user", kind: "text", text: "Remember the fixture preference." });
  const work = claimMemoryJob("dead-worker")!; expect(work, "dead lease fixture").toBeTruthy();
  resetProcessLeaseOwnersForTests();
  return work.id;
}
const job = (id: string) => database().prepare("SELECT status,lease_owner,attempts FROM memory_jobs WHERE id=?").get(id) as { status: string; lease_owner: string | null; attempts: number };
const settle = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

it("C4+C6 a dead lease held by a busy writer at start is released by one retry and is then claimed", async () => {
  const id = deadLease();
  holdWriter();
  controller.start();
  // SQLite cannot release the dead lease while the other connection holds the writer.
  expect(vi.mocked(releaseDeadProcessLeases)).toHaveBeenCalledTimes(1);
  expect(job(id)).toMatchObject({ status: "leased", lease_owner: "dead-worker" });
  expect((controller as unknown as Internals).bootRecoveryTimer, "a refused start release arms its retry").not.toBeNull();
  releaseWriter();
  await vi.waitFor(() => expect(job(id).lease_owner).not.toBe("dead-worker"), { timeout: 4_000, interval: 50 });
  expect(vi.mocked(releaseDeadProcessLeases)).toHaveBeenCalledTimes(2);
  // released, then claimed by this process at once: the job is in the helper's hands, attempts untouched
  await vi.waitFor(() => expect(job(id)).toMatchObject({ status: "leased", lease_owner: (controller as unknown as Internals).owner, attempts: 0 }), { timeout: 4_000, interval: 50 });
  // exactly one retry: the release that ran is not run again
  await settle(1_500);
  expect(vi.mocked(releaseDeadProcessLeases)).toHaveBeenCalledTimes(2);
  expect((controller as unknown as Internals).bootRecoveryTimer).toBeNull();
});

it("A1 start redrives a failed job after the SQLite writer releases its lock", async () => {
  // a capture the previous run failed three times because its helper died (says nothing about the conversation): owed a redrive at start
  appendMessage("fixture-thread", { id: "fixture-message", at: 1, role: "user", kind: "text", text: "Remember the fixture preference." });
  const id = String((database().prepare("SELECT id FROM memory_jobs").get() as { id: string }).id);
  database().prepare("UPDATE memory_jobs SET status='failed',attempts=3,error='MEMORY_WORKER_EXITED' WHERE id=?").run(id);
  holdWriter();
  controller.start();
  // The job is still failed and one retry is armed while the competing writer holds the lock.
  expect(job(id)).toMatchObject({ status: "failed", attempts: 3 });
  expect((controller as unknown as Internals).bootRecoveryTimer, "a refused start redrive arms its retry").not.toBeNull();
  releaseWriter();
  await vi.waitFor(() => expect((controller as unknown as Internals).bootRecoveryTimer).toBeNull(), { timeout: 4_000, interval: 25 });
  expect(job(id).attempts).toBe(0);
  // redriven by the one retry (attempts given back), then claimed by this process at once
  await vi.waitFor(() => expect(job(id)).toMatchObject({ status: "leased", lease_owner: (controller as unknown as Internals).owner, attempts: 0 }), { timeout: 4_000, interval: 50 });
  expect(database().prepare("SELECT error FROM memory_jobs WHERE id=?").get(id)).toEqual({ error: "redriven:MEMORY_WORKER_EXITED" });
  await settle(1_000);
  expect((controller as unknown as Internals).bootRecoveryTimer).toBeNull();
});

it("C4 a second busy writer result replaces the retry; release runs once the lock is free", async () => {
  const id = deadLease();
  holdWriter();
  controller.start();
  expect(vi.mocked(releaseDeadProcessLeases)).toHaveBeenCalledTimes(1);
  expect((controller as unknown as Internals).bootRecoveryTimer).not.toBeNull();
  await vi.waitFor(() => expect(vi.mocked(releaseDeadProcessLeases)).toHaveBeenCalledTimes(2), { timeout: 3_000, interval: 25 });
  expect(job(id).lease_owner).toBe("dead-worker");
  releaseWriter();
  await vi.waitFor(() => expect(job(id).lease_owner).not.toBe("dead-worker"), { timeout: 3_000, interval: 25 });
  await settle(1_500);
  expect(vi.mocked(releaseDeadProcessLeases)).toHaveBeenCalledTimes(3);
});

// Flipped by MAIN-RULING 2026-11-22T19:35:00Z idle-relaunch ("no capture may wait on the owner returning ... restart mid-drain means none
// lost and none doubled"). This row used to assert that the idle rule refused the start release until the owner's next message
// ("expect(job(id)).toMatchObject({ status: 'leased', lease_owner: 'dead-worker' })" after an idle start). Under the ruling the release of a
// dead process's capture lease is owed capture work: it is admitted inside the idle allowance at the start, with the owner still away.
it("W13 a restarted idle server releases a dead capture lease at its start, with no owner message, and claims the capture inside the idle window", async () => {
  const id = deadLease();
  at = 10_000; ioBudget.setIsIdle(() => true);
  controller.start();
  expect(vi.mocked(releaseDeadProcessLeases)).toHaveBeenCalledTimes(1);
  expect(job(id).lease_owner, "released at the idle start, not held until the owner returns").not.toBe("dead-worker");
  expect((controller as unknown as Internals).bootSteps.release, "the release step ran and is done").toBe(true);
  expect((controller as unknown as Internals).bgRetryAt, "a start step never paces the capture queue").toBe(0);
  // no owner message: the server is still idle, and this process claims the released capture
  await vi.waitFor(() => expect(job(id)).toMatchObject({ status: "leased", lease_owner: (controller as unknown as Internals).owner, attempts: 0 }), { timeout: 3_000, interval: 25 });
  expect(ioBudget.admissionIdle()).toBe(true);
  expect(vi.mocked(releaseDeadProcessLeases)).toHaveBeenCalledTimes(1);
});

it("C4 a timed-out capture defers immediately in a spent minute and releases the lease", async () => {
  const helper = new Helper();
  vi.mocked(fork).mockImplementation(() => {
    setTimeout(() => helper.emit("message", { type: "ready" }), 0);
    return helper as unknown as ReturnType<typeof fork>;
  });
  const i = controller as unknown as Internals; i.child = null; i.ready = false;
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  try {
    appendMessage("fixture-thread", { id: "fixture-message", at: 1, role: "user", kind: "text", text: "Remember the fixture preference." });
    controller.start();
    await vi.waitFor(() => expect(helper.works).toHaveLength(1));
    const id = helper.works[0]!.id;
    expect(job(id)).toMatchObject({ status: "leased", lease_owner: i.owner });
    fill(); at = 59_000;
    await vi.advanceTimersByTimeAsync(61_000);
    expect(job(id)).toMatchObject({ status: "deferred", lease_owner: null, attempts: 0 });
    expect(i.deferredFailure).toBeNull();
  } finally { vi.useRealTimers(); }
});

it("crashlockfix H2 (D5) a busy recovery while a capture is in flight cannot pace the next job after the crash", async () => {
  // the real spawn path: the controller forks scripted helpers and claims for itself
  const helpers: Helper[] = [];
  vi.mocked(fork).mockImplementation(() => { const helper = new Helper(); helpers.push(helper); setTimeout(() => helper.emit("message", { type: "ready" }), 0); return helper as unknown as ReturnType<typeof fork>; });
  const i = controller as unknown as Internals; i.child = null; i.ready = false;
  appendMessage("fixture-thread", { id: "fixture-in-flight", at: 1, role: "user", kind: "text", text: "The capture that is in flight." });
  controller.start();
  await vi.waitFor(() => expect(helpers[0]?.works.length).toBe(1), { timeout: 4_000, interval: 25 });
  const inFlight = helpers[0]!.works[0]!.id;
  expect(job(inFlight)).toMatchObject({ status: "leased", lease_owner: i.owner });
  // a lease the crashed process left behind (the fixture writes it as the crash left it)
  appendMessage("fixture-thread", { id: "fixture-message", at: 2, role: "user", kind: "text", text: "Remember the fixture preference." });
  const dead = String((database().prepare("SELECT id FROM memory_jobs WHERE id<>? AND status='pending'").get(inFlight) as { id: string }).id);
  database().prepare("UPDATE memory_jobs SET status='leased',lease_owner='dead-worker',lease_until=?,lease_generation=lease_generation+1 WHERE id=?").run(Date.now() + 120_000, dead);
  // Recreate the failed recovery step while the helper is still in flight; the actual competing writer holds SQLite.
  at = 10_000; ioBudget.setIsIdle(() => true);
  const calls = vi.mocked(releaseDeadProcessLeases).mock.calls.length;
  holdWriter();
  i.bootSteps.release = false; i.bootRecovery();
  expect(vi.mocked(releaseDeadProcessLeases).mock.calls.length).toBe(calls + 1);
  expect(job(dead)).toMatchObject({ status: "leased", lease_owner: "dead-worker" });
  expect(i.bootRecoveryTimer).not.toBeNull();
  releaseWriter();
  // An ordinary new owner message wakes the owed release even though a capture is in flight.
  ioBudget.setIsIdle(() => false);
  appendMessage("fixture-thread", { id: "fixture-arrival", at: 3, role: "user", kind: "text", text: "And the second preference." });
  await vi.waitFor(() => expect(job(dead).lease_owner).not.toBe("dead-worker"), { timeout: 3_000, interval: 25 });
  // the in-flight capture's helper crashes: its job is deferred and the queue looks again. Nothing in this path clears a pacing gate
  // the refusal might have set, so a start step that paced the queue (bgRetryMs) holds the next claim to the roll.
  const crashedAt = performance.now();
  helpers[0]!.crash(1);
  const state = () => JSON.stringify({ helpers: helpers.length, works: helpers.map(h => h.works.length), bgRetryAt: i.bgRetryAt - performance.now(), child: i.child !== null, ready: i.ready, x: Object.fromEntries(["respawnAt", "nextEligibleWorkAt", "scheduledAt", "ticking", "initFailures"].map(k => [k, Reflect.get(i, k)])), now: performance.now(), dateNow: Date.now(), jobs: database().prepare("SELECT id,status,lease_owner,attempts,retry_at FROM memory_jobs").all() });
  // the crash reschedules the queue at its own next due time (the crashed job's 5 s retry); the roll the refusal named is 50 s away
  await vi.waitFor(() => expect(helpers[1]?.works.length, state()).toBe(1), { timeout: 10_000, interval: 25 });
  expect(performance.now() - crashedAt).toBeLessThan(10_000);
  // the crash spent one attempt of the crashed capture (MEMORY_WORKER_EXITED); whichever job is due first is claimed by this process
  expect(job(inFlight).attempts).toBe(1);
  expect(job(helpers[1]!.works[0]!.id)).toMatchObject({ status: "leased", lease_owner: i.owner });
  expect(database().prepare("SELECT count(*) AS n FROM memory_jobs WHERE lease_owner='dead-worker'").get()).toEqual({ n: 0 });
}, 30_000);

it("crashlock H2 (D5) an idle helper crash defers its job and the next owner capture is claimed before the old roll", async () => {
  // the real spawn path: the controller forks scripted helpers and claims for itself
  const helpers: Helper[] = [];
  vi.mocked(fork).mockImplementation(() => { const helper = new Helper(); helpers.push(helper); setTimeout(() => helper.emit("message", { type: "ready" }), 0); return helper as unknown as ReturnType<typeof fork>; });
  const i = controller as unknown as Internals; i.child = null; i.ready = false;
  appendMessage("fixture-thread", { id: "fixture-in-flight", at: 1, role: "user", kind: "text", text: "The capture that is in flight." });
  controller.start();
  await vi.waitFor(() => expect(helpers[0]?.works.length).toBe(1), { timeout: 4_000, interval: 25 });
  const inFlight = helpers[0]!.works[0]!.id;
  expect(job(inFlight)).toMatchObject({ status: "leased", lease_owner: i.owner });
  // The helper dies with a live lease while the server is idle. Persist the deferral before the next owner message.
  at = 10_000; ioBudget.setIsIdle(() => true);
  helpers[0]!.crash(1);
  expect(job(inFlight)).toMatchObject({ status: "deferred", lease_owner: null, attempts: 1 });
  expect(i.deferredFailure).toBeNull();
  // The owner's next message is processed by the ordinary claim path.
  ioBudget.setIsIdle(() => false);
  const sentAt = performance.now();
  appendMessage("fixture-thread", { id: "fixture-arrival", at: 2, role: "user", kind: "text", text: "And the second preference." });
  const arrival = String((database().prepare("SELECT id FROM memory_jobs WHERE id<>?").get(inFlight) as { id: string }).id);
  await vi.waitFor(() => expect(job(inFlight).status).not.toBe("leased"), { timeout: 4_000, interval: 25 });
  expect(i.deferredFailure).toBeNull();
  await vi.waitFor(() => expect(helpers.flatMap(h => h.works.map(w => w.id))).toContain(arrival), { timeout: 8_000, interval: 25 });
  expect(performance.now() - sentAt).toBeLessThan(8_000);
  expect(job(arrival)).toMatchObject({ status: "leased", lease_owner: i.owner });
  expect(i.bgRetryAt, "the helper crash never paces the capture queue").toBe(0);
}, 30_000);

// Row 56 retains a real lock and the short retry after the lock is released, with no owner wake.
it("R56-BOOT retries a held SQLite writer at the short step with no owner message", async () => {
  const id = deadLease();
  at = 10_000; ioBudget.setIsIdle(() => true);
  holdWriter();
  controller.start();
  expect(vi.mocked(releaseDeadProcessLeases)).toHaveBeenCalledTimes(1);
  expect(job(id)).toMatchObject({ status: "leased", lease_owner: "dead-worker" });
  expect((controller as unknown as Internals).bootRecoveryTimer).not.toBeNull();
  const releasedAt = performance.now();
  releaseWriter();
  await vi.waitFor(() => expect(job(id).lease_owner, "the dead lease is retried without an arrival").not.toBe("dead-worker"), { timeout: 3_000, interval: 25 });
  expect(performance.now() - releasedAt).toBeLessThan(3_000);
  expect(ioBudget.admissionIdle()).toBe(true);
}, 30_000);
