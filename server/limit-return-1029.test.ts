// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// #9310: model answers and queued routine deadlines are independent.
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LimitFailoverStore } from "./limit-failovers.ts";
import { LIMIT_STATE_FILE, LimitStateStore } from "./limit-state.ts";
import { LIMIT_WAIT_SPREAD_MS, RoutineManager, type RoutineManagerOptions } from "./routines.ts";
import { removeTempDir } from "./testing/cleanup.ts";

const KEY = "engine:codex", HOUR = 3_600_000, T = Date.UTC(2026, 11, 26, 9);
let dir = "";
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "murage-limit-return-")); });
afterEach(async () => { await removeTempDir(dir); });

it("the logins a waiting message is for survive a restart and go once the message is gone", () => {
  const store = new LimitFailoverStore(() => dir), pick = { instanceId: "a", model: "m" };
  const row = store.create({ botId: "bot", threadId: "chat", from: pick, was: pick, to: pick, resetsAt: T, at: T, sourceMessageId: "line" });
  for (const id of ["gone", "waits"]) store.setMeant(row, id, ["login-" + id], () => true);
  store.setMeant(row, "new", ["login-new"], id => id === "waits");
  const all = (from: LimitFailoverStore) => ["gone", "waits", "new"].map(id => from.meant(id));
  const kept = [undefined, ["login-waits"], ["login-new"]];
  expect([all(store), all(new LimitFailoverStore(() => dir)), Object.keys(store.get(row.rowId)!.meant!)]).toEqual([kept, kept, ["waits", "new"]]);
});

describe("the limit record", () => {
  const A = { botId: "a", model: "m", account: "login-a" }, B = { botId: "b", model: "m", account: "login-b" };
  it("an answer ends nothing when either login has no name", () => {
    const store = new LimitStateStore(() => dir), unnamed = { botId: "a", model: "m" };
    for (const [refused, answered] of [[undefined, undefined], ["login-a", undefined], [undefined, "login-a"]]) {
      store.record(KEY, T + HOUR, T, "a", undefined, refused);
      const by = { ...unnamed, account: answered };
      expect([store.answered(KEY, by, T + 1, T + 2), store.atLimit(KEY, T + 3, by), store.answeredAt(KEY, by)]).toEqual([false, true, undefined]);
    }
  });
  it("is over only for the bot and the model that answered, in a turn that began after it", () => {
    const store = new LimitStateStore(() => dir);
    store.record(KEY, T + HOUR, T, "a", undefined, "login-a");
    expect(store.answered(KEY, A, T, T + 1)).toBe(false);
    expect(store.atLimit(KEY, T + 1, A)).toBe(true);
    expect(store.answered(KEY, A, T + 2, T + 3)).toBe(true);
    expect([store.atLimit(KEY, T + 4, A), store.atLimit(KEY, T + 4, { ...A, model: "other" }), store.atLimit(KEY, T + 4, B), store.atLimit(KEY, T + 4)]).toEqual([false, true, true, true]);
    // refused again: its own answer is old
    store.record(KEY, T + 2 * HOUR, T + 5, "a", undefined, "login-a");
    expect(store.atLimit(KEY, T + 6, A)).toBe(true);
  });
  it("another bot's refusal does not take this bot's answer away, before or after it", () => {
    const store = new LimitStateStore(() => dir);
    store.record(KEY, T + HOUR, T, "a", undefined, "login-a");
    store.answered(KEY, A, T + 1, T + 2);
    store.record(KEY, T + HOUR, T + 3, "b", undefined, "login-b");
    expect([store.atLimit(KEY, T + 4, A), store.atLimit(KEY, T + 4, B)]).toEqual([false, true]);
    store.record(KEY, T + HOUR, T + 5, "a", undefined, "login-a");
    store.record(KEY, T + HOUR, T + 7, "b", undefined, "login-b");
    expect(store.answered(KEY, A, T + 6, T + 8)).toBe(true);
    expect([store.atLimit(KEY, T + 9, A), store.atLimit(KEY, T + 9, B)]).toEqual([false, true]);
  });
  it("still says when the engine resets, in the words an older Murage reads, and starts afresh after the reset", () => {
    const store = new LimitStateStore(() => dir);
    store.record(KEY, T + HOUR, T, "a", undefined, "login-a");
    store.answered(KEY, A, T + 1, T + 2);
    expect(JSON.parse(readFileSync(join(dir, LIMIT_STATE_FILE), "utf8"))[KEY]).toMatchObject({ resetsAt: T + HOUR, at: T });
    store.record(KEY, T + 3 * HOUR, T + 2 * HOUR, "b", undefined, "login-b");
    expect(store.atLimit(KEY, T + 2 * HOUR + 1, A)).toBe(true);
    writeFileSync(join(dir, LIMIT_STATE_FILE), JSON.stringify({ [KEY]: { resetsAt: T + HOUR, at: T } }));
    expect(store.atLimit(KEY, T + 1, A)).toBe(true);
  });
});

it("runs keep their reset, minute spacing and three tries across repeated ticks", async () => {
  const state = { now: T, task: 0, reset: T + 5 * HOUR }, started: string[] = [];
  const options: RoutineManagerOptions = {
    file: join(dir, "routines.json"), now: () => state.now, botState: () => "ready", createTask: () => ({ threadId: `thread-${++state.task}` }), taskExists: () => true,
    startTurn: async (_bot, threadId) => { started.push(threadId); },
    limitRefusal: () => ({ engineKey: KEY, until: state.reset, engineName: "Codex", line: "Codex is at its limit", failLine: "Codex is still at its limit" }),
  };
  const manager = new RoutineManager(options);
  const refuse = (threadId: string) => manager.handleRuntimeEvent({ eventId: `e-${Math.random()}`, provider: "fake", threadId, createdAt: new Date().toISOString(), type: "turn.completed", ok: false, stopReason: "usage limit reached" } as never);
  const runs = () => manager.listRuns();
  const newRun = (botId: string) => manager.runNow(manager.create({ botId, name: "Brief", prompt: "Brief", schedule: { type: "once", at: T + 86_400_000 } }).id);
  manager.start();
  try {
    for (const botId of ["a", "other", "a"]) { newRun(botId); await manager.tick(); }
    await vi.waitFor(() => expect(started).toHaveLength(3));
    for (const threadId of [...started]) refuse(threadId);
    const scheduled = runs().map(run => run.limitWait);
    expect(scheduled.map(wait => wait!.until - state.reset).sort((a, b) => a - b)).toEqual([0, LIMIT_WAIT_SPREAD_MS, 2 * LIMIT_WAIT_SPREAD_MS]);
    for (let round = 0; round < 4; round++) {
      state.now = state.reset - 4 + round;
      await manager.tick();
      expect(started).toHaveLength(3);
      expect(runs().map(run => run.limitWait)).toEqual(scheduled);
    }
    const first = started[0]!;
    state.now = state.reset;
    await manager.tick();
    await vi.waitFor(() => expect(started.slice(3)).toEqual([first]));
    state.reset += HOUR;
    refuse(first);
    const run = (thread: string) => runs().find(r => r.threadId === thread);
    expect(run(first)).toMatchObject({ status: "queued", limitWait: { n: 2 } });
    for (const thread of started.slice(1, 3)) {
      expect(run(thread)).toMatchObject({ status: "queued", limitWait: { n: 1 } });
      state.now += LIMIT_WAIT_SPREAD_MS;
      await manager.tick();
      await vi.waitFor(() => expect(started.at(-1)).toBe(thread));
    }
    expect(started.slice(3)).toEqual(started.slice(0, 3));
    state.now = run(first)!.limitWait!.until;
    await manager.tick();
    await vi.waitFor(() => expect(started.filter(thread => thread === first)).toHaveLength(3));
    refuse(first);
    expect(run(first)).toMatchObject({ status: "failed", error: "Codex is still at its limit" });
  } finally { manager.stop(); }
});
