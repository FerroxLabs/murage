// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// What the engine is handed: on the owner's turns, in the bot's own chat and in a project, at every level, the bot is told to run a command
// itself instead of asking the owner to type it. A guest's project turn is told nothing new. Real server, isolated fake Claude CLI.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { MCP_ACCESS_FILE } from "./mcp-access.ts";
import { raiseLevel } from "./testing/raise-level.ts";

const LINE = "run it yourself and report what came back, instead of asking the owner to type it into a terminal. Approvals still apply, and sign-ins stay with the owner.";
let fixture: VerificationServer, desktop: Record<string, string>, model: string;
async function api(method: string, path: string, body?: unknown, headers = desktop) {
  const response = await fetch(fixture.info.url + path, { method, headers: { ...headers, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  const answer = { status: response.status, body: await response.json() as any };
  expect(answer.status, `${method} ${path} ${JSON.stringify(answer.body).slice(0, 300)}`).toBeLessThan(300);
  return answer;
}
/** The system prompt of the turn that carried `words`. */
async function handed(words: string): Promise<string> {
  const turn = () => existsSync(fixture.fixtureDumpLogPath) ? readFileSync(fixture.fixtureDumpLogPath, "utf8").trimEnd().split("\n").map(line => JSON.parse(line))
    .find(row => JSON.stringify(row.prompt).includes(words)) : undefined;
  await expect.poll(() => typeof turn()?.systemPrompt, { timeout: 30_000 }).toBe("string");
  return turn().systemPrompt;
}
async function bot(name: string) {
  const { id, threadId } = (await api("POST", "/api/bots", { name, modelSelection: { instanceId: "verification", model } })).body.bot;
  await api("PATCH", "/api/bots/" + id, { computer: "off", browser: false, composio: false, autoReview: "off" });
  return { id, threadId } as { id: string; threadId: string };
}
const project = async (name: string, lead: string) => (await api("POST", "/api/groups", { name, memberIds: [lead], channelProject: { goal: name },
  setup: { bulletin: "", defaultResponder: { kind: "member", botId: lead } } })).body.group as { id: string };

beforeAll(async () => {
  fixture = await launchVerificationServer(process.env, undefined, { dumpLog: true, env: { FAKE_CLAUDE_DUMP_EACH_TURN: "1" } });
  desktop = {};
  desktop = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await api("GET", "/api/desktop-secret")).body.secret };
  model = (await api("GET", "/api/instances")).body.instances.find((row: any) => row.instanceId === "verification").models.options[0].id;
}, 120_000);
afterAll(async () => { await fixture?.close(); });

it.each([["ask", {}], ["auto", { autoApprove: true }], ["full", { fullAccess: true, acknowledgeFullAccess: true }]] as const)("the owner's own chat and project at %s", async (level, body) => {
  const { id, threadId } = await bot("Runner " + level);
  if (level === "auto") await api("PATCH", "/api/bots/" + id, body);
  if (level === "full") expect((await raiseLevel(async (method, path, value) => await api(method, path, value), id, body)).status).toBe(200);
  await api("POST", `/api/bots/${id}/messages`, { text: `own chat ${level}`, threadId });
  expect(await handed(`own chat ${level}`)).toContain(LINE);
  await api("POST", `/api/groups/${(await project("Project " + level, id)).id}/messages`, { text: `project ${level}` });
  const prompt = await handed(`project ${level}`);
  expect(prompt).toContain(LINE);
  expect(prompt).toContain("A refusal is a decision, not an obstacle: stop, say what was refused and why you needed it, and never route around it with another tool, another account, or a shell command.");
}, 120_000);

it("a guest's project turn is told nothing new", async () => {
  const { id } = await project("Guest project", (await bot("Host")).id);
  const key = readFileSync(join(fixture.info.dataDir, MCP_ACCESS_FILE), "utf8").trim();
  await api("POST", `/api/groups/${id}/messages`, { text: "guest words" }, { "x-test-bare-loopback": "1", authorization: `Bearer ${key}` });
  expect(await handed("guest words")).not.toMatch(/run it yourself|into a terminal/);
}, 90_000);
