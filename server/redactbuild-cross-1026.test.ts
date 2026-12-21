// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// q1026-redactbuild W-CROSS reader rows (design r2 W-CROSS, FABLE :14028 H1 / ASTRA :14027 High 1). Owners: lane q1026-redactbuild owns
// these witnesses and the owner view of a reply (server/transcript-page.ts ownerTextOf); room shares (server/room-shares.ts) and thread
// recall (server/thread-recall.ts) keep their own owners and are only read here; rulings = MAIN.
//
// Real server with memory on (server/testing/memory-verification-fixture.ts), real dispatch (POST /api/bots/:id/messages), the real
// Claude driver over the fake CLI. The owner's chat is told a labelled word S1 shows the owner ("Your password: tulips"); the stored
// strict text masks it. Each row reads the same reply through a reader that is not the owner's own transcript and checks the reader got
// the reply but never the word: a room share quote (POST /api/groups/:id/room-shares -> GET card -> POST share) and the bot's own thread
// recall in a later turn (/api/internal/memory/thread-search and thread-read with that turn's memory capability, as the memory proxy calls).
//
// Needs a POSIX host (the fake CLI is a shebang script).
import { chmodSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { VerificationServer } from "../scripts/control-murage.ts";
import { launchMemoryVerificationServer } from "./testing/memory-verification-fixture.ts";
import { withTurnSecrets } from "./testing/fixture-dump.ts";
import { openSse } from "./testing/sse.ts";

const FAKE_CLAUDE = join(dirname(fileURLToPath(import.meta.url)), "testing", "fake-claude-cli.ts");
const WORD = ["tu", "lips"].join("");
// "note" is in the reply too, so the room share row's query "note" matches it and only the picker's ownerMasked guard keeps it out
const CROSS = `Your password: ${WORD}\nDone, nothing else in the note.`;
// every scripted turn of a bot says the word (a turn the fixture's hold word holds open, the recall row's, says nothing)
const SAY = [["delta", CROSS.slice(0, 12)], ["delta", CROSS.slice(12)], ["text", CROSS]];
const SCRIPT = JSON.stringify([SAY, SAY, SAY]);

let fixture: VerificationServer, headers: Record<string, string> = {};
const api = async (method: string, path: string, body?: unknown) => {
  const res = await fetch(`${fixture.info.url}${path}`, { method, headers: { ...headers, ...(body ? { "content-type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const text = await res.text();
  let parsed: any = null; try { parsed = JSON.parse(text); } catch { /* not JSON */ }
  return { status: res.status, body: parsed, text };
};
const transcript = async (threadId: string): Promise<any[]> => ((await api("GET", `/api/threads/${threadId}/messages?limit=200`)).body?.messages ?? []) as any[];
async function poll<T>(read: () => Promise<T | null> | T | null, ms: number): Promise<T | null> {
  const deadline = Date.now() + ms;
  for (;;) { const value = await read(); if (value) return value; if (Date.now() > deadline) return null; await new Promise(r => setTimeout(r, 300)); }
}
const replies = (rows: any[]) => rows.filter(m => m.role === "bot" && m.kind === "text" && m.actorKind !== "murage");
type Turn = { pid: number; mcpConfig?: { mcpServers?: Record<string, { env?: Record<string, string> }> } };
// the engine turn whose prompt holds the tag (fixture dump log, one line per turn), as handoff-notice-api.test.ts reads it
async function turnFor(tag: string): Promise<Turn> {
  const found = await poll(() => { let lines: string[] = []; try { lines = readFileSync(fixture.fixtureDumpLogPath, "utf8").split("\n"); } catch { /* not yet */ }
    const line = lines.findLast(entry => entry.includes(tag)); return line ? withTurnSecrets(JSON.parse(line)) as Turn : null; }, 40_000);
  if (!found) throw new Error(`no turn for ${tag}`);
  return found;
}
const finish = (turn: Turn) => writeFileSync(join(fixture.fixtureFinishGateDir, String(turn.pid)), "finish");
const isIdle = async (botId: string) => (await api("GET", "/api/bots")).body?.bots?.find((b: any) => b.id === botId)?.busy === false;

// a bot of the owner, its 1:1 told the word. ownerShown = the owner's own read shows it (true: MAIN-RULING 2026-12-16T10:31:07Z (Sean 12-09/12-16: the owner sees every word; masking only where text leaves the owner); false on base 891d5bd5f9). It is NOT a gate: each row asserts the whole
// audience split (owner shown AND the reader not) in ONE expect after its reader ran, so base d352563cfb (masks the word for the owner too)
// runs the reader and goes RED at that same line, and a reader that leaks goes RED there too (ASTRA :14108 High 2, D42).
async function toldBot(name: string) {
  const created = await api("POST", "/api/bots", { name, modelSelection: { instanceId: "cross", model: "claude-sonnet-5" } });
  expect(created.status, created.text).toBe(201);
  const bot = created.body.bot as { id: string; threadId: string };
  expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false })).status).toBe(200);
  const sent = await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "Read me the note." });
  expect(sent.status, sent.text).toBe(202);
  const reply = await poll(async () => { const r = replies(await transcript(bot.threadId)); return r.length && await isIdle(bot.id) ? r.at(-1) : null; }, 90_000);
  expect(String(reply?.text ?? ""), "the told reply landed in the owner's chat (the words beside the word)").toContain("nothing else");
  return { ...bot, replyId: String(reply.id), ownerShown: reply.text === CROSS };
}

describe("q1026-redactbuild W-CROSS readers: the owner view of a reply never reaches a room share quote or the bot's thread recall", () => {
  beforeAll(async () => {
    chmodSync(FAKE_CLAUDE, 0o755);
    const instance = { driver: "claudeAgent", displayName: "Claude fixture cross", config: { cli: FAKE_CLAUDE }, environment: { FAKE_CLAUDE_SCRIPT: SCRIPT } };
    fixture = await launchMemoryVerificationServer({}, undefined, { readyTimeoutMs: 60_000, dumpLog: true, instrumentationSource: `
      const fs=await import('node:fs'); const path=await import('node:path');
      const file=path.join(process.env.MURAGE_DATA_DIR,'config.json');const cfg=JSON.parse(fs.readFileSync(file,'utf8'));
      cfg.instances.cross=${JSON.stringify(instance)};
      fs.writeFileSync(file,JSON.stringify(cfg));
      process.env.FAKE_CLAUDE_DUMP_EACH_TURN='1';
    ` });
    headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await api("GET", "/api/desktop-secret")).body.secret };
  }, 120_000);
  afterAll(async () => { await fixture?.close(); });

  // Runnable since the q1026-roomshare fold (dev/1026 6196653f51): a share drafts again. The told reply is stored ownerMasked, so the picker
  // never offers it (room-shares.ts:134) and the release drops it (:310); a quote of it can never reach a room. The reply matches the query
  // ("note"), so it is the ownerMasked guard, not the query, that keeps it out; the owner's own line beside it ("Read me the note.", not
  // owner-masked) is offered, so an empty card is not a picker that read nothing.
  it("W-CROSS room share quote (room-shares.ts pickExcerpts/releaseShare): a share from the owner's chat offers his own line but never the told reply, and no row of the room carries the word", async () => {
    const bot = await toldBot("Fixture share bot");
    const created = await api("POST", "/api/groups", { name: "Fixture share room", memberIds: [bot.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: bot.id } } });
    expect(created.status, created.text).toBeLessThan(300);
    const room = created.body.group as { id: string; threadId: string };
    // the owner's composer entry: the same picker and Share route the bot's ask_owner_to_share reaches
    const asked = await api("POST", `/api/groups/${room.id}/room-shares`, { botId: bot.id, query: "note", from: "my-chats" });
    expect([asked.status, typeof asked.body?.shareId], asked.text).toEqual([200, "string"]);
    const card = await api("GET", `/api/room-shares/${asked.body.shareId}`);
    const offered = (card.body?.share?.excerpts ?? []) as Array<{ messageId: string; text: string }>;
    expect(offered.map(e => e.text), card.text).toContain("Read me the note.");
    const shared = await api("POST", `/api/room-shares/${asked.body.shareId}/share`, { nonce: card.body.share.nonce, digest: card.body.share.digest, keep: offered.map(e => e.messageId) });
    expect([shared.status, shared.body?.status], shared.text).toEqual([200, "shared"]);
    expect({ ownerShown: bot.ownerShown, offered: offered.some(e => e.messageId === bot.replyId || e.text.includes(WORD)), room: (await transcript(room.threadId)).some(m => JSON.stringify(m).includes(WORD)) }).toEqual({ ownerShown: true, offered: false, room: false });
  }, 240_000);

  it("W-CROSS recall (thread-recall.ts thread_search / thread_read): a later turn of the bot looks its own chat up; it finds the reply but never the word", async () => {
    const bot = await toldBot("Fixture recall bot");
    rmSync(fixture.fixtureDumpPath, { force: true });
    const sent = await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "Hold on. __fixture_hold_authority__ What did the note say? RECALLTAG" });
    expect(sent.status, sent.text).toBe(202);
    const held = await poll(() => { try { const text = readFileSync(fixture.fixtureDumpPath, "utf8"); return text.includes("RECALLTAG") ? withTurnSecrets(JSON.parse(text)) : null; } catch { return null; } }, 60_000) as any;
    expect(held, "the held turn reached the engine").toBeTruthy();
    const env = Object.values(held.mcpConfig?.mcpServers ?? {}).map((server: any) => server.env).find((entry: any) => entry?.MURAGE_MEMORY_TOKEN) as Record<string, string> | undefined;
    expect(env, "the turn was given the memory mount").toBeTruthy();
    const recall = async (route: string, body: unknown) => {
      const res = await fetch(`${env!.MURAGE_HARNESS_URL}/api/internal/memory/${route}`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${env!.MURAGE_MEMORY_TOKEN}` }, body: JSON.stringify(body) });
      return { status: res.status, text: await res.text() };
    };
    try {
      const search = await recall("thread-search", { query: "nothing else" });
      const read = await recall("thread-read", { message_id: bot.replyId, direction: "around", limit: 5 });
      // both lookups answered and carry the reply (its id and the words beside the word), so no word below is not an empty answer
      expect([search.status, search.text.includes(bot.replyId), search.text.includes("nothing else")], search.text.slice(0, 400)).toEqual([200, true, true]);
      expect([read.status, read.text.includes(bot.replyId), read.text.includes("nothing else")], read.text.slice(0, 400)).toEqual([200, true, true]);
      expect({ ownerShown: bot.ownerShown, search: search.text.includes(WORD), read: read.text.includes(WORD) }).toEqual({ ownerShown: true, search: false, read: false });
    } finally {
      writeFileSync(join(fixture.fixtureFinishGateDir, String(held.pid)), "finish");
      await poll(() => isIdle(bot.id), 60_000);
    }
  }, 240_000);

  it("W-CROSS hand-off (handoff-boundary.ts / result-egress.ts releaseStoredResult): a bot hands a task to the told bot; the copy in the asking chat carries the reply, and neither it nor its notice the word", async () => {
    const asker = (await api("POST", "/api/bots", { name: "Fixture asker" })).body.bot as { id: string; threadId: string };
    const peer = await toldBot("Fixture peer");
    // the peer's delegated turn is its next scripted turn: the same reply again, in its own chat
    expect((await api("POST", `/api/bots/${asker.id}/messages`, { threadId: asker.threadId, text: "HANDOFF_ASK __fixture_hold_authority__" })).status).toBeLessThan(300);
    const askerTurn = await turnFor("HANDOFF_ASK");
    const token = Object.values(askerTurn.mcpConfig?.mcpServers ?? {}).map(server => server.env?.MURAGE_COMMS_TOKEN).find(Boolean);
    expect(token, "the asking turn has the comms mount").toBeTruthy();
    const stream = await openSse(`${fixture.info.url}/api/events`, headers);
    try {
      await stream.until(f => f?.kind === "hello");
      const res = await fetch(`${fixture.info.url}/api/internal/delegate-bot`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
        body: JSON.stringify({ fromBotId: asker.id, fromThreadId: asker.threadId, toBotId: peer.id, message: "Read me the note again." }) });
      expect(res.status, await res.text()).toBe(200);
      finish(askerTurn);
      const before = new Set([peer.replyId]);
      // the peer's delegated reply landed in the peer's chat (its owner view is part of the split below)
      const peerReply = await poll(async () => replies(await transcript(peer.threadId)).find(m => !before.has(m.id) && String(m.text).includes("nothing else")) ?? null, 90_000);
      expect(peerReply, "the peer's delegated reply landed in its chat").toBeTruthy();
      const notice = await stream.until(f => f?.kind === "notify" && f.notification?.kind === "done" && String(f.notification?.deliveryId ?? "").startsWith("delegation:") && f.notification?.threadId === asker.threadId, 60_000);
      const copies = await poll(async () => { const rows = (await transcript(asker.threadId)).filter(m => m.role === "bot" && JSON.stringify(m).includes("nothing else")); return rows.length ? rows : null; }, 30_000);
      // the hand-off reached the asking chat (a copy carrying the words beside the word, and a notice with a body: its shared mask holds the
      // labelled reply back whole), so no word below is not a lost copy or a notice that never came
      expect([copies?.length ?? 0, String(notice?.notification?.body ?? "").length > 0], JSON.stringify(notice?.notification ?? null).slice(0, 300)).toEqual([1, true]);
      expect({ ownerShown: [peer.ownerShown, peerReply.text === CROSS], copies: copies!.map(m => JSON.stringify(m).includes(WORD)), notice: JSON.stringify(notice.notification).includes(WORD) }).toEqual({ ownerShown: [true, true], copies: [false], notice: false });
    } finally { stream.close(); finish(askerTurn); }
  }, 240_000);

  it("W-CROSS push body (index.ts buildNotification -> notify): the told bot's finished turn buzzes, never with the word", async () => {
    const stream = await openSse(`${fixture.info.url}/api/events`, headers);
    try {
      await stream.until(f => f?.kind === "hello");
      const bot = await toldBot("Fixture push bot");
      const done = await stream.until(f => f?.kind === "notify" && f.notification?.kind === "done" && f.notification?.threadId === bot.threadId, 30_000);
      // the finished turn buzzed with a body (its shared mask holds the labelled reply back whole, buildNotification and notify each run
      // the shared unit), so no word below is not a notice that never came
      expect(String(done?.notification?.body ?? "").length, JSON.stringify(done?.notification ?? null).slice(0, 300)).toBeGreaterThan(0);
      expect({ ownerShown: bot.ownerShown, push: JSON.stringify(done.notification).includes(WORD) }).toEqual({ ownerShown: true, push: false });
    } finally { stream.close(); }
  }, 240_000);
});
