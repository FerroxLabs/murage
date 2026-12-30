// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// A booted server with the fixture engine, whose turns a test holds and ends, for what the owner is told about a message or a Stop.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, expect } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../../scripts/control-murage.ts";
import { withTurnSecrets } from "./fixture-dump.ts";

export let fixture: VerificationServer, headers: Record<string, string>;
export const signIn = async () => {
  const { secret } = await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string };
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": secret };
};
export async function api(method: string, path: string, body?: unknown) {
  const response = await fetch(fixture.info.url + path, { method, headers: { ...headers, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: response.status, body: await response.json().catch(() => null) as any };
}
export async function newBot(name: string) {
  const model = (await api("GET", "/api/instances")).body.instances.find((i: any) => i.instanceId === "verification").models.options[0].id;
  const made = await api("POST", "/api/bots", { name, modelSelection: { instanceId: "verification", model } });
  expect(made.status).toBe(201);
  expect((await api("PATCH", `/api/bots/${made.body.bot.id}`, { computer: "off", browser: false, composio: false, autoReview: "off" })).status).toBe(200);
  return made.body.bot as { id: string; threadId: string };
}
/** The engine turn that was started with these words. */
function turnOf(words: string): any {
  try { const line = readFileSync(fixture.fixtureDumpLogPath, "utf8").trim().split("\n").findLast(l => l.includes(words)); return line && withTurnSecrets(JSON.parse(line)); } catch { return undefined; }
}
export async function started(words: string) {
  await expect.poll(() => Boolean(turnOf(words)), { timeout: 30_000 }).toBe(true);
  return turnOf(words);
}
export const finish = (turn: any) => writeFileSync(join(fixture.fixtureFinishGateDir, String(turn.pid)), "finish");
export const idle = (botId: string) => expect.poll(async () => (await api("GET", "/api/bots?messages=0")).body.bots.find((b: any) => b.id === botId)?.busy === true, { timeout: 30_000 }).toBe(false);
export const send = (bot: { id: string; threadId: string }, text: string, extra: Record<string, unknown> = {}) => api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text, ...extra });
export const sends = (threadId: string) => {
  const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true, timeout: 15_000 });
  try { return db.prepare("SELECT send_id, status FROM owner_sends WHERE thread_id=? ORDER BY seq").all(threadId).map(row => ({ ...row })) as Array<{ send_id: string; status: string }>; } finally { db.close(); }
};
export const lines = async (threadId: string) => (await api("GET", `/api/threads/${threadId}/messages?limit=200`)).body.messages as any[];
export async function room(name: string, botId: string, project = false) {
  const made = await api("POST", "/api/groups", { name, memberIds: [botId], setup: { bulletin: "", defaultResponder: { kind: "member", botId } }, ...(project ? { channelProject: { goal: name } } : {}) });
  expect(made.status, JSON.stringify(made.body)).toBe(201);
  return made.body.group as { id: string; threadId: string };
}

/** One server per test file. `instrumentation` runs in it before it starts. */
export function registerTurnTruthFixture(instrumentation = ""): void {
  beforeAll(async () => {
    fixture = await launchVerificationServer(process.env, undefined, { dumpLog: true, instrumentationSource: `process.env.FAKE_CLAUDE_DUMP_EACH_TURN='1';${instrumentation}` });
    await signIn();
  }, 120_000);
  afterAll(async () => { await fixture?.close(); });
}
