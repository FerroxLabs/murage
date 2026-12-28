// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// q1026-ownerholdfix (MAIN-RULING 2026-12-16T01:59:00Z :32118, Sean :19287(3)): canonical stored text is the owner's text; masking stays
// at the edges where text leaves the owner. A member bot never reads the owner's stored text of a reply his own chat wrote under the owner
// mask (ownerMasked): it reads the shared projection or nothing. Owners: this lane owns the witness and the bot-read edge
// (bot-read.ts admit); the owner's own view = index.ts item.completed assistant_text + owner-display.ts; the ruling = MAIN.
//
// Real server (scripts/control-murage.ts), real dispatch (POST /api/bots/:id/messages), the real Claude driver over the fake CLI, the reply
// row the reply route stored; then the production door (bot-read.ts doorEgress, as index.ts resultEgressDeps.doorShown wires it, and
// botMessages, as prompt-quotes.ts reads a quoted row) on that server's messages.db, for a second bot under a not-owner audience.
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

describe("q1026-ownerholdfix, real path: a member bot never reads the owner's stored text of an owner-masked reply", () => {
  let member: { id: string; threadId: string };
  beforeAll(async () => {
    chmodSync(FAKE_CLAUDE, 0o755);
    const scripts: Record<string, Step[][]> = { ...Object.fromEntries(Object.entries(SCRIPTS).map(([name, steps]) => [name, [steps]])), mbmember: [[["text", "Fixture member bot here."]]],
      // ASTRA precheck High (index.ts:25469/:25478/:25489): the room member answers the owner (latched turn, stored ownerMasked in a room of
      // only the owner's bots), then a caller nobody proved; its second prompt is the member-bot read under a not-owner audience
      mbroom: [[["tool", `Created key ${KEY}`], ["text", SAID]], [["text", "Fixture room answer for the caller."]]],
      // MAIN 19:22Z (:33390): the same owner-masked reply, then plain answers that push it out of the 30-line window (pin and quote lookups)
      mbpin: [[["tool", `Created key ${KEY}`], ["text", SAID]]], mbpincold: [], mbquotecold: [],
      // ASTRA :33465 (index.ts:19944): with memory off, the owner's direct chat stores a reply that names a key owner-masked (the key masked
      // in place, no tool latch, made without memory), then a caller nobody proved replies to it
      mbdirect: [[["text", `${SAID} The new key is ${KEY} for the shelf.`]], [["text", "Fixture direct answer for the caller."]], [["text", "Fixture direct owner answer."]], [["text", "Fixture direct second answer."]]] };
    const instances = Object.fromEntries(Object.entries(scripts).map(([name, turns]) => [name, { driver: "claudeAgent", displayName: `Claude fixture ${name}`, config: { cli: FAKE_CLAUDE }, environment: { FAKE_CLAUDE_SCRIPT: JSON.stringify(turns), ...(["mbroom", "mbpin", "mbpincold", "mbquotecold", "mbdirect"].includes(name) ? { FAKE_CLAUDE_DUMP_EACH_TURN: "1" } : {}) } }]));
    fixture = await launchVerificationServer(process.env, undefined, { readyTimeoutMs: 60_000, instrumentationSource: `${POWER_BLOCK_UNWRAP_SOURCE}
      const fs=await import('node:fs'); const path=await import('node:path');
      const file=path.join(process.env.MURAGE_DATA_DIR,'config.json');const cfg=JSON.parse(fs.readFileSync(file,'utf8'));
      Object.assign(cfg.instances, ${JSON.stringify(instances)});
      cfg.instances.mbroom.environment.FAKE_CLAUDE_SCRIPT_STATE=path.join(process.env.MURAGE_DATA_DIR,'mbroom-script-turn');
      cfg.instances.mbpin.environment.FAKE_CLAUDE_SCRIPT_STATE=path.join(process.env.MURAGE_DATA_DIR,'mbpin-script-turn');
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

  it("W-MBROOM: an owner-masked reply of a room of only the owner's bots never enters the member's prompt for a caller nobody proved", async () => {
    const lead = await createBot("Fixture room lead", "mbroom");
    const made = await api("POST", "/api/groups", { name: "Fixture owner room", memberIds: [lead.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: lead.id } } });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    const room = made.body.group as { id: string; threadId: string };
    const said = SAID.split(" ").slice(0, 6).join(" ");
    const dump = join(fixture.info.dataDir, "fake-claude-dump.json");
    const roomTurn = async (text: string, proven: boolean) => {
      const before = engineReplies(await transcript(room.threadId)).length;
      rmSync(dump, { force: true });
      expect((await api("POST", `/api/groups/${room.id}/messages`, { text }, proven)).status).toBe(202);
      await expect.poll(() => existsSync(dump) && readFileSync(dump, "utf8").includes(text), { timeout: 60_000 }).toBe(true);
      await expect.poll(async () => engineReplies(await transcript(room.threadId)).length > before, { timeout: 60_000 }).toBe(true);
      return JSON.stringify((JSON.parse(readFileSync(dump, "utf8")) as { prompt: unknown }).prompt);
    };
    await roomTurn("Fixture owner room line: run the step.", true);
    // setup: the owner's room reply is stored owner-masked with its words (the room held only the owner's own bot)
    const stored = withDb(db => (db.prepare("SELECT json FROM messages WHERE thread_id=?").all(room.threadId) as { json: string }[]).map(r => JSON.parse(String(r.json))))
      .find(m => m.role === "bot" && String(m.ownerText?.text ?? m.text ?? "").includes(said));
    expect(stored?.ownerMasked, JSON.stringify(stored ?? null).slice(0, 400)).toBe(true);
    // MAIN-RULING :33425 (3): a STORED checkpoint (memory/consolidate.ts:359 quotes the reply as working notes, with no audience at write
    // time) is on disk before the server restarts; the reader rule judges it at read time, after the restart, as any old record on disk
    const quoting = () => withDb(db => (db.prepare("SELECT text FROM memory_records WHERE kind='checkpoint' AND state='active'").all() as { text: string }[]).some(r => String(r.text).includes(said)));
    await expect.poll(quoting, { timeout: 60_000 }).toBe(true);
    await fixture.restart();
    const proof = await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string };
    headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
    // control (MAIN-RULING :33425 (2)): after the restart the owner's own room turn still reads the stored checkpoint as working notes. Its
    // line quoting the reply is left out of that read on base a058a023cd as on this tip: the owner's view is unchanged
    const own = await roomTurn("Fixture owner room line: what did you tell me before?", true);
    const remembered = /<remembered-context>([\s\S]*?)<\/remembered-context>/.exec(own)?.[1] ?? own.slice(0, 600);
    expect(remembered.includes("working notes; checkpoint") && remembered.includes("Fixture owner room line: run the step."), remembered).toBe(true);
    // setup: the checkpoint on disk still quotes the reply when the caller nobody proved speaks
    expect(quoting(), "the stored checkpoint still quotes the reply").toBe(true);
    const prompt = await roomTurn("Fixture caller line nobody proved: what did the bot say before?", false);
    expect(prompt.includes(said), prompt.slice(0, 600)).toBe(false);
  }, 300_000);

  // ASTRA :33465: a reply quote in a direct turn is read by the door with no audience (index.ts runTurn botMessages), then replyForPrompt;
  // for a caller nobody proved, an owner-masked reply is quoted only as its withheld line, never the owner's stored words
  it("W-MBQUOTE: an owner-masked direct reply quoted by a caller nobody proved never reaches the prompt as the owner's words", async () => {
    // memory off: the reply is made without memory, so replyForPrompt's memory rule (index.ts messageMadeWithMemory) does not withhold it
    const setMode = async (mode: string) => (await api("POST", "/api/memory/action", { action: "configure", mode })).status;
    expect(await setMode("off")).toBe(200);
    try { await quotedByCaller(); } finally { expect(await setMode("active")).toBe(200); }
  }, 240_000);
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
    // ASTRA r5 (index.ts:19803 -> prompt-quotes.ts:30 -> replies.ts:53): the caller's next turn replays that quoting line with its quote
    await expect.poll(async () => engineReplies(await transcript(t.threadId)).some(m => String(m.text).includes("Fixture direct answer for the caller.")), { timeout: 60_000 }).toBe(true);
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

  // MAIN 2026-12-16 19:22Z (:33390): the pin and a quote name the row by its id once it has left the room's 30-line window (index.ts
  // renderRoomContext olderLine -> botMessages under the turn's audience); for a caller nobody proved the older line is read only from the rows
  // the transcript admitted for that audience, and memory (disclosures.ts readerWithheldMessage) leaves out every record resting on the row.
  it("W-MBPIN: an owner-masked room reply out of the window never reaches a member's prompt through the pin or a quote for a caller nobody proved", async () => {
    // the caller's turns go to members whose sessions are cold, so each prompt is built whole (a warm session gets only the new line)
    const [lead, pinMember, quoteMember] = [await createBot("Fixture pin lead", "mbpin"), await createBot("Fixture pin reader", "mbpincold"), await createBot("Fixture quote reader", "mbquotecold")];
    const made = await api("POST", "/api/groups", { name: "Fixture pin room", memberIds: [lead.id, pinMember.id, quoteMember.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: lead.id } } });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    const room = made.body.group as { id: string; threadId: string };
    const said = SAID.split(" ").slice(0, 6).join(" ");
    const dump = join(fixture.info.dataDir, "fake-claude-dump.json");
    const roomTurn = async (text: string, proven: boolean, extra: Record<string, unknown> = {}) => {
      const before = engineReplies(await transcript(room.threadId)).length;
      rmSync(dump, { force: true });
      expect((await api("POST", `/api/groups/${room.id}/messages`, { text, ...extra }, proven)).status).toBe(202);
      await expect.poll(() => existsSync(dump) && readFileSync(dump, "utf8").includes(text), { timeout: 60_000 }).toBe(true);
      await expect.poll(async () => engineReplies(await transcript(room.threadId)).length > before, { timeout: 60_000 }).toBe(true);
      return JSON.stringify((JSON.parse(readFileSync(dump, "utf8")) as { prompt: unknown }).prompt);
    };
    await roomTurn("Fixture owner pin line: run the step.", true);
    const stored = withDb(db => (db.prepare("SELECT json FROM messages WHERE thread_id=?").all(room.threadId) as { json: string }[]).map(r => JSON.parse(String(r.json))))
      .find(m => m.role === "bot" && String(m.ownerText?.text ?? m.text ?? "").includes(said));
    // setup: stored owner-masked with its words, then 16 owner lines and 16 answers push it past the 30-line window
    expect(stored?.ownerMasked, JSON.stringify(stored ?? null).slice(0, 400)).toBe(true);
    for (let i = 0; i < 16; i++) await roomTurn(`Fixture owner filler line ${i}.`, true);
    const released = withDb(db => storedRow(db, room.threadId, stored.id));
    expect(released.ownerMasked).toBe(true);
    expect(released.text).toContain(said);
    expect((await api("PATCH", `/api/groups/${room.id}`, { pinnedMessageId: stored.id })).status).toBe(200);
    const pinned = await roomTurn("Fixture caller pin line nobody proved: what is pinned?", false, { responderId: pinMember.id, sendId: randomUUID() });
    expect(pinned.includes(said), pinned.slice(0, 600)).toBe(false);
    expect((await api("PATCH", `/api/groups/${room.id}`, { pinnedMessageId: null })).status).toBe(200);
    const quoted = await roomTurn("Fixture caller quote line nobody proved: what did this say?", false, { replyToId: stored.id, responderId: quoteMember.id, sendId: randomUUID() });
    expect(quoted.includes(said), quoted.slice(0, 600)).toBe(false);
  }, 400_000);
});

