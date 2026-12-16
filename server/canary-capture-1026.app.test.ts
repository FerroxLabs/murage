// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// E11 (2)/M09 witness (MAIN-RULING :19822 (3) on QUESTION :19574; owners: label + gates = q1026-testcleanup, M09 canary run = q1026-logsweep1209).
// Paths (c) background extraction and (d) CLI/ACP learning both learn only from captured sources (capture.ts captureMessage; the CLI engine is
// the extractor that reads them, drivers/cli-memory-learning.ts extractMemory). A canary test turn's rows are stored memory-off, so none of
// them ever becomes a source: the owner's prefixed line and the bot's reply under it. Entered through the real owner send on a booted server
// with the fake engine replying. CC0 is the guard: a plain owner turn in the same conversation is captured. CF1: the owner-feedback watch
// (message-db.ts feedback observer -> memory/feedback.ts detectFeedback, which forms bot lessons) records nothing for a canary correction,
// while a plain correction said after it is recorded (the guard that the watch ran past the canary line).
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";

// written out, not imported: the witness runs unchanged on the pre-fix sha
const PREFIX = "CANARY TEST (automated, not Sean): ";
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
type Row = { id: string; role: string; kind: string; json: any };
const rows = (): Row[] => withDb(db => db.prepare("SELECT id, role, kind, json FROM messages WHERE thread_id=? ORDER BY rowid").all(bot.threadId)
  .map(row => ({ id: String(row.id), role: String(row.role), kind: String(row.kind), json: JSON.parse(String(row.json)) })));
const sourceOf = (id: string) => withDb(db => db.prepare("SELECT id FROM memory_sources WHERE id=?").get(`message:${bot.threadId}:${id}`)?.id ?? null);

/** Sends one owner line, waits for the reply to settle, and answers the owner row and the bot rows written after it. */
async function ownerTurn(text: string): Promise<{ owner: Row; replies: Row[] }> {
  const seen = new Set(rows().map(row => row.id));
  expect((await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text })).status).toBe(202);
  await expect.poll(() => rows().some(row => !seen.has(row.id) && row.role === "bot" && row.kind === "text" && row.json.turnTerminal), { timeout: 60000 }).toBe(true);
  await expect.poll(async () => !(await api("GET", "/api/bots?messages=0")).body.bots.find((b: any) => b.id === bot.id)?.busy, { timeout: 30000 }).toBe(true);
  const fresh = rows().filter(row => !seen.has(row.id));
  return { owner: fresh.find(row => row.role === "user")!, replies: fresh.filter(row => row.role === "bot" && row.json.turnId) };
}

beforeAll(async () => {
  fixture = await launchVerificationServer(process.env, undefined, {});
  desktop = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await api("GET", "/api/desktop-secret", undefined, {})).body.secret };
  const instances = (await api("GET", "/api/instances")).body.instances, model = instances.find((x: any) => x.instanceId === "verification").models.options[0].id;
  bot = (await api("POST", "/api/bots", { name: "Canary capture fixture", modelSelection: { instanceId: "verification", model } })).body.bot;
  expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false, autoReview: "off" })).status).toBe(200);
}, 120000);

afterAll(async () => { await fixture?.close(); });

it("CC0 guard: a plain owner turn is captured (owner line and the bot's closing reply)", async () => {
  const { owner, replies } = await ownerTurn("Cc0 fixture line the dog is called Rex");
  await expect.poll(() => sourceOf(owner.id), { timeout: 20000 }).toBe(`message:${bot.threadId}:${owner.id}`);
  const closing = replies.find(row => row.kind === "text" && row.json.turnTerminal)!;
  await expect.poll(() => sourceOf(closing.id), { timeout: 20000 }).toBe(`message:${bot.threadId}:${closing.id}`);
}, 120000);

it("CC1 a canary test turn leaves no memory source: the owner line and every bot row of its turn are memory-off", async () => {
  const { owner, replies } = await ownerTurn(`${PREFIX}Cc1 fixture line remember that the cat is called Pepper`);
  expect(replies.length, "the bot replied").toBeGreaterThan(0);
  // capture runs inside the row's own write (message-db.ts writeMessage), so a source would already be there
  expect([owner, ...replies].map(row => [row.role, row.kind, sourceOf(row.id), row.json.memoryOff === true]), "no row of the test turn is a memory source, all are memory-off")
    .toEqual([owner, ...replies].map(row => [row.role, row.kind, null, true]));
}, 120000);

const feedbackFor = (messageId: string) => withDb(db => db.prepare("SELECT count(*) AS n FROM memory_feedback WHERE thread_id=? AND message_id=?").get(bot.threadId, messageId) as { n: number }).n;
it("CF1 a canary test correction teaches the bot nothing; a plain correction after it is recorded", async () => {
  const canary = (await ownerTurn(`${PREFIX}That is wrong, stop doing bullet points in your replies.`)).owner;
  const plain = (await ownerTurn("That is wrong, stop doing numbered lists in your replies.")).owner;
  await expect.poll(() => feedbackFor(plain.id), { timeout: 30000 }).toBe(1);
  expect(feedbackFor(canary.id), "no feedback row for the canary test line").toBe(0);
}, 180000);
