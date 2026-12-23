// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// q1026-rulesfresh (MAIN-RULING r235): the owner edits House Rules, a bot's description, a room's instructions or a project's instructions
// while a chat is open, and the next turn of that same chat is sent the new text. A real server and its real routes; the fake Claude CLI
// keeps a session's first system prompt on --resume, as the real one does (FAKE_CLAUDE_PROMPT_RECORD). Invented text, loopback only.
import { existsSync, readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";

let fixture: VerificationServer, headers: Record<string, string>, bot: any, sequence = 0;
const api = async (method: string, path: string, body?: unknown) => {
  const response = await fetch(`${fixture.info.url}${path}`, { method, headers: { "content-type": "application/json", ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const answer = await response.json() as any;
  expect(response.status, `${method} ${path}: ${JSON.stringify(answer)}`).toBeLessThan(300);
  return answer;
};
const dumped = () => { try { return existsSync(fixture.fixtureDumpPath) ? JSON.parse(readFileSync(fixture.fixtureDumpPath, "utf8")) : null; } catch { return null; } };
/** One owner message; the system text the model is sent for it, on a session that `resumed` says is the one from before. */
async function turn(path: string, extra: object, resumed: boolean): Promise<string> {
  const tag = `RULESFRESH_${++sequence}`;
  await api("POST", path, { ...extra, text: `Please answer briefly. ${tag}` });
  let dump: any;
  await expect.poll(() => { dump = dumped(); return JSON.stringify(dump?.prompt ?? null).includes(tag); }, { timeout: 20_000 }).toBe(true);
  await expect.poll(async () => { const s = await api("GET", "/api/bots?messages=0"); return !s.bots.some((b: any) => b.busy) && !s.groups.some((g: any) => g.busyBotId || g.working); }, { timeout: 20_000 }).toBe(true);
  expect(dump.argv.includes("--resume"), "the same engine session goes on").toBe(resumed);
  return dump.systemPrompt;
}

describe.skipIf(process.platform === "win32")("an edit in an open chat reaches its next turn", () => {
  beforeAll(async () => {
    fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: "process.env.FAKE_CLAUDE_DUMP_EACH_TURN='1';process.env.FAKE_CLAUDE_PROMPT_RECORD=process.env.MURAGE_DATA_DIR+'/tmp/fake-claude-record';" });
    const { secret } = await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string };
    headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": secret };
    const model = (await api("GET", "/api/instances")).instances.find((engine: any) => engine.instanceId === "verification").models.options[0].id;
    bot = (await api("POST", "/api/bots", { name: "Moss", modelSelection: { instanceId: "verification", model } })).bot;
    await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false, description: "Keeps the garden notes." });
  }, 60_000);
  afterAll(() => fixture?.close());

  it("RF-API-CHAT House Rules and the bot's description, in a one-to-one chat", async () => {
    const chat = (resumed: boolean) => turn(`/api/bots/${bot.id}/messages`, { threadId: bot.threadId }, resumed);
    await api("PUT", "/api/house-rules", { text: "House rule one: say Wren.", enabled: true });
    expect(await chat(false)).toContain("House rule one: say Wren.");
    await api("PUT", "/api/house-rules", { text: "House rule two: say Heron.", enabled: true });
    const second = await chat(true);
    expect(second).toContain("House rule two: say Heron.");
    expect(second).not.toContain("say Wren");
    await api("PATCH", `/api/bots/${bot.id}`, { description: "Keeps the harbour log." });
    expect(await chat(true)).toContain("About: Keeps the harbour log.");
  }, 90_000);

  it("RF-API-ROOM a room's instructions", async () => {
    const room = (await api("POST", "/api/groups", { name: "Reeds", memberIds: [bot.id], setup: { bulletin: "Room rule one: count in dozens.", defaultResponder: { kind: "member", botId: bot.id } } })).group;
    const say = (resumed: boolean) => turn(`/api/groups/${room.id}/messages`, {}, resumed);
    expect(await say(false)).toContain("Room rule one: count in dozens.");
    await api("PATCH", `/api/groups/${room.id}`, { bulletin: "Room rule two: count in scores." });
    const next = await say(true);
    expect(next).toContain("Room rule two: count in scores.");
    expect(next).not.toContain("count in dozens");
  }, 90_000);

  it("RF-API-PROJECT a project's instructions, changed and then removed", async () => {
    const project = (await api("POST", "/api/groups", { name: "Harbour night", memberIds: [bot.id], channelProject: { goal: "Plan the night" } })).group;
    await api("PATCH", `/api/groups/${project.id}/setup`, { action: "complete", cwd: null, bulletin: "Project rule one: price in kroner.", defaultResponder: { kind: "member", botId: bot.id } });
    const say = (resumed: boolean) => turn(`/api/groups/${project.id}/messages`, {}, resumed);
    const brief = async () => (await api("GET", `/api/groups/${project.id}/project`)).brief.version as number;
    expect(await say(false)).toContain("Project rule one: price in kroner.");
    await api("PATCH", `/api/groups/${project.id}/project/brief`, { expectedVersion: await brief(), rules: "Project rule two: price in francs." });
    const next = await say(true);
    expect(next).toContain("Project rule two: price in francs.");
    expect(next).not.toContain("kroner");
    await api("PATCH", `/api/groups/${project.id}/project/brief`, { expectedVersion: await brief(), rules: "" });
    expect(await say(true)).not.toContain("Project rule");
  }, 120_000);
});
