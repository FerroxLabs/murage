// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// E11 (2)/M09 witness (MAIN-RULING :19822 (3); ASTRA :20137 + :20288 High; owners: label + gates = q1026-testcleanup, M09 canary run = q1026-logsweep1209).
// CE2: the owner-edit watch (store.ts appendMessage -> observeOwnerSignals -> memory/outcomes.ts observeOwnerMessage -> captureOwnerEdit) on a
// booted server through the real owner send (POST /api/bots/:id/messages): the fake engine answers a scripted draft, the owner sends a canary
// line that edits it, then the same edit said plainly. The plain edit is kept (the guard that the watch ran past the canary line); the canary
// edit keeps no feedback row.
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";

// written out, not imported: the witness runs unchanged on the pre-fix sha
const PREFIX = "CANARY TEST (automated, not Sean): ";
const DRAFT = "Hi Dana, hope you are well. We would love to schedule a quick call this week to go over the proposal and next steps for your team.";
const instrumentation = `process.env.FAKE_CLAUDE_REPLIES=${JSON.stringify(JSON.stringify([DRAFT, "Noted.", "Noted."]))};`;
let fixture: VerificationServer, desktop: Record<string, string>, bot: { id: string; threadId: string };

async function api(method: string, path: string, body?: unknown, headers: Record<string, string> = desktop): Promise<{ status: number; body: any }> {
  const response = await fetch(fixture.info.url + path, { method, headers: { ...headers, "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const text = await response.text();
  try { return { status: response.status, body: JSON.parse(text) }; } catch { return { status: response.status, body: text }; }
}
function withDb<T>(fn: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true });
  try { db.exec("PRAGMA busy_timeout=10000"); return fn(db); } finally { db.close(); }
}
const ownerRows = () => withDb(db => db.prepare("SELECT id, json FROM messages WHERE thread_id=? AND role='user' ORDER BY rowid").all(bot.threadId) as { id: string; json: string }[]);
const replyCount = () => withDb(db => Number((db.prepare("SELECT count(*) AS n FROM messages WHERE thread_id=? AND role='bot' AND kind='text' AND json_extract(json,'$.turnTerminal')").get(bot.threadId) as { n: number }).n));
const editsOf = (messageId: string) => withDb(db => Number((db.prepare("SELECT count(*) AS n FROM memory_feedback WHERE message_id=? AND target_action LIKE 'edit:%'").get(messageId) as { n: number }).n));

/** Sends one owner line, waits for its reply and an idle bot, and answers the owner row's id. */
async function ownerTurn(text: string): Promise<string> {
  const replies = replyCount();
  expect((await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text })).status).toBe(202);
  await expect.poll(replyCount, { timeout: 60000 }).toBeGreaterThan(replies);
  await expect.poll(async () => !(await api("GET", "/api/bots?messages=0")).body.bots.find((b: any) => b.id === bot.id)?.busy, { timeout: 30000 }).toBe(true);
  return ownerRows().find(row => JSON.parse(row.json).text === text)!.id;
}

beforeAll(async () => {
  fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: instrumentation });
  desktop = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await api("GET", "/api/desktop-secret", undefined, {})).body.secret };
  const instances = (await api("GET", "/api/instances")).body.instances, model = instances.find((x: any) => x.instanceId === "verification").models.options[0].id;
  bot = (await api("POST", "/api/bots", { name: "Canary edit fixture", modelSelection: { instanceId: "verification", model } })).body.bot;
  expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false, autoReview: "off" })).status).toBe(200);
}, 120000);

afterAll(async () => { await fixture?.close(); });

it("CE2 a canary line that edits the bot's draft (real owner send) keeps no feedback row; the plain edit after it is kept", async () => {
  await ownerTurn("hello there, please draft a note to Dana");
  const draftShown = withDb(db => db.prepare("SELECT count(*) AS n FROM messages WHERE thread_id=? AND role='bot' AND json LIKE ?").get(bot.threadId, "%schedule a quick call%") as { n: number }).n;
  expect(draftShown, "the fake engine answered the scripted draft").toBe(1);
  const canary = await ownerTurn(`${PREFIX}Hi Dana, hope you are well. Can we talk this week about the proposal and next steps for your team?`);
  const plain = await ownerTurn("Hi Dana, hope you are well. Could we meet this week about the proposal and next steps for your team?");
  await expect.poll(() => editsOf(plain), { timeout: 20000, message: "the plain edit is kept (the watch is reached on this path)" }).toBe(1);
  expect(editsOf(canary), "no feedback row for the canary test line").toBe(0);
}, 240000);
