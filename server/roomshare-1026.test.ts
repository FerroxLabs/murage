// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// q1026-roomshare (MAIN-RULING 2026-12-03T06:15Z, reported bug): a room share drafts and asks the owner again. Owners: lane q1026-roomshare
// owns these witnesses and the authority both share routes hand askOwnerToShare (server/index.ts); room shares (server/room-shares.ts)
// and the service approval queue (server/narrow-denials.ts) keep their own owners and are only driven here; rulings = MAIN.
//
// Since dev/1022 the room share approval queue refuses a request with no service authority (narrow-denials.ts open: "A verified service
// execution claim is required."). Both entry points called askOwnerToShare without one, so no share could be drafted: the owner's composer
// POST /api/groups/:id/room-shares answered 500, the bot's ask_owner_to_share (/api/internal/room-share/ask) 403 "not available".
// Real server with memory on (server/testing/memory-verification-fixture.ts), real dispatch, the real Claude driver over the fake CLI.
//
// Needs a POSIX host (the fake CLI is a shebang script).
import { randomUUID } from "node:crypto";
import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { VerificationServer } from "../scripts/control-murage.ts";
import { launchMemoryVerificationServer } from "./testing/memory-verification-fixture.ts";
import { withTurnSecrets } from "./testing/fixture-dump.ts";
import { raiseLevel } from "./testing/raise-level.ts";
import { SHARE_ASKED_LINE } from "./room-shares.ts";

const FAKE_CLAUDE = join(dirname(fileURLToPath(import.meta.url)), "testing", "fake-claude-cli.ts");
const NOTE = "The fixture note is about the blue kettle.";
const SAY = [["delta", NOTE.slice(0, 10)], ["delta", NOTE.slice(10)], ["text", NOTE]];
const SCRIPT = JSON.stringify([SAY, SAY, SAY, SAY]);

let fixture: VerificationServer, headers: Record<string, string> = {};
const api = async (method: string, path: string, body?: unknown, reader = headers) => {
  const res = await fetch(`${fixture.info.url}${path}`, { method, headers: { ...reader, ...(body ? { "content-type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const text = await res.text();
  let parsed: any = null; try { parsed = JSON.parse(text); } catch { /* not JSON */ }
  return { status: res.status, body: parsed, text };
};
const transcript = async (threadId: string): Promise<any[]> => ((await api("GET", `/api/threads/${threadId}/messages?limit=200`)).body?.messages ?? []) as any[];
async function poll<T>(read: () => Promise<T | null> | T | null, ms: number): Promise<T | null> {
  const deadline = Date.now() + ms;
  for (;;) { const value = await read(); if (value) return value; if (Date.now() > deadline) return null; await new Promise(r => setTimeout(r, 300)); }
}
const isIdle = async (botId: string) => (await api("GET", "/api/bots")).body?.bots?.find((b: any) => b.id === botId)?.busy === false;
type Turn = { pid: number; mcpConfig?: { mcpServers?: Record<string, { env?: Record<string, string> }> } };
async function turnFor(tag: string): Promise<Turn> {
  const found = await poll(() => { let lines: string[] = []; try { lines = readFileSync(fixture.fixtureDumpLogPath, "utf8").split("\n"); } catch { /* not yet */ }
    const line = lines.findLast(entry => entry.includes(tag)); return line ? withTurnSecrets(JSON.parse(line)) as Turn : null; }, 40_000);
  if (!found) throw new Error(`no turn for ${tag}`);
  return found;
}
const finish = (turn: Turn) => writeFileSync(join(fixture.fixtureFinishGateDir, String(turn.pid)), "finish");
const unsigned = () => ({ "x-murage-companion": "1", "x-murage-door-token": process.env.MURAGE_TEST_DOOR_TOKEN!, "x-murage-companion-token": process.env.MURAGE_TEST_DOOR_TOKEN! });
const paired = () => ({ ...unsigned(), "x-murage-paired-profile": process.env.MURAGE_TEST_DOOR_TOKEN! });
const PRIVATE_TITLE = "Orchard north plot";
const FOREIGN = `${PRIVATE_TITLE} is a private note.`;
const OWN = "The orchard is ready.";

async function mixedSource(name: string) {
  const { bot, room } = await botInRoom(name);
  const made = await api("POST", `/api/bots/${bot.id}/tasks`, {});
  expect(made.status, made.text).toBe(201);
  const threadId: string = made.body.task.threadId;
  for (const [reader, text, count] of [[unsigned(), FOREIGN, 1], [paired(), OWN, 2]] as const) {
    const sent = await api("POST", `/api/bots/${bot.id}/messages`, { threadId, text, noSteer: true }, reader);
    expect(sent.status, sent.text).toBe(202);
    expect(await poll(async () => (await transcript(threadId)).filter(m => m.role === "bot" && m.text === NOTE).length === count && await isIdle(bot.id), 90_000)).toBe(true);
  }
  expect((await api("POST", `/api/bots/${bot.id}/tasks/${bot.threadId}`)).status).toBe(200);
  return { bot, room };
}

async function orchardCard(botId: string, roomId: string, reader = headers) {
  const asked = await api("POST", `/api/groups/${roomId}/room-shares`, { botId, query: "orchard", from: "my-chats" }, reader);
  expect([asked.status, typeof asked.body?.shareId], asked.text).toEqual([200, "string"]);
  return `/api/room-shares/${asked.body.shareId}`;
}

async function quoteTexts(threadId: string, reader = headers) {
  const response = await api("GET", `/api/threads/${threadId}/messages?limit=200`, undefined, reader);
  expect(response.status, response.text).toBe(200);
  return response.body.messages.flatMap((m: { text?: string }) => m.text?.startsWith("> ") ? [m.text] : []);
}

// a bot of the owner whose 1:1 holds the owner's line "Remember the blue kettle." and a reply, in an owner-only room with it
async function botInRoom(name: string) {
  const created = await api("POST", "/api/bots", { name, modelSelection: { instanceId: "share", model: "claude-sonnet-5" } });
  expect(created.status, created.text).toBe(201);
  const bot = created.body.bot as { id: string; threadId: string };
  expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false })).status).toBe(200);
  const sent = await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "Remember the blue kettle." });
  expect(sent.status, sent.text).toBe(202);
  expect(await poll(async () => (await transcript(bot.threadId)).some(m => m.role === "bot" && m.text === NOTE) && await isIdle(bot.id), 90_000)).toBe(true);
  const room = await api("POST", "/api/groups", { name: `${name} room`, memberIds: [bot.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: bot.id } } });
  expect(room.status, room.text).toBeLessThan(300);
  return { bot, room: room.body.group as { id: string; threadId: string } };
}

describe("q1026-roomshare: a room share drafts and asks the owner on both entry points", () => {
  beforeAll(async () => {
    chmodSync(FAKE_CLAUDE, 0o755);
    const instance = { driver: "claudeAgent", displayName: "Claude fixture share", config: { cli: FAKE_CLAUDE }, environment: { FAKE_CLAUDE_SCRIPT: SCRIPT } };
    fixture = await launchMemoryVerificationServer({ MURAGE_TEST_DOOR_TOKEN: process.env.MURAGE_TEST_DOOR_TOKEN }, undefined, { readyTimeoutMs: 60_000, dumpLog: true, instrumentationSource: `
      const fs=await import('node:fs'); const path=await import('node:path');
      const file=path.join(process.env.MURAGE_DATA_DIR,'config.json');const cfg=JSON.parse(fs.readFileSync(file,'utf8'));
      cfg.instances.share=${JSON.stringify(instance)};
      fs.writeFileSync(file,JSON.stringify(cfg));
      process.env.FAKE_CLAUDE_DUMP_EACH_TURN='1';
    ` });
    headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await api("GET", "/api/desktop-secret")).body.secret };
  }, 120_000);
  afterAll(async () => { await fixture?.close(); });

  it("W-OWNER composer (POST /api/groups/:id/room-shares): the owner's ask drafts a share, the card offers the owner's line, Share posts it into the room", async () => {
    const { bot, room } = await botInRoom("Fixture owner share bot");
    const asked = await api("POST", `/api/groups/${room.id}/room-shares`, { botId: bot.id, query: "kettle", from: "my-chats" });
    expect([asked.status, typeof asked.body?.shareId, asked.body?.text], asked.text).toEqual([200, "string", SHARE_ASKED_LINE]);
    // the ask row the owner sees in the room, and the card behind it
    expect((await transcript(room.threadId)).some(m => m.roomShareId === asked.body.shareId)).toBe(true);
    const card = await api("GET", `/api/room-shares/${asked.body.shareId}`);
    const offered = (card.body?.share?.excerpts ?? []) as Array<{ messageId: string; text: string }>;
    expect(offered.map(e => e.text), card.text).toContain("Remember the blue kettle.");
    const shared = await api("POST", `/api/room-shares/${asked.body.shareId}/share`, { nonce: card.body.share.nonce, digest: card.body.share.digest, keep: offered.map(e => e.messageId) });
    expect([shared.status, shared.body?.status], shared.text).toEqual([200, "shared"]);
    expect((await transcript(room.threadId)).some(m => JSON.stringify(m).includes("Remember the blue kettle."))).toBe(true);
  }, 240_000);

  it("W-ONE-CARD a room share asks on its own card only: no approval row beside it, for the owner's Find and the bot's own ask, and 33 asks leave the room open", async () => {
    const { bot, room } = await botInRoom("Fixture one card bot");
    const approvals = async () => (await transcript(room.threadId)).filter(m => m.card || m.kind === "options").map(m => m.card?.tool ?? m.kind);
    expect((await api("POST", `/api/groups/${room.id}/messages`, { text: "Find the kettle note. __fixture_hold_authority__ ONECARDTAG" })).status).toBeLessThan(300);
    const turn = await turnFor("ONECARDTAG");
    const env = Object.values(turn.mcpConfig?.mcpServers ?? {}).map(server => server.env ?? {}).find(e => e.MURAGE_ROOM_SHARE === "1");
    try {
      const res = await fetch(`${fixture.info.url}/api/internal/room-share/ask`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${env!.MURAGE_COMMS_TOKEN}` }, body: JSON.stringify({ query: "kettle", from: "my-chats" }) });
      expect(res.status).toBe(200);
      const row = (await transcript(room.threadId)).find(m => typeof m.roomShareId === "string");
      expect({ asked: typeof row?.roomShareId, approvals: await approvals() }, "the bot's ask").toEqual({ asked: "string", approvals: [] });
      // the one card works while the turn still runs: what the owner picked, and only that, reaches the room
      const card = await api("GET", `/api/room-shares/${row!.roomShareId}`);
      const picked = (card.body.share.excerpts as Array<{ messageId: string; text: string }>).filter(e => e.text === "Remember the blue kettle.");
      const shared = await api("POST", `/api/room-shares/${row!.roomShareId}/share`, { nonce: card.body.share.nonce, digest: card.body.share.digest, keep: picked.map(e => e.messageId) });
      expect([shared.status, shared.body?.status, await quoteTexts(room.threadId)], shared.text).toEqual([200, "shared", ["> Remember the blue kettle."]]);
    } finally { finish(turn); }
    for (let i = 0; i < 33; i++) {
      const asked = await api("POST", `/api/groups/${room.id}/room-shares`, { botId: bot.id, query: "kettle", from: "my-chats" });
      expect([asked.status, typeof asked.body?.shareId, await approvals()], `Find ${i + 1}: ${asked.text}`).toEqual([200, "string", []]);
      expect((await api("POST", `/api/room-shares/${asked.body.shareId}/decline`)).status).toBe(200);
    }
  }, 240_000);

  // q1026-pillsui (Astra High on 554f4dddbc9): the owner's own Find never shares what the owner has not picked, also on No limits. The
  // composer's "Add from a private chat" promises a pick; the ask ends on the owner's card (no approval card), and Don't share leaves the room
  // without the line. Supersedes the earlier "runs at once" witness here; the bot's own ask on No limits is unchanged.
  it("W-OWNER-NOLIMITS composer on a No limits bot: Find posts the owner's pick card and nothing else; Don't share keeps the line out", async () => {
    const { bot, room } = await botInRoom("Fixture nolimits share bot");
    expect((await raiseLevel(api, bot.id, { noLimits: true, acknowledgeNoLimits: true })).status).toBe(200);
    const asked = await api("POST", `/api/groups/${room.id}/room-shares`, { botId: bot.id, query: "kettle", from: "my-chats" });
    const rows = await transcript(room.threadId);
    expect([asked.status, typeof asked.body?.shareId, rows.some(m => JSON.stringify(m).includes("Remember the blue kettle.")), rows.some(m => m.roomShareId === asked.body?.shareId)], asked.text)
      .toEqual([200, "string", false, true]);
    const declined = await api("POST", `/api/room-shares/${asked.body.shareId}/decline`);
    const card = await api("GET", `/api/room-shares/${asked.body.shareId}`);
    expect([declined.status, card.body?.share?.status, (await transcript(room.threadId)).some(m => JSON.stringify(m).includes("Remember the blue kettle."))], declined.text)
      .toEqual([200, "declined", false]);
  }, 240_000);

  // q1026-pillsui r5 (Astra NOTE on 80a1eaded70, room-shares.ts:222): the owner's pick on No limits must retire its decision entry. Left
  // active, 32 owner Finds in one room filled the room's request slots (decision/implementation.ts:310), so after the level was lowered
  // every later Find in that room was refused until a restart.
  it("W-OWNER-NOLIMITS-RETIRE 32 owner Finds on No limits leave the room's requests open after the level is lowered", async () => {
    const { bot, room } = await botInRoom("Fixture nolimits retire bot");
    expect((await raiseLevel(api, bot.id, { noLimits: true, acknowledgeNoLimits: true })).status).toBe(200);
    for (let i = 0; i < 32; i++) {
      const asked = await api("POST", `/api/groups/${room.id}/room-shares`, { botId: bot.id, query: "kettle", from: "my-chats" });
      expect([asked.status, typeof asked.body?.shareId], asked.text).toEqual([200, "string"]);
      expect((await api("POST", `/api/room-shares/${asked.body.shareId}/decline`)).status).toBe(200);
    }
    const lowered = await api("PATCH", `/api/bots/${bot.id}`, { autoApprove: false, fullAccess: false, noLimits: false });
    expect(lowered.status, lowered.text).toBe(200);
    const asked = await api("POST", `/api/groups/${room.id}/room-shares`, { botId: bot.id, query: "kettle", from: "my-chats" });
    expect([asked.status, typeof asked.body?.shareId, (await transcript(room.threadId)).some(m => JSON.stringify(m).includes("Remember the blue kettle."))], asked.text)
      .toEqual([200, "string", false]);
    // the draft cap is shared by every room of this fixture: leave no draft open for the later cases
    expect((await api("POST", `/api/room-shares/${asked.body.shareId}/decline`)).status).toBe(200);
  }, 240_000);

  it("W-BOT ask_owner_to_share (/api/internal/room-share/ask): the bot's room turn asks, gets the asked line, and the owner's ask row lands in the room", async () => {
    const { bot, room } = await botInRoom("Fixture bot share bot");
    expect((await api("POST", `/api/groups/${room.id}/messages`, { text: "Find the kettle note. __fixture_hold_authority__ SHARETAG" })).status).toBeLessThan(300);
    const turn = await turnFor("SHARETAG");
    const env = Object.values(turn.mcpConfig?.mcpServers ?? {}).map(server => server.env ?? {}).find(e => e.MURAGE_ROOM_SHARE === "1");
    expect(env?.MURAGE_COMMS_TOKEN, "the room turn has ask_owner_to_share mounted").toBeTruthy();
    try {
      const res = await fetch(`${fixture.info.url}/api/internal/room-share/ask`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${env!.MURAGE_COMMS_TOKEN}` },
        body: JSON.stringify({ query: "kettle", from: "my-chats" }) });
      const text = await res.text();
      expect([res.status, JSON.parse(text)?.text], text).toEqual([200, SHARE_ASKED_LINE]);
      const row = await poll(async () => (await transcript(room.threadId)).find(m => typeof m.roomShareId === "string") ?? null, 10_000);
      const card = await api("GET", `/api/room-shares/${row?.roomShareId}`);
      expect([card.status, card.body?.share?.botId, card.body?.share?.status], card.text).toEqual([200, bot.id, "pending"]);
    } finally { finish(turn); }
  }, 240_000);

  it("TS-SHARE-PREVIEW preserves each reader's excerpts and scopes the source title on a desktop-created draft", async () => {
    const { bot, room } = await mixedSource("Fixture preview bot");
    const path = await orchardCard(bot.id, room.id);
    const cards = await Promise.all([headers, paired(), unsigned()].map(reader => api("GET", path, undefined, reader)));
    const seen = cards.map(card => ({
      status: card.status,
      excerpts: card.body?.share?.excerpts.map((e: { text: string }) => e.text),
      title: card.body?.share?.excerpts.some((e: { source: string }) => e.source.includes(PRIVATE_TITLE)),
      foreign: card.text.includes(FOREIGN),
    }));
    expect(seen).toEqual([
      { status: 200, excerpts: [FOREIGN, OWN], title: true, foreign: true },
      { status: 200, excerpts: [OWN], title: false, foreign: false },
      { status: 200, excerpts: [FOREIGN], title: true, foreign: true },
    ]);
  }, 240_000);

  it("TS-SHARE-RELEASE accepts the paired preview while rejecting foreign kept IDs and a desktop digest", async () => {
    const { bot, room } = await mixedSource("Fixture release bot");
    const path = await orchardCard(bot.id, room.id);
    const [desk, phone] = await Promise.all([api("GET", path), api("GET", path, undefined, paired())]);
    expect([desk.status, phone.status]).toEqual([200, 200]);
    const foreign = desk.body.share.excerpts.find((e: { text: string }) => e.text === FOREIGN).messageId;
    const own = phone.body.share.excerpts.find((e: { text: string }) => e.text === OWN).messageId;
    const release = (card: { nonce: string; digest: string }, keep: string[]) =>
      api("POST", `${path}/share`, { nonce: card.nonce, digest: card.digest, keep }, paired());
    const badId = await release(phone.body.share, [foreign]);
    const badDigest = await release(desk.body.share, [own]);
    const good = await release(phone.body.share, [own]);
    expect([badId.status, badDigest.status, good.status, good.body?.status, await quoteTexts(room.threadId),
      await quoteTexts(room.threadId, paired()), await quoteTexts(room.threadId, unsigned())])
      .toEqual([400, 409, 200, "shared", [`> ${OWN}`], [`> ${OWN}`], []]);
  }, 240_000);

  it("TS-SHARE-AUTO a No limits composer shares only what the owner picks, in its own audience", async () => {
    const { bot, room } = await mixedSource("Fixture automatic share bot");
    expect((await raiseLevel(api, bot.id, { noLimits: true, acknowledgeNoLimits: true })).status).toBe(200);
    const result = await api("POST", `/api/groups/${room.id}/room-shares`, { botId: bot.id, query: "orchard", from: "my-chats" });
    expect([result.status, typeof result.body?.shareId, await quoteTexts(room.threadId), await quoteTexts(room.threadId, paired()), await quoteTexts(room.threadId, unsigned())], result.text)
      .toEqual([200, "string", [], [], []]);
    const card = await api("GET", `/api/room-shares/${result.body.shareId}`, undefined, paired());
    const own = card.body.share.excerpts.find((e: { text: string }) => e.text === OWN).messageId;
    const shared = await api("POST", `/api/room-shares/${result.body.shareId}/share`, { nonce: card.body.share.nonce, digest: card.body.share.digest, keep: [own] }, paired());
    expect([shared.status, shared.body?.status, await quoteTexts(room.threadId), await quoteTexts(room.threadId, paired()), await quoteTexts(room.threadId, unsigned())], shared.text)
      .toEqual([200, "shared", [`> ${OWN}`], [`> ${OWN}`], []]);
  }, 240_000);

  it("TS-SHARE-BOT picks only excerpts visible to the admitted room turn", async () => {
    const { room } = await mixedSource("Fixture bot share picker");
    expect((await api("POST", `/api/groups/${room.id}/messages`, { text: "Find the note. __fixture_hold_authority__ SHAREAUTO" }, paired())).status).toBeLessThan(300);
    const turn = await turnFor("SHAREAUTO");
    const env = Object.values(turn.mcpConfig?.mcpServers ?? {}).map(server => server.env ?? {}).find(e => e.MURAGE_ROOM_SHARE === "1");
    expect(env?.MURAGE_COMMS_TOKEN, "the admitted room turn has ask_owner_to_share mounted").toBeTruthy();
    try {
      const result = await api("POST", "/api/internal/room-share/ask", { query: "orchard", from: "my-chats" },
        { authorization: `Bearer ${env!.MURAGE_COMMS_TOKEN}` });
      const row = await poll(async () => (await transcript(room.threadId)).find(m => typeof m.roomShareId === "string") ?? null, 10_000);
      const card = await api("GET", `/api/room-shares/${row?.roomShareId}`);
      const roomJson = JSON.stringify(await transcript(room.threadId));
      expect([result.status, result.body?.text, card.status, card.body?.share?.excerpts.map((e: { text: string }) => e.text),
        roomJson.includes(FOREIGN) || roomJson.includes(OWN), roomJson.includes('"subtitle":"orchard"')])
        .toEqual([200, SHARE_ASKED_LINE, 200, [OWN], false, false]);
    } finally { finish(turn); }
  }, 240_000);

  describe("TS-SHARE-DESKTOP manual release and room read", () => {
    let threadId: string;
    let releasingProfileQuotes: string[];
    const quote = `> ${FOREIGN}\n\n> ${OWN}`;
    const historyPath = () => `/api/threads/${threadId}/messages?limit=200`;

    beforeAll(async () => {
      const { bot, room } = await mixedSource("Fixture desktop release bot");
      threadId = room.threadId;
      const path = await orchardCard(bot.id, room.id);
      const card = await api("GET", path);
      expect(card.status, card.text).toBe(200);
      const { nonce, digest, excerpts } = card.body.share as { nonce: string; digest: string; excerpts: { messageId: string; text: string }[] };
      expect(excerpts.map(e => e.text)).toEqual([FOREIGN, OWN]);
      const released = await api("POST", `${path}/share`, { nonce, digest, keep: excerpts.map(e => e.messageId) });
      expect([released.status, released.body?.status], released.text).toEqual([200, "shared"]);
      releasingProfileQuotes = await quoteTexts(threadId, paired());

      // One signed profile is loaded per process. Reopen this fixture's history with a different profile.
      const original = (await api("GET", "/api/config", undefined, paired())).body.profile.subject;
      await fixture.stop();
      const configPath = join(fixture.info.dataDir, "config.json");
      const config = JSON.parse(readFileSync(configPath, "utf8"));
      const subject = randomUUID();
      config.profile.subject = subject;
      writeFileSync(configPath, JSON.stringify(config));
      await fixture.restart();
      headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await api("GET", "/api/desktop-secret")).body.secret };
      const signed = await api("GET", "/api/config", undefined, paired());
      expect([typeof original, signed.status, signed.body?.profile?.subject, subject === original]).toEqual(["string", 200, subject, false]);
    }, 240_000);

    it.each([
      { audience: "unsigned", reader: unsigned },
      { audience: "different signed profile", reader: paired },
    ])("withholds the quote from the $audience room reader", async ({ reader }) => {
      const response = await api("GET", historyPath(), undefined, reader());
      const ownerQuotes = await quoteTexts(threadId);
      expect([ownerQuotes, response.status, response.text.includes(OWN), response.text.includes(FOREIGN)]).toEqual([[quote], 200, false, false]);
    });

    it("lets the desktop owner open the full quote at its room history anchor", async () => {
      const page = await api("GET", historyPath());
      const id = page.body.messages.find((row: { text?: string }) => row.text === quote)?.id ?? "missing-share";
      const around = `${historyPath()}&around=${id}`;
      const owner = await api("GET", around);
      const unsignedReader = await api("GET", around, undefined, unsigned());
      expect({
        releasingProfileQuotes,
        ownerStatus: owner.status,
        ownerQuoteCount: owner.body?.messages?.filter((row: { text?: string }) => row.text === quote).length,
        unsignedStatus: unsignedReader.status,
      }).toEqual({ releasingProfileQuotes: [quote], ownerStatus: 200, ownerQuoteCount: 1, unsignedStatus: 404 });
    });
  });
});
