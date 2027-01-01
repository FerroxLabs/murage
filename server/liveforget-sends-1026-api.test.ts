// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// M15 WITNESSES, STEP 1, PLACE-2 owner_sends (no product change; DESIGN-liveforget.md). Owners: these witnesses = cl-liveforget2 (MC63);
// the send store (send-store.ts: accept's Send again at :741/:750, recover(), pendingItem) = q1026-typedstop (r5 merged here); the live word
// Forget (memory/forget-one.ts, message-db.ts forgetSpansInMessages) = q1025-memraw-forget; rulings = MAIN.
// The owner's own line waits in owner_sends (text, prompt, and a fingerprint: the sha256 of the line, its reply, mode and responder, kept
// in owner_sends and in its receipt, send_attempts). The live word Forget rewrites the chat's lines and the question rows only
// (forgetInQuestionSends), so a line that waits keeps the words. Every row is made by the real routes: POST /api/bots/:id/messages (send,
// Send again with the chip's sendId, resend, actionId and stopGen, as the app presses it), POST /api/bots/:id/interrupt (Stop), a real
// restart (recover() holds a stopped line as a chip), GET /api/bots pendingSends (the chip on screen), and the engine's own record of
// what it got. No hand SQL; the tables are only read.
// MAIN's pick (the expected state): the Forget rewrites the waiting line with the same "[forgotten]" mark chats use (text, prompt and a
// fingerprint that no longer names the words), the line then waits for the owner as a chip showing exactly what Send again will send, and
// it is never sent on its own after a rewrite. Nothing is sent or dropped silently.
//   SENDS-1 (liveforget-held-1026-api.test.ts) a steer, Stop (close unconfirmed), restart: held chip; Forget; Send again once, twice, after a second restart
//   SENDS-2 a line waiting behind a live turn at the Forget (the turn goes on and ends after it), then a restart
//   SENDS-3 a line the engine took mid-turn (a steer) at the Forget: it is delivered, so nothing waits. The owner's
//     chat keeps its line (MAIN-RULING 2026-12-17T17:42:42Z: a Forget does not rewrite the owner's chat); memory and the bot have no words
//   SENDS-4 (liveforget-held-1026-api.test.ts) a Forget while Send again of a held chip is in flight (its turn is live)
//   SENDS-5 (MAIN ruling b) three lines waiting, the middle one holds the words: it is held, the other two run in order
// Each row logs LIVEFORGET-SENDS-<n> with every reading, then expects MAIN's pick. Made-up words only.
import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { liveforgetFixture, type Bot } from "./testing/liveforget-fixture.ts";

const posixOnly = describe.skipIf(process.platform === "win32");
const lf = liveforgetFixture(dirname(fileURLToPath(import.meta.url)));
const MARK = "[forgotten]";
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
/** A Forget does not stop the owner's running turn (DESIGN-FORGET-FENCE-1216): the held turn ends as an engine ends it, and so does each turn that drains after it. */
async function freeTurns(bot: Bot) {
  const until = Date.now() + 40_000;
  while (Date.now() < until && await lf.busy(bot.id)) { const id = lf.liveTurnId(); if (id) writeFileSync(join(lf.askDir(), "release"), id); await sleep(300); }
  expect(await lf.busy(bot.id), "the held turn ended").toBe(false);
}

beforeAll(async () => { await lf.start(); }, 120_000);
afterAll(async () => { await lf.close(); });

/** The stored line of a send id and its receipt: does any column hold the word, and does the fingerprint name the original line? */
function stored(bot: Bot, word: string, original: string) {
  const named = createHash("sha256").update(JSON.stringify([original, null, null, null])).digest("hex");
  return lf.readDb(db => {
    const rows = db.prepare("SELECT send_id, status, stopped, text, prompt, fingerprint FROM owner_sends WHERE thread_id=? ORDER BY seq").all(bot.threadId) as Array<{ send_id: string; status: string; stopped: number; text: string | null; prompt: string | null; fingerprint: string }>;
    const receipts = db.prepare("SELECT 1 FROM sqlite_schema WHERE name='send_attempts'").get()
      ? db.prepare("SELECT send_id, phase, fingerprint FROM send_attempts WHERE thread_id=?").all(bot.threadId) as Array<{ send_id: string; phase: string; fingerprint: string }> : [];
    return {
      rows: rows.map(row => ({ sendId: row.send_id, status: row.status, stopped: row.stopped, text: row.text, prompt: row.prompt, fingerprintNames: row.fingerprint === named })),
      wordIn: [...rows.flatMap(row => [row.text, row.prompt].some(value => (value ?? "").includes(word)) ? [`owner_sends:${row.status}`] : []),
        ...rows.filter(row => row.fingerprint === named).map(row => `owner_sends.fingerprint:${row.status}`),
        ...receipts.filter(row => row.fingerprint === named).map(row => `send_attempts.fingerprint:${row.phase}`)],
    };
  });
}
/** The engine's turns and steers after `from` that carry the line (by a phrase the Forget does not touch). */
const sent = (bot: Bot, from: number, phrase: string) => lf.dump(bot.threadId).slice(from).filter(row => row.text.includes(phrase)).map(row => ({ steer: row.steer === true, line: row.text.slice(row.text.lastIndexOf(phrase) - 40) }));
const chipOf = async (bot: Bot, phrase: string) => (await lf.pendingSends(bot.threadId)).filter(item => item.text.includes(phrase));

posixOnly("M15 owner_sends: the live word Forget and a line that waits (witnesses, step 1)", () => {
  // SENDS-1 and SENDS-4 need a held chip, which the fake ask engine cannot make: they run on typedstop's close-hold harness in
  // liveforget-held-1026-api.test.ts.
  it("SENDS-2 a line waiting at the Forget (the running turn ends after it): it is rewritten, held for the owner and not sent on its own, also after a restart", async () => {
    const word = "Quorrelbyne", phrase = "for Friday", line = `Please book ${word} ${phrase}`;
    const bot = await lf.newBot("Liveforget waiting");
    await lf.holdTurn(bot, "Start on the sign", "liveforget-sends-2-start");
    const from = lf.dump(bot.threadId).length;
    expect((await lf.say(bot, line, "liveforget-sends-2-line")).status).toBe(202);
    await expect.poll(async () => (await chipOf(bot, phrase)).length, { timeout: 15_000 }).toBeGreaterThan(0);
    const waiting = await chipOf(bot, phrase);
    const before = stored(bot, word, line);
    const forgot = await lf.forgetWords([word], bot);
    const after = stored(bot, word, line);
    const chipsAfter = await chipOf(bot, phrase);
    await sleep(5_000);
    await freeTurns(bot);
    const sentInSession = sent(bot, from, phrase);
    await lf.fixture.stop();
    await lf.restart();
    await sleep(5_000);
    const chipsRestart = await chipOf(bot, phrase);
    const sentAfterRestart = sent(bot, from, phrase).length - sentInSession.length;
    const end = stored(bot, word, line);
    const where = await lf.surfaces(word, bot, from);
    console.info("LIVEFORGET-SENDS-2", JSON.stringify({ waiting, before, forgot, after, chipsAfter, sentInSession, chipsRestart, sentAfterRestart, end, where }));
    expect({ waiting: waiting.map(chip => [chip.state, chip.text.includes(word)]), forgot: forgot.status }, "setup").toEqual({ waiting: [["queued", true]], forgot: 200 });
    expect({
      wordStored: after.wordIn, endStored: end.wordIn,
      chipAfter: chipsAfter.map(chip => chip.text), chipRestart: chipsRestart.map(chip => [chip.state, chip.text]),
      sentOnItsOwn: sentInSession.length + sentAfterRestart, wordToBot: where.bot,
    }).toEqual({ wordStored: [], endStored: [], chipAfter: [`Please book ${MARK} ${phrase}`], chipRestart: [["refused", `Please book ${MARK} ${phrase}`]], sentOnItsOwn: 0, wordToBot: false });
  }, 300_000);

  it("ESC-PHRASE keeps an ambiguous waiting line as it is, holds it and reports messages pending on replay too", async () => {
    const bot = await lf.newBot("Folder list");
    const line = "Check notes\\rAndy";
    await lf.holdTurn(bot, "Start a list", "waiting-folder-start");
    try {
      expect((await lf.say(bot, line, "waiting-folder-line")).body.queued).toBe(true);
      const body = { action: "notes-forget", phrase: "Andy", idempotencyKey: `${Date.now()}-folder-forget` };
      for (let i = 0; i < 2; i++) {
        const forgot = await lf.api("POST", "/api/memory/action", body);
        expect(forgot.status).toBe(200);
        expect({ answer: forgot.body, waiting: await lf.pendingSends(bot.threadId) }).toMatchObject({
          answer: { stored: false, done: false, pending: expect.arrayContaining(["messages"]) }, waiting: [{ state: "refused", noticeDetail: "forgotten", text: line }],
        });
      }
    } finally { await freeTurns(bot); }
    expect(sent(bot, 1, "Check notes")).toHaveLength(0);
  }, 60_000);

  it.each([
    ["Smith", "Keep it in users\\nSmith", "Keep it in users\\nSmith", true],
    ["Patient [482731]", 'Patient [482731] requested "no calls"', `${MARK} requested "no calls"`, false],
  ])("ESC-WAIT %s in a waiting message never reaches the bot, and only what is certain goes", async (word, line, after, left) => {
    const bot = await lf.newBot("Waiting line");
    await lf.holdTurn(bot, "Start here", `waiting-line-start-${left}`);
    const from = lf.dump(bot.threadId).length;
    try {
      expect((await lf.say(bot, line, `waiting-line-${left}`)).body.queued).toBe(true);
      const forgot = await lf.forgetWords([word], bot);
      expect({ status: forgot.status, left: (forgot.left ?? []).includes("messages") }).toEqual({ status: 200, left });
      expect(await lf.pendingSends(bot.threadId)).toMatchObject([{ state: "refused", noticeDetail: "forgotten", text: after }]);
    } finally { await freeTurns(bot); }
    expect(lf.dump(bot.threadId).slice(from)).toHaveLength(0);
  }, 60_000);

  it("ESC-TYPED a waiting list of files with a trailing comma stays byte for byte, is held and is said to be left", async () => {
    const bot = await lf.newBot("File list");
    const line = String.raw`["notes\randy.txt",]`;
    await lf.holdTurn(bot, "Start here", "waiting-files-start");
    const from = lf.dump(bot.threadId).length;
    try {
      expect((await lf.say(bot, line, "waiting-files-line")).body.queued).toBe(true);
      const forgot = await lf.forgetWords(["Andy"], bot);
      expect({ status: forgot.status, left: (forgot.left ?? []).includes("messages") }).toEqual({ status: 200, left: true });
      expect(await lf.pendingSends(bot.threadId)).toMatchObject([{ state: "refused", noticeDetail: "forgotten", text: line }]);
    } finally { await freeTurns(bot); }
    expect(lf.dump(bot.threadId).slice(from)).toHaveLength(0);
  }, 60_000);

  it("ESC-SEND keeps paths and typed breaks in a waiting message and masks the decoded value", async () => {
    const bot = await lf.newBot("Waiting paths");
    const paths = String.raw`${"C:\\Users"}\randy \\share\randy notes\randy.txt`;
    const pasted = JSON.stringify({ folder: "notes\\randy", name: "hello\nAndy" });
    const line = `${paths} ${pasted} hello\\nAndy`;
    await lf.holdTurn(bot, "Start the list", "waiting-path-start");
    try {
      expect((await lf.say(bot, line, "waiting-path-line")).body.queued).toBe(true);
      const forgot = await lf.forgetWords(["Andy"], bot);
      expect(forgot.status).toBe(200);
      expect(await lf.pendingSends(bot.threadId)).toMatchObject([
        { state: "refused", text: `${paths} ${pasted.replace("Andy", MARK)} hello\\nAndy` },
      ]);
    } finally { await freeTurns(bot); }
  }, 60_000);

  it("ESC-JSON preserves the spelling of untouched escapes and decodes the word before matching", async () => {
    const bot = await lf.newBot("Structured text");
    const line = String.raw`Plan {"path":"notes\\nAndy","stop":"hello\n\u0041ndy","keep":"\u2603"}`;
    await lf.holdTurn(bot, "Start a plan", "waiting-structured-start");
    try {
      expect((await lf.say(bot, line, "waiting-structured-line")).body.queued).toBe(true);
      const forgot = await lf.forgetWords(["Andy"], bot);
      expect(forgot.status).toBe(200);
      expect(await lf.pendingSends(bot.threadId)).toMatchObject([
        { state: "refused", text: line.replace("\\u0041ndy", MARK) },
      ]);
    } finally { await freeTurns(bot); }
  }, 60_000);

  it("SENDS-2 pasted message", async () => {
    const bot = await lf.newBot("Waiting message");
    const line = '📍 {"note":"Go\\nCafé, then\\nCaféteria, again\\u000ACafé","time":"noon\\tFriday"}';
    await lf.holdTurn(bot, "Start on the plan", "waiting-plan-start");
    const from = lf.dump(bot.threadId).length;
    try {
      expect((await lf.say(bot, line, "waiting-plan-visit")).body.queued).toBe(true);
      const forgot = await lf.api("POST", "/api/memory/action", { action: "notes-forget", phrase: "café", idempotencyKey: `${Date.now()}-plan-visit-forget` });
      expect(forgot.status, forgot.text).toBe(200);
      expect(await lf.pendingSends(bot.threadId)).toMatchObject([
        { state: "refused", noticeDetail: "forgotten", text: `📍 {"note":"Go\\n${MARK}, then\\nCaféteria, again\\u000A${MARK}","time":"noon\\tFriday"}` },
      ]);
    } finally { await freeTurns(bot); }
    expect(sent(bot, from, "noon")).toHaveLength(0);
  }, 60_000);

  it("SENDS-3 a line the engine took mid-turn, at the Forget: it is delivered, so no chip waits, its send row keeps no words and it is never sent again", async () => {
    const word = "Ochrevane", phrase = "before noon", line = `Ask ${word} ${phrase}`;
    const bot = await lf.newBot("Liveforget steer", "steers");
    await lf.holdTurn(bot, "Start on the sign", "liveforget-sends-3-start");
    const steer = await lf.say(bot, line, "liveforget-sends-3-line");
    const from = lf.dump(bot.threadId).length;
    const before = stored(bot, word, line);
    const forgot = await lf.forgetWords([word], bot);
    const after = stored(bot, word, line);
    await sleep(5_000);
    await freeTurns(bot);
    const sentAgain = sent(bot, from, phrase);
    const chips = await chipOf(bot, phrase);
    await lf.fixture.stop();
    await lf.restart();
    await sleep(3_000);
    const chipsRestart = await chipOf(bot, phrase);
    const end = stored(bot, word, line);
    const where = await lf.surfaces(word, bot, from);
    console.info("LIVEFORGET-SENDS-3", JSON.stringify({ steer: steer.body, before, forgot, after, sentAgain, chips, chipsRestart, end, where }));
    expect({ steered: steer.body?.steered === true, forgot: forgot.status }, "setup: the engine took the line mid-turn").toEqual({ steered: true, forgot: 200 });
    expect({ wordStored: after.wordIn, endStored: end.wordIn, sentOnItsOwn: sentAgain.length, wordToBot: where.bot, chips: chips.map(chip => chip.text), chipsRestart: chipsRestart.map(chip => chip.text) })
      .toEqual({ wordStored: [], endStored: [], sentOnItsOwn: 0, wordToBot: false, chips: [], chipsRestart: [] });
  }, 300_000);
  it("SENDS-5 (ruling b) three lines waiting, the middle one holds the words: it is held with the rewritten words, the other two keep their order and are sent as today", async () => {
    const word = "Brindlemoor", lines = ["First line north side", `Second ${word} south side`, "Third line east side"];
    const bot = await lf.newBot("Liveforget three");
    await lf.holdTurn(bot, "Start on the sign", "liveforget-sends-5-start");
    const from = lf.dump(bot.threadId).length;
    const accepted = [];
    for (const [at, text] of lines.entries()) accepted.push((await lf.say(bot, text, `liveforget-sends-5-line-${at}`)).status);
    await expect.poll(async () => (await lf.pendingSends(bot.threadId)).length, { timeout: 15_000 }).toBe(3);
    const forgot = await lf.forgetWords([word], bot);
    await expect.poll(() => sent(bot, from, "east side").length, { timeout: 30_000 }).toBeGreaterThan(0).catch(() => undefined);
    await freeTurns(bot);
    await sleep(3_000);
    const got = lf.dump(bot.threadId).slice(from).map(row => row.text).join("\n");
    const chips = await lf.pendingSends(bot.threadId);
    const where = await lf.surfaces(word, bot, from);
    console.info("LIVEFORGET-SENDS-5", JSON.stringify({ accepted, forgot, chips, got: got.slice(-600) }));
    expect({ accepted, forgot: forgot.status }, "setup").toEqual({ accepted: [202, 202, 202], forgot: 200 });
    expect({
      chips: chips.map(chip => [chip.state, chip.text, chip.notice, chip.noticeDetail]),
      first: got.includes("north side"), third: got.includes("east side"), inOrder: got.indexOf("north side") < got.indexOf("east side"),
      middleSent: got.includes("south side"), wordToBot: where.bot,
    }).toEqual({ chips: [["refused", `Second ${MARK} south side`, "refused", "forgotten"]], first: true, third: true, inOrder: true, middleSent: false, wordToBot: false });
  }, 300_000);
});
