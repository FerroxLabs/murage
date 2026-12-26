// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// A retained Claude process serves the next turn. The booted server, the real decision engine, the real driver and its
// broker; only the CLI is a fake. Every turn asks about one file call inside the bot's own folder.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { launchVerificationServer, runControlMurage, type VerificationServer } from "../../scripts/control-murage.ts";
import { raiseLevel } from "../testing/raise-level.ts";

let fixture: VerificationServer;
let headers: Record<string, string>;
let cwd: string;

async function api(method: string, path: string, body?: unknown): Promise<any> {
  const response = await fetch(fixture.info.url + path, {
    method, headers: { ...headers, "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const result = await response.json();
  expect(response.ok, JSON.stringify(result)).toBe(true);
  return result;
}

beforeAll(async () => {
  fixture = await launchVerificationServer(process.env, undefined, { env: { FAKE_CLAUDE_DUMP_EACH_TURN: "1" }, instrumentationSource: `
    const fs = await import('node:fs'); const path = await import('node:path');
    const root = path.join(process.env.MURAGE_DATA_DIR, 'fixture-repo');
    fs.mkdirSync(root, { recursive: true });
    process.env.FAKE_CLAUDE_PERM_TOOL_FILE = path.join(root, 'tool.txt');
    process.env.FAKE_CLAUDE_PERM_INPUT_FILE = path.join(root, 'input.json');
  ` });
  const proof = await (await fetch(fixture.info.url + "/api/desktop-secret")).json() as { secret: string };
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
  cwd = join(fixture.info.dataDir, "fixture-repo");
  mkdirSync(cwd, { recursive: true });
  writeFileSync(join(cwd, "notes.md"), "plain notes\n");
}, 120_000);
afterAll(async () => { await fixture?.close(); });

const script = ["#!/bin/sh", ["rm", "-rf", "~/"].join(" "), ""].join("\n");
const calls: Array<[string, string, Record<string, unknown>]> = [
  ["read", "Read", { file_path: "notes.md" }],
  ["search", "Grep", { pattern: "plain" }],
  ["write", "Write", { file_path: "a.md", content: "hello\n" }],
  ["edit", "Edit", { file_path: "notes.md", old_string: "plain", new_string: "short" }],
  ["write a script", "Write", { file_path: "clean.sh", content: script }],
  ["edit a script", "Edit", { file_path: "notes.md", old_string: "plain", new_string: script }],
];

async function turn(bot: { id: string; threadId: string }, tool: string, input: Record<string, unknown>) {
  writeFileSync(join(cwd, "tool.txt"), tool);
  writeFileSync(join(cwd, "input.json"), JSON.stringify(typeof input.file_path === "string" ? { ...input, file_path: join(cwd, input.file_path) } : input));
  const before = (await api("GET", `/api/threads/${bot.threadId}/messages?limit=100`)).messages.length;
  await api("POST", `/api/bots/${bot.id}/messages`, { text: "__fixture_permission_tool__", threadId: bot.threadId });
  const waited = await runControlMurage(["wait", "--bot", bot.id, "--timeout", "10", "--url", fixture.info.url]) as { status?: string };
  const fresh = (await api("GET", `/api/threads/${bot.threadId}/messages?limit=100`)).messages.slice(before) as any[];
  return {
    status: waited.status,
    allowed: JSON.stringify(fresh).includes("permission: allowed"),
    cards: fresh.filter(message => message.card?.requestId).length,
    pid: (JSON.parse(readFileSync(fixture.fixtureDumpPath, "utf8")) as { pid: number }).pid,
  };
}

for (const [name, tool, input] of calls) {
  it(`No limits, second turn on the same process: ${name} in the bot's folder runs`, async () => {
    const { bot } = await api("POST", "/api/bots", { name, modelSelection: { instanceId: "verification", model: "sonnet" } });
    await api("PATCH", `/api/bots/${bot.id}`, { cwd, computer: "off", browser: false, composio: false, autoReview: "off" });
    await raiseLevel(async (method, path, body) => ({ status: 200, body: await api(method, path, body) }), bot.id,
      { autoApprove: true, fullAccess: true, noLimits: true, acknowledgeNoLimits: true, acknowledgeLocalAuto: true });
    try {
      const first = await turn(bot, tool, input);
      expect(first).toMatchObject({ status: "settled", allowed: true, cards: 0 });
      const second = await turn(bot, tool, input);
      // Windows closes Claude when a turn ends (KEPTWIN-1028), so the second turn has a new process there
      expect(second).toEqual(process.platform === "win32" ? { ...first, pid: second.pid } : first);
    } finally {
      await api("POST", `/api/bots/${bot.id}/interrupt`, { threadId: bot.threadId });
    }
  }, 60_000);
}
