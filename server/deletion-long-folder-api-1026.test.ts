// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// MAIN-RULING r212 (2), through the real server: the owner deletes a conversation (DELETE route) whose working folder gives Fuigo and Grok
// a session folder name of 239, 240, 255 or 256 bytes. The data folder's own path decides that length, so each row boots its own server.
// 240 and 255 stayed on disk for good; 239 fits with the suffix and 256 is hashed by the engine, so both already worked (the controls).
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { fuigoSessionKey, rustUrlEncode } from "./engine-keys.ts";
import { removeTempDirSync } from "./testing/cleanup.ts";
import { api, boot, cleanupWorlds, pending } from "./testing/removed-truth-world.ts";

const MARKER = "zq-long-folder-marker-4410", THEIRS = "zq-another-folder-6120";
const roots: string[] = [];
afterEach(async () => { await cleanupWorlds(); for (const root of roots.splice(0)) removeTempDirSync(root); });
const touch = (file: string, text: string) => { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, text); };
const row = (value: unknown) => `${JSON.stringify(value)}\n`;

/** The app's home, as long as it takes for a conversation folder in it to have an encoded name of `want` bytes. */
function homeFor(want: number): string {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "lf-")));
  roots.push(root);
  const id = "0".repeat(36);
  const left = want - rustUrlEncode(join(root, "x", ".murage", "workspaces", id, "threads", id)).length;
  expect(left, "the temp folder is too long for this row").toBeGreaterThanOrEqual(0);
  const home = join(root, `x${"h".repeat(left)}`);
  mkdirSync(join(home, ".murage"), { recursive: true });
  const cli = join(dirname(new URL(import.meta.url).pathname), "testing", "fake-claude-cli.ts");
  writeFileSync(join(home, ".murage", "config.json"), JSON.stringify({ instances: {
    claude: { driver: "claudeAgent", environment: { FAKE_CLAUDE_MODE: "happy" }, config: { cli } },
    fuigo: { driver: "fuigoAgent", environment: { FUIGO_HOME: join(home, ".fuigo") } },
    grok: { driver: "grokAgent", environment: { GROK_HOME: join(home, ".grok") } },
  } }));
  return home;
}

it.each([239, 240, 255, 256])("Delete chat with a %i byte Fuigo and Grok folder name: the words go, the record ends, the other conversation stays", async (want) => {
  const home = homeFor(want), data = join(home, ".murage");
  const server = await boot(home);
  const created = await api(server, "POST", "/api/bots", { name: "Long folder", modelSelection: { instanceId: "claude", model: "claude-sonnet-5" }, requireAvailableModel: true });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  const bot = created.body.bot as { id: string; threadId: string };
  const doomed = (await api(server, "POST", `/api/bots/${bot.id}/tasks`, {})).body.task.threadId as string;
  const desk = (thread: string) => join(data, "workspaces", bot.id, "threads", thread);
  mkdirSync(desk(doomed), { recursive: true });
  mkdirSync(desk(bot.threadId), { recursive: true });
  expect(rustUrlEncode(desk(doomed))).toHaveLength(want);
  const chat = (engine: string, thread: string) => join(home, engine, "sessions", fuigoSessionKey(desk(thread)), `s-${thread}`, "chat_history.jsonl");
  for (const engine of [".fuigo", ".grok"]) { touch(chat(engine, doomed), row({ text: MARKER })); touch(chat(engine, bot.threadId), row({ text: "kept" })); }

  const deleted = await api(server, "DELETE", `/api/bots/${bot.id}/tasks/${doomed}?nextThreadId=${bot.threadId}`);
  expect(deleted.status, JSON.stringify(deleted.body)).toBe(200);
  for (const engine of [".fuigo", ".grok"]) {
    expect(existsSync(chat(engine, doomed)), `${engine} still holds the deleted conversation: ${server.stderr().slice(-600)}`).toBe(false);
    expect(readFileSync(chat(engine, bot.threadId), "utf8")).toContain("kept");
  }
  expect(deleted.body.failed).toBeUndefined();
  expect(pending(data)).toEqual([]);
}, 120_000);

it("Delete chat when Claude Code cut the project name at 200 characters and another folder shares it: the answer tells the owner, and theirs stays", async () => {
  const home = homeFor(255), data = join(home, ".murage");
  const server = await boot(home);
  const created = await api(server, "POST", "/api/bots", { name: "Cut name", modelSelection: { instanceId: "claude", model: "claude-sonnet-5" }, requireAvailableModel: true });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  const bot = created.body.bot as { id: string; threadId: string };
  const doomed = (await api(server, "POST", `/api/bots/${bot.id}/tasks`, {})).body.task.threadId as string;
  const desk = join(data, "workspaces", bot.id, "threads", doomed);
  mkdirSync(desk, { recursive: true });
  const name = desk.replace(/[^a-zA-Z0-9]/g, "-");
  expect(name.length).toBeGreaterThan(200);
  const project = join(home, ".claude", "projects", `${name.slice(0, 200)}-1a2b3c`);
  const theirs = row({ type: "user", cwd: "/somebody/elses/folder", message: THEIRS });
  touch(join(project, "ours.jsonl"), row({ type: "user", cwd: desk, message: MARKER }));
  touch(join(project, "foreign.jsonl"), theirs);
  const deleted = await api(server, "DELETE", `/api/bots/${bot.id}/tasks/${doomed}?nextThreadId=${bot.threadId}`);
  expect(deleted.status, JSON.stringify(deleted.body)).toBe(200);
  expect(deleted.body.leftovers).toContainEqual({ what: "Claude Code's history of this conversation", where: "Claude Code's project history, filed under a name another folder shares" });
  expect(existsSync(join(project, "ours.jsonl"))).toBe(false);
  expect(readFileSync(join(project, "foreign.jsonl"), "utf8")).toBe(theirs);
}, 120_000);
