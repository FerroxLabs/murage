// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// DELETE-HOLDS-ENGINE (designs/DELETE-HOLDS-ENGINE-1017.md r2.7, r3.4, r4.2): while a conversation deletion removes engine history,
// a new turn on that engine waits at most the attempt's budget (`waitMs`) plus the tail of one worker job, never the whole removal.
// The deletion yields at its next safe point, the homes it did not prove are retried when the turn ends, and each yielded attempt
// climbs the hold ladder, so a bot in constant use still gets its deletion done (the top rung runs whole). "Try again now" restarts
// the schedule, never the ladder.
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Worker } from "node:worker_threads";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { ConversationDeletions, runConversationDeletion } from "./conversation-deletion.ts";
import { engineHistoryTestHooks, refuseEngineHistoryJobs, resumeEngineHistory, startEngineHistoryJob, type EngineHistoryJob } from "./engine-history-offthread.ts";
import { runEngineHistoryJob } from "./engine-history-run.ts";
import { InstanceHolds } from "./harness/instance-holds.ts";
import { buildFixture, THREAD, type Fixture } from "./testing/engine-history-fixtures.ts";
import { removeTempDirSync } from "./testing/cleanup.ts";

const scratch = realpathSync.native(mkdtempSync(join(tmpdir(), "murage-dhe-")));
const openDatabases: DatabaseSync[] = [];
const services: ConversationDeletions[] = [];
afterAll(() => { for (const db of openDatabases) db.close(); removeTempDirSync(scratch); });
afterEach(() => {
  for (const service of services.splice(0)) service.dispose();
  for (const name of Object.keys(engineHistoryTestHooks)) delete (engineHistoryTestHooks as Record<string, unknown>)[name];
  delete process.env.MURAGE_TEST_ENGINE_JOB_HOLD_MS;
  vi.useRealTimers();
});

class ScriptedWorker extends EventEmitter {
  threadId = 12;
  postMessage(message: EngineHistoryJob) { setImmediate(() => this.emit("message", { type: "result", result: runEngineHistoryJob(message) })); }
  terminate() { setImmediate(() => this.emit("exit", 0)); return Promise.resolve(0); }
}
const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
type Options = ConstructorParameters<typeof ConversationDeletions>[0];
type HoldHomes = NonNullable<Options["holdHomes"]>;
const idle = async () => ({ confirmed: true, release: () => {} });

function serviceFor(fx: Fixture, options: Partial<Options>): ConversationDeletions {
  const data = join(fx.root, "data");
  mkdirSync(data, { recursive: true });
  const db = new DatabaseSync(join(data, "messages.db"));
  openDatabases.push(db);
  const service = new ConversationDeletions({ dataDir: data, database: () => db, ...options });
  services.push(service);
  return service;
}


describe("InstanceHolds asks each hold at its own budget (r2.4)", () => {
  it("a hold nobody waits on is never asked", async () => {
    const holds = new InstanceHolds();
    const hold = await holds.hold(["x"], 20, idle);
    await delay(80);
    expect(hold.yieldAsked()).toBe(false);
    hold.release();
  });

  it("two overlapping holds: each is asked at its own due time, and the second keeps its timer after the first releases", async () => {
    const holds = new InstanceHolds();
    const short = await holds.hold(["x"], 20, idle);
    const long = await holds.hold(["x"], 200, idle);
    let admitted = false;
    const admitting = holds.admit("x", "turn").then(() => { admitted = true; });
    await delay(80);
    expect(short.yieldAsked()).toBe(true);
    expect(long.yieldAsked()).toBe(false);
    short.release();
    await delay(40);
    expect(admitted).toBe(false); // the gate is still up for the long hold
    expect(long.yieldAsked()).toBe(false);
    await delay(200);
    expect(long.yieldAsked()).toBe(true);
    await long.yielded;
    long.release();
    await admitting;
    expect(admitted).toBe(true);
  });

  it("a turn let through because the hold released before its budget leaves no timer behind", async () => {
    vi.useFakeTimers();
    const holds = new InstanceHolds();
    const hold = await holds.hold(["x"], 200, async () => undefined);
    const admitting = holds.admit("x", "turn");
    await vi.advanceTimersByTimeAsync(50);
    expect(hold.yieldAsked()).toBe(false);
    hold.release();
    await admitting;
    expect(vi.getTimerCount()).toBe(0);
    expect(hold.yieldAsked()).toBe(false);
  });
});

/** A worker that answers at once but leaves only when the test says so (a worker stuck in native code after terminate()). */
class LingeringWorker extends EventEmitter {
  threadId = 13;
  postMessage(_message: EngineHistoryJob) { setImmediate(() => this.emit("message", { type: "result", result: { removed: [], failed: [], leftovers: [] } })); }
  terminate() { return Promise.resolve(0); }
  leave() { this.emit("exit", 0); }
}

describe("every job path returns a real exit slot (r3.2)", () => {
  it("(r3.4 b) a job refused while closing has an `exited` that waits for the earlier worker still running", async () => {
    const worker = new LingeringWorker();
    const job: EngineHistoryJob = { kind: "plan", homes: [], folders: [], memoryFolders: [], sessions: {} };
    try {
      const earlier = startEngineHistoryJob(job, { createWorker: () => worker as unknown as Worker });
      await earlier.result; // answered; the worker has not left
      refuseEngineHistoryJobs();
      const refused = startEngineHistoryJob(job);
      expect((await refused.result).removed).toEqual([]);
      let exited = false;
      void refused.exited.then(() => { exited = true; });
      await delay(30);
      expect(exited).toBe(false);
      worker.leave();
      await refused.exited;
      expect(exited).toBe(true);
    } finally {
      worker.leave();
      resumeEngineHistory();
    }
  });
});

// DELETE-HOLDS-FOLLOWUP (Opus R1 + Astra #2, RESIDUALS-1018-B): the holds stay up until the attempt's last worker has really exited, on
// the yield path and on the failure path; a long wait logs one line; the turn-end wake covers a private scope like the hold does.
describe("the holds wait for the worker to exit (DELETE-HOLDS-FOLLOWUP)", () => {
  /** Workers that answer (or fail) at once and leave only when `open()` is called, as one stuck in native code after terminate(). */
  function lingering(log: string[], answer: "result" | "error") {
    let gateOpen = false;
    const waiting: EventEmitter[] = [];
    class Held extends EventEmitter {
      threadId = 14;
      postMessage(message: EngineHistoryJob) {
        setImmediate(() => answer === "result"
          ? this.emit("message", { type: "result", result: runEngineHistoryJob(message) })
          : this.emit("error", new Error("worker failed")));
      }
      terminate() {
        if (gateOpen) setImmediate(() => { log.push("exit"); this.emit("exit", 0); }); else waiting.push(this);
        return Promise.resolve(0);
      }
    }
    engineHistoryTestHooks.createWorker = () => new Held() as unknown as Worker;
    const flush = () => { for (const worker of waiting.splice(0)) { log.push("exit"); worker.emit("exit", 0); } };
    return { flush, open: () => { gateOpen = true; flush(); }, waiting: () => waiting.length };
  }
  /** A release is early when any worker of the attempt has not exited yet. */
  const releaseInto = (log: string[], workers: { waiting: () => number }) => () => { log.push(workers.waiting() ? "release-early" : "release"); };

  it("yield path: a waiting turn asked, yet the holds go only after the worker has exited", async () => {
    const log: string[] = [];
    const workers = lingering(log, "result");
    const fx = buildFixture("codex", scratch);
    let holding = false;
    const holdHomes: HoldHomes = async () => {
      holding = true; // set before any job of the held attempt can start
      return { release: releaseInto(log, workers), skipped: [], yieldAsked: () => true, yielded: Promise.resolve() };
    };
    const deletions = serviceFor(fx, { holdHomes });
    const deleting = runConversationDeletion(deletions, { threadIds: [THREAD], engineHomes: fx.homes }, () => true);
    // a worker that ran before the hold may leave; from the hold on, every worker lingers
    for (let wait = 0; wait < 5_000 && !holding; wait += 5) { workers.flush(); await delay(5); }
    expect(holding).toBe(true);
    await delay(100);
    expect(workers.waiting()).toBeGreaterThan(0); // the held attempt's worker answered and has not left
    expect(log.filter((entry) => entry.startsWith("release"))).toEqual([]);
    workers.open();
    const { report } = await deleting;
    expect(report.failed).toContain(fx.homes[0]!.home); // yielded: owed, retried later
    expect(log).toContain("release");
    expect(log).not.toContain("release-early");
  }, 15_000);

  it("failure path: a failed job's worker still running keeps the holds up, and a long wait logs one line", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const log: string[] = [];
      const workers = lingering(log, "error");
      engineHistoryTestHooks.exitWaitMs = 40; // a later job gives up waiting for the stuck one, so the attempt reaches its finally
      const fx = buildFixture("codex", scratch);
      let holding = false;
      const holdHomes: HoldHomes = async () => { holding = true; return { release: releaseInto(log, workers), skipped: [] }; };
      const deletions = serviceFor(fx, { holdHomes, exitWaitWarnMs: 30 });
      const deleting = runConversationDeletion(deletions, { threadIds: [THREAD], engineHomes: fx.homes }, () => true);
      for (let wait = 0; wait < 5_000 && !holding; wait += 5) { workers.flush(); await delay(5); }
      expect(holding).toBe(true);
      await delay(200); // several warn marks (30 ms each) pass while the worker stays stuck
      const stuck = () => warn.mock.calls.filter(([line]) => String(line).includes("has not exited"));
      expect(stuck().length, "one line per wait, never one per mark").toBe(1);
      expect(workers.waiting()).toBeGreaterThan(0);
      expect(log.filter((entry) => entry.startsWith("release"))).toEqual([]);
      workers.open();
      await deleting;
      expect(log).toContain("release");
      expect(log).not.toContain("release-early");
      expect(stuck().length).toBe(1);
      expect(String(stuck()[0]![0])).toMatch(/^conversation deletion: an engine history worker has not exited after \d+ s; turns on that engine wait until it does$/);
    } finally { warn.mockRestore(); }
  }, 15_000);

  it("a barrier that settles before the warn mark logs nothing and leaves no timer", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const set = vi.spyOn(globalThis, "setTimeout");
    const cleared = vi.spyOn(globalThis, "clearTimeout");
    try {
      engineHistoryTestHooks.createWorker = () => new ScriptedWorker() as unknown as Worker;
      const fx = buildFixture("codex", scratch);
      const WARN_MS = 4_321; // a mark no other timer here uses, so the barrier's own timers can be picked out
      const deletions = serviceFor(fx, { holdHomes: async () => ({ release: () => {}, skipped: [] }), exitWaitWarnMs: WARN_MS });
      await runConversationDeletion(deletions, { threadIds: [THREAD], engineHomes: fx.homes }, () => true);
      await delay(20);
      expect(warn.mock.calls.filter(([line]) => String(line).includes("has not exited"))).toEqual([]);
      // every warn timer the barrier set was cleared when its wait ended (Astra r1 Low): none is left to fire later
      const barrierTimers = set.mock.calls.map((call, i) => [call[1], set.mock.results[i]?.value] as const).filter(([ms]) => ms === WARN_MS).map(([, handle]) => handle);
      expect(barrierTimers.length).toBeGreaterThan(0);
      for (const handle of barrierTimers) expect(cleared.mock.calls.some(([value]) => value === handle)).toBe(true);
    } finally { warn.mockRestore(); set.mockRestore(); cleared.mockRestore(); }
  });

});

// IDX4-ENGINE-RETIRE-1018 P1: owed deletions that lost to a running turn never starve a new turn, and none is lost.
