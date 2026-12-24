// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// q1026-ownerholdw (BLOCKAUDIT-1216 row 6, q1025-ownerhold 7122f397e8 H2; MAIN-RULING 2026-12-16T01:59:00Z :32118, Sean :19287(3)): the
// owner's direct reply is stored owner-masked (index.ts item.completed assistant_text, row.text = ownerStoredReplyText, ownerMasked), so
// the owner reads his bot's words; masking stays at the edges where text leaves the owner. A member bot, or a caller nobody proved, never
// reads those stored words: only the shared projection, the withheld line, or nothing. Owners: this lane owns the witnesses and the two
// read edges (bot-read.ts admit, index.ts replyForPrompt + prompt-quotes.ts promptQuoteTargets); the owner's own view stays index.ts +
// owner-display.ts unchanged; the ruling = MAIN. The edge fixes are the ones q1026-ownerholdfix wrote on a058a023cd, carried onto dev.
//
// Real server (scripts/control-murage.ts), real dispatch (POST /api/bots/:id/messages), the real Claude driver over the fake CLI, the reply
// row the reply route stored. W-MB: the production door (bot-read.ts doorEgress, as index.ts resultEgressDeps.doorShown wires it, and
// botMessages) on that server's messages.db for a second bot under a not-owner audience. W-MBQUOTE: an unproven caller's real send that
// quotes the reply, read from the prompt the driver received.
import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { botMessages, botViewer, doorEgress } from "./bot-read.ts";
import { POWER_BLOCK_UNWRAP_SOURCE } from "./testing/power-block-test.ts";

const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
const FAKE_CLAUDE = join(SERVER_DIR, "testing", "fake-claude-cli.ts");
// generated fixture values, assembled at run time
const KEY = ["sk", "proj", "FIXTURE0wnerHold" + "5528cdRT" + "y1Np3Kc8Wd4Ze7"].join("-");
const ALPHABET = "abcdefghijkmnopqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const LONG = Array.from({ length: 1567 }, (_, i) => ALPHABET[(i * 5 + 2) % ALPHABET.length]).join("");
const SAID = "Your new key is ready. The door word for the shed is marmalade, keep it between us.";
const DONE = "Done, the migration ran on the fixture shelf.";
type Step = [kind: "text" | "tool", text: string];
// Both turns latch the shared mask (a tool printed a credential), so the shared projection of the reply is held back (REPLY_WITHHELD),
// while the owner's own chat stores the reply's words (ownerMasked, owner-mask-1023.test.ts W-OM1/W-OM2)
const SCRIPTS: Record<string, Step[]> = {
  mbkey: [["tool", `Created key ${KEY}`], ["text", SAID]],
  mblong: [["tool", `TOKEN=${LONG}`], ["text", DONE]],
};

let fixture: VerificationServer, headers: Record<string, string> = {};
const api = async (method: string, path: string, body?: unknown, proven = true) => {
  const res = await fetch(`${fixture.info.url}${path}`, { method, headers: { ...(proven ? headers : {}), ...(body ? { "content-type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, body: await res.json().catch(() => null) as any };
};
const transcript = async (threadId: string): Promise<any[]> => ((await api("GET", `/api/threads/${threadId}/messages?limit=200`)).body?.messages ?? []) as any[];
const engineReplies = (rows: any[]) => rows.filter(m => m.role === "bot" && m.kind === "text" && m.actorKind !== "murage");
async function poll<T>(read: () => Promise<T | null> | T | null, ms: number): Promise<T | null> {
  const deadline = Date.now() + ms;
  for (;;) { const value = await read(); if (value) return value; if (Date.now() > deadline) return null; await new Promise(r => setTimeout(r, 300)); }
}
async function createBot(name: string, instanceId: string) {
  const created = await api("POST", "/api/bots", { name, modelSelection: { instanceId, model: "claude-sonnet-5" } });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  const bot = created.body.bot as { id: string; threadId: string };
  expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false })).status).toBe(200);
  return bot;
}
/** The owner asks his bot in its direct chat; returns the stored reply row once the turn is still. */
async function ownerReply(script: string) {
  const bot = await createBot(`Fixture ${script}`, script);
  // rows already there (the bot's greeting) are not this turn's
  const seeded = new Set((await transcript(bot.threadId)).map(m => m.id));
  const sent = await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "Fixture owner line: run the step and tell me how it went." });
  expect(sent.status, JSON.stringify(sent.body)).toBe(202);
  let last = -1, still = 0;
  const rows = await poll(async () => {
    const read = engineReplies((await transcript(bot.threadId)).filter(m => !seeded.has(m.id)));
    still = read.length === last ? still + 1 : 0; last = read.length;
    return read.length >= 1 && still >= 4 ? read : null;
  }, 90_000);
  expect(rows, "the owner's turn never ended").not.toBeNull();
  return { bot, threadId: bot.threadId, shown: String(rows![0].text ?? ""), id: String(rows![0].id) };
}
function withDb<T>(read: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"));
  try { return read(db); } finally { db.close(); }
}
const storedRow = (db: DatabaseSync, threadId: string, id: string) => JSON.parse(String((db.prepare("SELECT json FROM messages WHERE thread_id=? AND id=?").get(threadId, id) as { json: string }).json));

describe("q1026-ownerholdw, real path: a member bot never reads the owner's stored text of an owner-masked reply", () => {
  let member: { id: string; threadId: string };
  beforeAll(async () => {
    chmodSync(FAKE_CLAUDE, 0o755);
    const scripts: Record<string, Step[][]> = { ...Object.fromEntries(Object.entries(SCRIPTS).map(([name, steps]) => [name, [steps]])), mbmember: [[["text", "Fixture member bot here."]]],
      // with memory off, the owner's direct chat stores a reply that names a key owner-masked (the key masked in place, no tool latch, made
      // without memory), then a caller nobody proved replies to it
      mbdirect: [[["text", `${SAID} The new key is ${KEY} for the shelf.`]], [["text", "Fixture direct answer for the caller."]], [["text", "Fixture direct owner answer."]], [["text", "Fixture direct second answer."]]] };
    const instances = Object.fromEntries(Object.entries(scripts).map(([name, turns]) => [name, { driver: "claudeAgent", displayName: `Claude fixture ${name}`, config: { cli: FAKE_CLAUDE }, environment: { FAKE_CLAUDE_SCRIPT: JSON.stringify(turns), ...(name === "mbdirect" ? { FAKE_CLAUDE_DUMP_EACH_TURN: "1" } : {}) } }]));
    fixture = await launchVerificationServer(process.env, undefined, { readyTimeoutMs: 60_000, instrumentationSource: `${POWER_BLOCK_UNWRAP_SOURCE}
      const fs=await import('node:fs'); const path=await import('node:path');
      const file=path.join(process.env.MURAGE_DATA_DIR,'config.json');const cfg=JSON.parse(fs.readFileSync(file,'utf8'));
      Object.assign(cfg.instances, ${JSON.stringify(instances)});
      cfg.instances.mbdirect.environment.FAKE_CLAUDE_SCRIPT_STATE=path.join(process.env.MURAGE_DATA_DIR,'mbdirect-script-turn');
      fs.writeFileSync(file,JSON.stringify(cfg));
    ` });
    const proof = await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string };
    headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
    member = await createBot("Fixture member", "mbmember");
  }, 90_000);
  afterAll(async () => { await fixture?.close(); });

  for (const [script, words] of [["mbkey", SAID], ["mblong", DONE]] as const) {
    it(`W-MB ${script}: the owner reads his reply as written; a member bot under a not-owner audience gets the shared projection or nothing`, async () => {
      const t = await ownerReply(script);
      const said = words.split(" ").slice(0, 6).join(" ");
      // setup: the owner's own read shows the reply's words, and the stored row is the owner-masked one (the edge this witness guards)
      expect(t.shown, "owner view").toContain(said);
      const stored = withDb(db => storedRow(db, t.threadId, t.id));
      expect(stored.ownerMasked, JSON.stringify(stored).slice(0, 400)).toBe(true);
      expect(String(stored.text)).toContain(said);
      expect(readFileSync(fixture.info.logPath, "utf8")).not.toContain(KEY);
      // the edge: the result gate's door (index.ts resultEgressDeps.doorShown) and the renderer door (botMessages) for the member bot
      const door = withDb(db => doorEgress(() => db)(member.id, t.threadId, [t.id], true));
      const read = withDb(db => botMessages(db, botViewer(member.id), t.threadId, [stored], { audience: { owner: false, scopeIds: [] }, ownerOwnChat: false }));
      const leaked = read.map(row => String(row.text ?? "")).filter(text => text.includes(said));
      expect({ door, leaked }).toEqual({ door: "withheld", leaked: [] });
      // the owner's own door is unchanged: his bot, his audience, his own conversation, reads the row as stored
      const own = withDb(db => doorEgress(() => db, threadId => threadId === t.threadId)(t.bot.id, t.threadId, [t.id], false));
      expect(own).toBe("shown");
    }, 180_000);
  }

  // ASTRA :33465: a reply quote in a direct turn is read by the door with no audience (index.ts runTurn botMessages), then replyForPrompt;
  // for a caller nobody proved, an owner-masked reply is quoted only as its withheld line, never the owner's stored words
  it("W-MBQUOTE: an owner-masked direct reply quoted by a caller nobody proved never reaches the prompt as the owner's words", async () => {
    // memory off: the reply is made without memory, so replyForPrompt's memory rule (index.ts messageMadeWithMemory) does not withhold it
    expect(await setMode("off")).toBe(200);
    try { await quotedByCaller(); } finally { expect(await setMode("active")).toBe(200); }
  }, 240_000);
  const setMode = async (mode: string) => (await api("POST", "/api/memory/action", { action: "configure", mode })).status;
  async function quotedByCaller() {
    const t = await ownerReply("mbdirect");
    const said = SAID.split(" ").slice(0, 6).join(" ");
    const dump = join(fixture.info.dataDir, "fake-claude-dump.json");
    // setup: the owner's own read shows the reply, and the stored row is the owner-masked one with its words
    expect(t.shown, "owner view").toContain(said);
    const stored = withDb(db => storedRow(db, t.threadId, t.id));
    expect(stored.ownerMasked, JSON.stringify(stored).slice(0, 400)).toBe(true);
    expect(String(stored.text)).toContain(said);
    rmSync(dump, { force: true });
    const text = "Fixture caller line nobody proved: what did this say?";
    const sent = await api("POST", `/api/bots/${t.bot.id}/messages`, { threadId: t.threadId, text, replyToId: t.id, sendId: randomUUID() }, false);
    expect(sent.status, JSON.stringify(sent.body)).toBe(202);
    await expect.poll(() => existsSync(dump) && readFileSync(dump, "utf8").includes(text), { timeout: 60_000 }).toBe(true);
    const prompt = JSON.stringify((JSON.parse(readFileSync(dump, "utf8")) as { prompt: unknown }).prompt);
    // setup: the caller's prompt carries the quote of that reply (the path under test was reached)
    expect(prompt, prompt.slice(0, 600)).toContain("--- quoted excerpt ---");
    expect(prompt.includes(said), prompt.slice(0, 1200)).toBe(false);
    // regression guard (OPUS review of c52d26880c): with memory active (the default) the replay has no memory-off floor (index.ts
    // startTurnAdmitting), and the caller's next turn replays that quoting line; on 8a2a1c3b98 the stored line keeps its replyToId but the
    // replay renders no quote, so this row is green without the prompt-quotes.ts change and stays a guard against a quote returning
    await expect.poll(async () => engineReplies(await transcript(t.threadId)).some(m => String(m.text).includes("Fixture direct answer for the caller.")), { timeout: 60_000 }).toBe(true);
    expect(await setMode("active")).toBe(200);
    // an owner turn between them: the caller's next turn has moved audience, so its session starts fresh and replays the thread
    expect((await api("POST", `/api/bots/${t.bot.id}/messages`, { threadId: t.threadId, text: "Fixture owner line again.", sendId: randomUUID() })).status).toBe(202);
    await expect.poll(async () => engineReplies(await transcript(t.threadId)).some(m => String(m.text).includes("Fixture direct owner answer.")), { timeout: 60_000 }).toBe(true);
    rmSync(dump, { force: true });
    const next = "Fixture caller second line nobody proved: and then?";
    expect((await api("POST", `/api/bots/${t.bot.id}/messages`, { threadId: t.threadId, text: next, sendId: randomUUID() }, false)).status).toBe(202);
    await expect.poll(() => existsSync(dump) && readFileSync(dump, "utf8").includes(next), { timeout: 60_000 }).toBe(true);
    const replay = JSON.stringify((JSON.parse(readFileSync(dump, "utf8")) as { prompt: unknown }).prompt);
    // setup: the replay carries the caller's earlier line (the path under test was reached)
    expect(replay, replay.slice(0, 1200)).toContain("what did this say?");
    expect(replay.includes(said), replay.slice(0, 1600)).toBe(false);
  }
});
