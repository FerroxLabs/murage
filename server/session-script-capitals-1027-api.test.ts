// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// At Auto a script a bot wrote itself runs without a card. On a Mac, in a folder with capitals (/Users/...), each run of it asks, as in
// 1.0.26. Booted server, a real chat turn: the engine's Write arrives as its own
// tool call, then the engine asks for the command on the turn's permission tool. The engine is a stand-in and runs nothing.
import { existsSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { removeTempDirSync } from "./testing/cleanup.ts";

let fixture: VerificationServer, headers: Record<string, string>, model: string, dir: string;
const api = async (method: string, path: string, body?: unknown) => {
  const res = await fetch(fixture.info.url + path, { method, headers: { ...headers, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: res.status, body: await res.json() as any };
};
beforeAll(async () => {
  dir = realpathSync.native(mkdtempSync("/tmp/Murage-Capitals-"));
  // set inside the server's own process: the stand-in engine inherits these, a caller's environment is not handed on
  fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource:
    `Object.assign(process.env, ${JSON.stringify({ FAKE_CLAUDE_PERM_STEPS_FILE: join(dir, "steps.json"), FAKE_CLAUDE_PERM_STEPS_OUT: join(dir, "out.jsonl") })});` });
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await api("GET", "/api/desktop-secret")).body.secret };
  model = (await api("GET", "/api/instances")).body.instances.find((i: any) => i.instanceId === "verification").models.options[0].id;
}, 120_000);
afterAll(async () => { await fixture?.close(); if (dir) removeTempDirSync(dir); });

/** One Auto turn: the bot writes `name`, then asks to run it. Returns what the server decided. */
async function writesThenRuns(name: string, text: string, write = true) {
  const bot = (await api("POST", "/api/bots", { name: `Capitals ${name}`, modelSelection: { instanceId: "verification", model } })).body.bot;
  expect((await api("PATCH", `/api/bots/${bot.id}`, { autoApprove: true, autoReview: "off", acknowledgeLocalAuto: true })).status, "setup: Auto").toBe(200);
  const file = join(dir, name);
  writeFileSync(file, text);
  writeFileSync(join(dir, "steps.json"), JSON.stringify({ messages: [
    ...(write ? [[{ tool: "Write", input: { file_path: file, content: text } }]] : []),
    [{ tool: "Bash", input: { command: `bash ${file}` }, ask: true }],
  ] }));
  expect((await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: `__fixture_permission_tool__ ${name}` })).status).toBe(202);
  const decided = async () => ((await api("GET", "/api/decisions?limit=500")).body.decisions as any[])
    .filter(row => row.botId === bot.id && (row.decision === "auto-approved" || row.decision === "card-shown")).map(row => row.decision);
  await expect.poll(decided, { timeout: 30_000 }).toHaveLength(1);
  const asked = ((await api("GET", "/api/decisions?limit=500")).body.decisions as any[]).find(row => row.botId === bot.id && row.tool === "Bash");
  return `${asked.decision}:${asked.source}`;
}

it.skipIf(process.platform === "win32")("at Auto a script the bot wrote runs without a card; a Mac asks in a folder with capitals, as in 1.0.26", async () => {
  const decided = await writesThenRuns("Job.sh", "echo hi\n");
  if (process.platform === "darwin") return expect(decided).toBe("card-shown:no-grant");
  expect(decided).toBe("auto-approved:auto-mode");
  await expect.poll(() => existsSync(join(dir, "out.jsonl")) ? readFileSync(join(dir, "out.jsonl"), "utf8") : "", { timeout: 10_000 }).toContain('"allowed"');
}, 60_000);
it.skipIf(process.platform === "win32")("a script it did not write, or one that deletes the home folder, still asks", async () => {
  expect(await writesThenRuns("Found.sh", "echo hi\n", false)).toBe("card-shown:no-grant");
  expect(await writesThenRuns("Clean.sh", "rm -rf ~\n")).toBe("card-shown:no-grant");
}, 90_000);
