// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// M15 WITNESSES, STEP 1 (no product change; DESIGN-liveforget.md). Owners: these witnesses = cl-liveforget2 (MC63); the live word Forget
// (memory/forget-one.ts, store.ts forgetWordsInChats, message-db.ts forgetSpansInMessages) = q1025-memraw-forget; rulings = MAIN.
// Invariant: once the live word Forget (forgetOne with the tool's reach {botId, threadId}) has answered, the words reach no bot (the next
// turn's text and system prompt, as the engine gets them), no screen (GET /api/bots, GET /api/threads/:id/messages), no search
// (GET /api/search), no export (GET /api/threads/:id/export) and no backup (any table of messages.db or file of the data folder, which a
// backup copies whole). One place per row (owner_sends, place 2, is liveforget-sends-1026-api.test.ts):
//   PLACE-1 a question card's typed answer (DESIGN-FORGET-FENCE-1216: the card and its question record stay as the owner gave them and are
//           recorded by id, forget-refs.ts; the linked owner_sends rows are scrubbed, message-db.ts forgetInQuestionSends)
//   PLACE-3 the captured source payload of a said line (memory_source_versions.payload, memory/capture.ts captureMessage): purged at the
//           next start only (MAIN-RULING :12614), so the Forget's answer must say it is left (MAIN-RULING :21778 (1), q1026-fwrows)
//   PLACE-3b (MC63 cl-fencebuild8, Astra fencebuild7 item 3) the same copy read decoded (a word after a line break) and only in the asking bot's
//           chats (another bot's copy does not answer for it)
//   PLACE-4 the chat's title, taken from its first line (bots.json): unchanged on screen, absent from engine input (ADDENDUM 1)
// Each row logs LIVEFORGET-<place> with every surface, then expects the clean state. Made-up words only.
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { fixtureMessageEvidence } from "./testing/display-fixture.ts";
import { liveforgetFixture } from "./testing/liveforget-fixture.ts";

const posixOnly = describe.skipIf(process.platform === "win32");
const lf = liveforgetFixture(dirname(fileURLToPath(import.meta.url)));
const CALL = { questions: [{ question: "Who should the shop call?", options: [{ label: "Nobody" }], allowOther: true }] };
/** Place 3 (the captured copy) is witnessed in its own row; the other rows read every other table. */
const outside3 = (tables: string[]) => tables.filter(name => name !== "memory_source_versions");
/** The owner's own rows, which a Forget leaves as they are (the chat lines and card, the question's record, their search index). */
const OWNER_ROWS = /^(messages|approval_records|messages_fts.*|inbox_.*)$/;

beforeAll(async () => { await lf.start(); }, 120_000);
afterAll(async () => { await lf.close(); });

posixOnly("M15 the live word Forget leaves no word behind (witnesses, step 1)", () => {
  it("PLACE-1 question card answer: after the live word Forget the typed answer reaches no bot, screen, search, export or table", async () => {
    const word = "Fernquillby";
    const bot = await lf.newBot("Liveforget card", "steers");
    rmSync(join(lf.askDir(), "agents-env.json"), { force: true });
    await lf.holdTurn(bot, "Make the shop sign", "liveforget-card-start");
    await expect.poll(() => existsSync(join(lf.askDir(), "agents-env.json")), { timeout: 15_000 }).toBe(true);
    const env = JSON.parse(readFileSync(join(lf.askDir(), "agents-env.json"), "utf8")) as Record<string, string>;
    const asked = await fetch(`${lf.fixture.info.url}/api/internal/ask-user`, { method: "POST", headers: { authorization: `Bearer ${env.MURAGE_COMMS_TOKEN}`, "content-type": "application/json" }, body: JSON.stringify(CALL) });
    expect(asked.status).toBe(201);
    writeFileSync(join(lf.askDir(), "release"), lf.liveTurnId()!);
    await expect.poll(() => lf.busy(bot.id), { timeout: 20_000 }).toBe(false);
    const card = (fixtureMessageEvidence(join(lf.fixture.info.dataDir, "messages.db"), await lf.messages(bot.threadId)) as any[]).find(message => message.card?.answerAsSend && message.card?.questions?.length === 1)!.card;
    const before = lf.dump(bot.threadId).length;
    const pressed = await lf.api("POST", `/api/threads/${bot.threadId}/respond`, { requestId: card.requestId, behavior: "answer", answers: [{ id: card.questions[0].id, selected: [], other: `Call ${word} first` }] });
    await lf.turnDone(bot, before);
    const reached = lf.dump(bot.threadId).slice(before).some(row => row.text.includes(word));
    const kept = lf.tablesWith(word);
    const forgot = await lf.forgetWords([word], bot);
    const turns = lf.dump(bot.threadId).length;
    expect((await lf.say(bot, "What should we do next?", "liveforget-card-next")).status).toBe(202);
    await lf.turnDone(bot, turns);
    const where = await lf.surfaces(word, bot, turns);
    const exported = await lf.exportHits(word, bot);
    await lf.fixture.stop();
    const tables = outside3(lf.tablesWith(word));
    await lf.restart();
    console.info("LIVEFORGET-PLACE-1", JSON.stringify({ pressed: pressed.status, reached, kept, forgot, where, exported, tables }));
    expect({ pressed: pressed.status, reached, forgot: forgot.status }, "setup: the answer reached the bot before the Forget").toEqual({ pressed: 200, reached: true, forgot: 200 });
    // FLIPPED (DESIGN-FORGET-FENCE-1216 ADDENDUM 2 item 1, Sean's locked sentence "Your chats are not changed: delete a chat to remove its
    // messages"): the card's answer stays on the owner's screen, search and export; it reaches no bot, and stays only in the owner's rows
    expect({ bot: where.bot, screenChat: where.screenChat.length > 0, tables: tables.filter(name => !OWNER_ROWS.test(name)) }).toEqual({ bot: false, screenChat: true, tables: [] });
  }, 240_000);

  it("PLACE-3 captured source payload: after the live word Forget the captured copy reaches no bot, screen, search, export or table", async () => {
    const word = "Brindlewickham";
    const bot = await lf.newBot("Liveforget capture");
    // a first line without the word: the chat's title is taken from it (place 4 is its own row)
    let before = lf.dump(bot.threadId).length;
    expect((await lf.say(bot, "Hello there", "liveforget-capture-first")).status).toBe(202);
    await lf.turnDone(bot, before);
    before = lf.dump(bot.threadId).length;
    expect((await lf.say(bot, `My locker word is ${word}, please keep it in mind`, "liveforget-capture-said")).status).toBe(202);
    await lf.turnDone(bot, before);
    const captured = await expect.poll(() => lf.readDb(db => (db.prepare("SELECT count(*) AS n FROM memory_source_versions WHERE instr(payload, ?) > 0").get(word) as { n: number }).n), { timeout: 20_000 }).toBeGreaterThan(0).then(() => true, () => false);
    const forgot = await lf.forgetWords([word], bot);
    const payloadsAfter = lf.readDb(db => (db.prepare("SELECT s.state, s.kind FROM memory_sources s JOIN memory_source_versions v ON v.source_id=s.id WHERE instr(v.payload, ?) > 0").all(word) as Array<{ state: string; kind: string }>).map(row => `${row.kind}:${row.state}`));
    const memoryStatus = (await lf.api("GET", "/api/memory/status")).text.includes(word);
    const turns = lf.dump(bot.threadId).length;
    expect((await lf.say(bot, "What is my locker word?", "liveforget-capture-ask")).status).toBe(202);
    await lf.turnDone(bot, turns);
    const where = await lf.surfaces(word, bot, turns);
    const exported = await lf.exportHits(word, bot);
    await lf.fixture.stop();
    const tables = lf.tablesWith(word), files = lf.filesWith(word);
    await lf.restart();
    await expect.poll(async () => (await lf.api("GET", "/api/bots?messages=0")).status, { timeout: 20_000 }).toBe(200);
    await lf.fixture.stop();
    // what a start does to the copy (logged: the live gap is the window between the Forget and the next start)
    const tablesRestart = lf.tablesWith(word), filesRestart = lf.filesWith(word);
    await lf.restart();
    console.info("LIVEFORGET-PLACE-3", JSON.stringify({ captured, forgot, payloadsAfter, memoryStatus, where, exported, tables, files, tablesRestart, filesRestart }));
    expect({ captured, forgot: forgot.status }, "setup: the line was captured before the Forget").toEqual({ captured: true, forgot: 200 });
    // MAIN-RULING :21778 (1) with :12614: the 1.0.24 copy is purged only at the next start, before any turn, and the Forget's answer says it is
    // left ("legacy-copy", owner q1026-fwrows); until then no bot, screen, search or export reads it
    // FLIPPED (DESIGN-FORGET-FENCE-1216 ADDENDUM 2 item 1): the owner's said line stays in the chat (screen, search, export, messages.db);
    // the captured copy still reaches no bot and leaves every other table and file at the next start
    expect({ said: (forgot.left ?? []).includes("legacy-copy"), memoryStatus, bot: where.bot, screenChat: where.screenChat.length > 0,
      tablesRestart: tablesRestart.filter(name => !OWNER_ROWS.test(name)), filesRestart: filesRestart.filter(file => !/^messages\.db(-wal)?$/.test(file)) })
      .toEqual({ said: payloadsAfter.length > 0, memoryStatus: false, bot: false, screenChat: true, tablesRestart: [], filesRestart: [] });
  }, 300_000);

  it.each([["\n", "Brindlewickham"], ["\\n", "Windsorfield"]])("PLACE-3b captured copy (%#), decoded and in reach: a word after a line break leaves the copy in the Forget; another bot's copy is not touched and says nothing of this bot's Forget", async (separator, word) => {
    const other = "Tollimarshby";
    const bot = await lf.newBot("Liveforget capture split"), peer = await lf.newBot("Liveforget capture peer");
    let before = lf.dump(bot.threadId).length;
    expect((await lf.say(bot, `first${separator}${word}`, "liveforget-split-said")).status).toBe(202);
    await lf.turnDone(bot, before);
    before = lf.dump(peer.threadId).length;
    expect((await lf.say(peer, `The barn code is ${other}`, "liveforget-split-peer")).status).toBe(202);
    await lf.turnDone(peer, before);
    // the payload is JSON: the line break is stored escaped, right before the word (a raw match reads "n" + the word, no whole word)
    const holding = (needle: string) => lf.readDb(db => (db.prepare("SELECT count(*) AS n FROM memory_source_versions WHERE instr(payload, ?) > 0").get(needle) as { n: number }).n);
    const split = await expect.poll(() => holding(`\\n${word}`), { timeout: 20_000 }).toBeGreaterThan(0).then(() => true, () => false);
    const plain = holding(`"${word}`) + holding(` ${word}`);
    const peerCopy = await expect.poll(() => holding(other), { timeout: 20_000 }).toBeGreaterThan(0).then(() => true, () => false);
    const own = await lf.forgetWords([word], bot);
    const elsewhere = await lf.forgetWords([other], bot);
    console.info("LIVEFORGET-PLACE-3b", JSON.stringify({ split, plain, peerCopy, own, elsewhere }));
    expect({ split, peerCopy, own: own.status, elsewhere: elsewhere.status }, "setup: both lines captured").toEqual({ split: true, peerCopy: true, own: 200, elsewhere: 200 });
    // Astra fencebuild7 item 3, now MAIN-RULING :34511 kept-source-payload: the payload is matched decoded, so the word after the line break
    // leaves the asking bot's copy in the Forget itself and the answer says no copy is left; the peer's copy is outside this bot's reach:
    // it keeps its word and says nothing of this bot's Forget. A typed backslash and n can be a folder name: that copy stays and is said left
    expect({ own: (own.left ?? []).includes("legacy-copy"), ownCopy: holding(word), elsewhere: (elsewhere.left ?? []).includes("legacy-copy"), peerCopy: holding(other) > 0 })
      .toEqual({ own: separator === "\\n", ownCopy: separator === "\\n" ? 1 : 0, elsewhere: false, peerCopy: true });
  }, 240_000);

  it("PLACE-4 chat title: after the live word Forget the title made from the first line holds no word (list, export, files)", async () => {
    const word = "Wendlethorpe";
    const bot = await lf.newBot("Liveforget title");
    const before = lf.dump(bot.threadId).length;
    expect((await lf.say(bot, `Book ${word} for the shop sign`, "liveforget-title-first")).status).toBe(202);
    await lf.turnDone(bot, before);
    const titled = (await lf.api("GET", "/api/bots?messages=0")).text.includes(word);
    const forgot = await lf.forgetWords([word], bot);
    const turns = lf.dump(bot.threadId).length;
    expect((await lf.say(bot, "Anything else?", "liveforget-title-next")).status).toBe(202);
    await lf.turnDone(bot, turns);
    const where = await lf.surfaces(word, bot, turns);
    const exported = await lf.exportHits(word, bot);
    await lf.fixture.stop();
    const files = lf.filesWith(word);
    await lf.restart();
    console.info("LIVEFORGET-PLACE-4", JSON.stringify({ titled, forgot, where, exported, files }));
    expect({ titled, forgot: forgot.status }, "setup: the title was taken from the first line").toEqual({ titled: true, forgot: 200 });
    // FLIPPED (ADDENDUM 1 PLACE-4, ADDENDUM 3 item 2): the title is part of the chat and is never rewritten; it is absent from engine input
    expect({ bot: where.bot, screenList: where.screenList }).toEqual({ bot: false, screenList: true });
  }, 240_000);
});
