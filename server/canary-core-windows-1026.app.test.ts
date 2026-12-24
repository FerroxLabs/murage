// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// E11 (2)/M09 witness, memory core on (MAIN-RULING :19822 (3) on QUESTION :19574; owners: label + gates = q1026-testcleanup, chat windows =
// q1026-capture). With MURAGE_MEMCORE=1 the owner's lines are indexed for recall in the core file (memcore/chat-windows.ts), the core's
// background learning path; a canary test line is stored memory-off, so it is never in a window. Entered through the real owner send on a
// booted server. CW0 is the guard: the plain lines before and after it are indexed, so the canary line was looked at by a later tick.
import { existsSync } from "node:fs";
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
/** Every message id the core file's windows of this chat hold ([] when the file or table is not there yet). */
function indexedIds(): string[] {
  const file = join(fixture.info.dataDir, "memcore.db");
  if (!existsSync(file)) return [];
  const db = new DatabaseSync(file, { readOnly: true });
  try { return db.prepare("SELECT ids FROM win WHERE thread=?").all(bot.threadId).flatMap(row => JSON.parse(String(row.ids)) as string[]); }
  catch { return []; }
  finally { db.close(); }
}
/** One owner line; waits for the bot to be idle again and answers the stored id of the owner row. */
async function say(text: string): Promise<string> {
  expect((await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text })).status).toBe(202);
  await expect.poll(async () => !(await api("GET", "/api/bots?messages=0")).body.bots.find((b: any) => b.id === bot.id)?.busy, { timeout: 60000 }).toBe(true);
  const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true });
  try { return String(db.prepare("SELECT id FROM messages WHERE thread_id=? AND role='user' AND text=?").get(bot.threadId, text)!.id); } finally { db.close(); }
}

beforeAll(async () => {
  fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: "process.env.MURAGE_MEMCORE = '1';" });
  desktop = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await api("GET", "/api/desktop-secret", undefined, {})).body.secret };
  const instances = (await api("GET", "/api/instances")).body.instances, model = instances.find((x: any) => x.instanceId === "verification").models.options[0].id;
  bot = (await api("POST", "/api/bots", { name: "Canary core fixture", modelSelection: { instanceId: "verification", model } })).body.bot;
  expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false, autoReview: "off" })).status).toBe(200);
}, 120000);

afterAll(async () => { await fixture?.close(); });

it("CW0 + CW1 with the core on, the plain lines are indexed and the canary test line between them is not", async () => {
  const before = await say("Cw0 fixture line the hamster is called Biscuit");
  const canary = await say(`${PREFIX}Cw1 fixture line remember that the goat is called Clover`);
  const after = await say("Cw2 fixture line the tortoise is called Sheldon");
  await expect.poll(() => [before, after].every(id => indexedIds().includes(id)), { timeout: 30000 }).toBe(true);
  expect(indexedIds().includes(canary), "the canary test line is in no recall window").toBe(false);
}, 180000);
