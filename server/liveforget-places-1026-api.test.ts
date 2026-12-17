// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// M15 WITNESSES, STEP 1 (no product change; DESIGN-liveforget.md). Owners: these witnesses = cl-liveforget2 (MC63); the live word Forget
// (memory/forget-one.ts, store.ts forgetWordsInChats, message-db.ts forgetSpansInMessages) = q1025-memraw-forget; rulings = MAIN.
// Invariant: once the live word Forget (forgetOne with the tool's reach {botId, threadId}) has answered, the words reach no bot (the next
// turn's text and system prompt, as the engine gets them), no screen (GET /api/bots, GET /api/threads/:id/messages), no search
// (GET /api/search), no export (GET /api/threads/:id/export) and no backup (any table of messages.db or file of the data folder, which a
// backup copies whole). One place per row (owner_sends, place 2, is liveforget-sends-1026-api.test.ts):
//   PLACE-1 a question card's typed answer (R11 as amended by H103 ruling 6 / H211: the card's answers, its question record and its
//           linked owner_sends rows are rewritten, message-db.ts forgetInQuestionAnswer / forgetInQuestionSends)
//   PLACE-3 the captured source payload of a said line (memory_source_versions.payload, memory/capture.ts captureMessage): purged at the
//           next start only (MAIN-RULING :12614), so the Forget's answer must say it is left (MAIN-RULING :21778 (1), q1026-fwrows)
//   PLACE-4 the chat's title, taken from its first line (bots.json; MAIN-RULING :20613 FW35-TITLE, q1026-fwrows)
// Each row logs LIVEFORGET-<place> with every surface, then expects the clean state. Made-up words only.
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { fixtureMessageEvidence } from "./testing/display-fixture.ts";
import { CLEAN, liveforgetFixture } from "./testing/liveforget-fixture.ts";

const posixOnly = describe.skipIf(process.platform === "win32");
const lf = liveforgetFixture(dirname(fileURLToPath(import.meta.url)));
const CALL = { questions: [{ question: "Who should the shop call?", options: [{ label: "Nobody" }], allowOther: true }] };
/** Place 3 (the captured copy) is witnessed in its own row; the other rows read every other table. */
const outside3 = (tables: string[]) => tables.filter(name => name !== "memory_source_versions");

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
    expect({ where, tables }).toEqual({ where: CLEAN, tables: [] });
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
    expect({ said: (forgot.left ?? []).includes("legacy-copy"), memoryStatus, where, tablesRestart, filesRestart })
      .toEqual({ said: payloadsAfter.length > 0, memoryStatus: false, where: CLEAN, tablesRestart: [], filesRestart: [] });
  }, 300_000);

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
    expect({ where, files }).toEqual({ where: CLEAN, files: [] });
  }, 240_000);
});
