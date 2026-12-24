// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// SR12 (SWEEP-bricking-1210): the per-chat state files refused the start for good when they held a field this build does not know, which is
// what a rollback after an update finds (the newer build wrote the field). Murage would not start until the file was deleted by hand. Unknown
// fields are now dropped and the known ones still load. Driven through the real Store boot (store.ts turnState.load), one row per site
// (bot-turn-state.ts bot state, sole task, task state, bot usage). A name this build knows as tasks or a permission still refuses the
// start at every site (MAIN-RULING 2026-12-10 on SR12): ignoring an unknown key must never let a delta supply an authority field.
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, expect, it } from "vitest";
import { flushCoalesced } from "./atomic.ts";
import { DATA_DIR } from "./config.ts";
import type { ModelSelection } from "./contracts.ts";
import { Store } from "./store.ts";
import { removeTempDirSync } from "./testing/cleanup.ts";

const selection = (): ModelSelection => ({ instanceId: "claude", model: "claude-sonnet-5" });
beforeEach(() => { removeTempDirSync(DATA_DIR); });

type Json = Record<string, any>;
const edit = (path: string, change: (value: Json) => void) => { const value = JSON.parse(readFileSync(path, "utf8")) as Json; change(value); writeFileSync(path, JSON.stringify(value)); };
const SITES: Array<[string, (bot: string, key: string, value: unknown) => void]> = [
  ["bot-turn-state.json: a field in a bot's state", (bot, key, value) => edit(join(DATA_DIR, "bot-turn-state.json"), (file) => { file.bots[bot].state[key] = value; })],
  ["bot-turn-state.json: a field in a bot's sole task", (bot, key, value) => edit(join(DATA_DIR, "bot-turn-state.json"), (file) => { file.bots[bot].state.soleTask[key] = value; })],
  ["bot-task-state/<task>.json: a field in a task's state", (_bot, key, value) => edit(taskFile(), (file) => { file.state[key] = value; })],
  ["bot-task-state/<task>.json: a field in the bot's usage", (_bot, key, value) => edit(taskFile(), (file) => { file.botUsage = { ...(file.botUsage ?? {}), [key]: value }; })],
];
function taskFile(): string {
  const dir = join(DATA_DIR, "bot-task-state");
  const files = readdirSync(dir);
  expect(files).toHaveLength(1);
  return join(dir, files[0]!);
}

function seed(): { bot: { id: string; threadId: string }; other: { id: string } } {
  const store = new Store(selection);
  const bot = store.createBot();
  const other = store.createBot();
  store.addTaskUsage(bot.id, bot.threadId, { input: 3, output: 4, costUsd: null }, "turn-1");
  store.patchBot(bot.id, { unread: true });
  flushCoalesced();
  const state = JSON.parse(readFileSync(join(DATA_DIR, "bot-turn-state.json"), "utf8")) as Json;
  state.bots[bot.id].state.soleTask = { threadId: bot.threadId, unread: true };
  writeFileSync(join(DATA_DIR, "bot-turn-state.json"), JSON.stringify(state));
  return { bot, other };
}
const start = (): { restarted?: Store; failure: string } => {
  try { return { restarted: new Store(selection), failure: "" }; } catch (error) { return { failure: `${(error as Error).name}: ${(error as Error).message} ${(error as { reason?: string }).reason ?? ""}` }; }
};

it.each(SITES)("a start after a rollback reads per-chat state holding an unknown field (%s)", (_site, addField) => {
  const { bot, other } = seed();
  addField(bot.id, "futureField", 1);
  const { restarted, failure } = start();
  expect(failure, "the start does not refuse an unknown field").toBe("");
  // the known fields still load
  expect(restarted!.bot(bot.id)?.unread).toBe(true);
  expect(restarted!.taskByThread(bot.id, bot.threadId)?.usage).toMatchObject({ input: 3, output: 4, turns: 1 });
  // the ignored field leaves the files when they are next written after the start (roster checkpoint, task write)
  restarted!.patchBot(other.id, { unread: true });
  flushCoalesced();
  expect(readFileSync(join(DATA_DIR, "bot-turn-state.json"), "utf8")).not.toContain("futureField");
  restarted!.addTaskUsage(bot.id, bot.threadId, { input: 1, output: 1, costUsd: null }, "turn-2");
  flushCoalesced();
  expect(readFileSync(taskFile(), "utf8")).not.toContain("futureField");
});

const AUTHORITY = SITES.flatMap(([site, addField]) => ([["autoApprove", true], ["noLimits", true], ["tasks", []], ["chrome", true]] as const).map(([key, value]) => [`${site}: ${key}`, addField, key, value] as const));
it.each(AUTHORITY)("a name this build knows as tasks or a permission still refuses the start (%s)", (_row, addField, key, value) => {
  const { bot } = seed();
  addField(bot.id, key, value);
  expect(start().failure, "the start refuses a delta that names an authority field").toMatch(/^PersistedStateRecoveryError: .* invalid-shape$/);
});

it.each(SITES)("a restart ignores a future field but refuses a misplaced mascotProp (%s)", (_site, addField) => {
  function restartWith(key: string) {
    addField(seed().bot.id, key, "glasses");
    return start().failure;
  }
  const future = restartWith("futureField");
  removeTempDirSync(DATA_DIR);
  expect([future, restartWith("mascotProp")]).toEqual(["", expect.stringMatching(/^PersistedStateRecoveryError: .* invalid-shape$/)]);
});
