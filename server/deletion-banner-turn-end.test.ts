// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// F16 follow-up (designs/DELETION-BANNER.md): a deletion whose engine home was skipped because Murage's own turn on that engine was
// still running ("engine-running") is tried again as soon as that turn ends, and is never left to the hours-long cadence. Sean's log
// on 10-21 showed "home left pending (claude): engine-running" four times, and the line never cleared.
import { EventEmitter, once } from "node:events";
import { mkdirSync, mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Worker } from "node:worker_threads";
import { afterAll, afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { ConversationDeletions, runConversationDeletion } from "./conversation-deletion.ts";
import { exclOps } from "./engine-fs.ts";
import { engineHistoryTestHooks, type EngineHistoryJob } from "./engine-history-offthread.ts";
import { runEngineHistoryJob } from "./engine-history-run.ts";
import { InstanceHolds } from "./harness/instance-holds.ts";
import { buildFixture, canaryHits, THREAD, type Fixture } from "./testing/engine-history-fixtures.ts";
import { removeTempDirSync } from "./testing/cleanup.ts";
// @ts-expect-error The native stand-in is JavaScript test support.
import idle from "./testing/engine-exclusion-stub.cjs";

const scratch = realpathSync.native(mkdtempSync(join(tmpdir(), "murage-delbanner-")));
const openDatabases: DatabaseSync[] = [];
const services: ConversationDeletions[] = [];
afterAll(() => { for (const db of openDatabases) db.close(); removeTempDirSync(scratch); });
afterEach(() => {
  for (const service of services.splice(0)) service.dispose();
  for (const name of Object.keys(engineHistoryTestHooks)) delete (engineHistoryTestHooks as Record<string, unknown>)[name];
});

class ScriptedWorker extends EventEmitter {
  threadId = 12;
  postMessage(message: EngineHistoryJob) { setImmediate(() => this.emit("message", { type: "result", result: runEngineHistoryJob(message) })); }
  terminate() { setImmediate(() => this.emit("exit", 0)); return Promise.resolve(0); }
}
function serviceFor(fx: Fixture, options: Partial<ConstructorParameters<typeof ConversationDeletions>[0]>): ConversationDeletions {
  const data = join(fx.root, "data");
  mkdirSync(data, { recursive: true });
  const db = new DatabaseSync(join(data, "messages.db"));
  openDatabases.push(db);
  const service = new ConversationDeletions({ dataDir: data, database: () => db, ...options });
  services.push(service);
  return service;
}

/** holdHomes that counts how many attempts hold the homes at once. `during(n)` runs inside the n-th hold, before it answers. */
function countingHold(holds: InstanceHolds, during: (n: number) => Promise<void> | void) {
  const seen = { n: 0, inside: 0, most: 0 };
  const holdHomes = async (homes: Parameters<NonNullable<ConstructorParameters<typeof ConversationDeletions>[0]["holdHomes"]>>[0]) => {
    seen.n++;
    seen.inside++;
    seen.most = Math.max(seen.most, seen.inside);
    let released = false;
    const release = () => { if (!released) { released = true; seen.inside--; } };
    try {
      const busy = holds.runningTurns("claude-main") > 0;
      await during(seen.n);
      return { release, skipped: busy ? homes : [] };
    } catch (error) { release(); throw error; }
  };
  return { seen, holdHomes };
}

describe("one attempt per deletion at a time (GrokBuild High, deletion-banner)", () => {

  it("a second call while an attempt runs waits for it, then tries once more, never beside it", async () => {
    engineHistoryTestHooks.createWorker = () => new ScriptedWorker() as unknown as Worker;
    const processes = vi.spyOn(exclOps, "processes").mockImplementation(idle.processes);
    onTestFinished(() => { processes.mockRestore(); });
    const fx = buildFixture("codex", scratch);
    const holds = new InstanceHolds();
    holds.noteStarted("claude-main", "another-conversation");
    const gate = new EventEmitter();
    const entered = once(gate, "entered");
    const release = once(gate, "release");
    const { seen, holdHomes } = countingHold(holds, async (n) => {
      if (n === 2) { gate.emit("entered"); await release; }
    });
    const deletions = serviceFor(fx, { holdHomes });
    await runConversationDeletion(deletions, { threadIds: [THREAD], engineHomes: fx.homes }, () => true);
    const first = deletions.retryNow();
    await entered;
    holds.noteEnded("claude-main", "another-conversation");
    const second = deletions.retryNow();
    gate.emit("release");
    const [held, finished] = await Promise.all([first, second]);
    expect(seen.most).toBe(1);
    expect(seen.n).toBe(3); // the delete, the attempt in flight, and the one asked for while it ran
    expect(held).toMatchObject({ started: 1, finished: [], still: [{ engine: "codex", code: "using" }] });
    expect(finished).toMatchObject({ started: 1, finished: ["codex"], still: [] });
    expect(deletions.pending()).toEqual([]);
    expect(canaryHits(fx.root, fx.canaries)).toEqual([]);
    expect(fx.checkBystanders()).toEqual([]);
  });
});
