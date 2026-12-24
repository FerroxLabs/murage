// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// FORGET FENCE, delayed D7 after Astra's BLOCK on fix/fenceg1 (_small/REVIEW-FENCEG1-ASTRA-1216.md items 1 and 3), through a started server.
// Owners: these witnesses and the fixes they prove (index.ts resendNoteShown + resendNoteGuard, acceptBotSend skipFreshQuestion) = MC63
// (cl-fencefix1); the D7 route = MC63 (cl-fencepost2/3); the fixture = testing/liveforget-fixture.ts (cl-liveforget2); the question answer
// route = decision/implementation.ts (q1026 question lane). OPEN NO-OWNER: none.
//   D7-HIDDEN  a signed (desktop) turn ends with the resend row; a door reader in the unsigned context, which is not shown that turn
//              (transcript-page.ts senderWithheld), presses Send again by the row's id: 409 resend_unavailable, nothing sent, no copied line.
//              Control: the signed context's own press is accepted. (base: the route copies the hidden line into a new turn, 202)
//   D7-QUESTION with a fresh two-part free-text question open in the chat, Send again by reference is a send that takes the row's one-use
//              claim: the first press never becomes a saved answer part, and a second press is 409 resend_used. (base: the first press is
//              saved as answer one and answered 202 with the row unused; the second press supplies answer two)
// Made-up words only.
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { liveforgetFixture, type Bot } from "./testing/liveforget-fixture.ts";
import { raiseLevel } from "./testing/raise-level.ts";

const posixOnly = describe.skipIf(process.platform === "win32");
const lf = liveforgetFixture(dirname(fileURLToPath(import.meta.url)));
beforeAll(async () => { await lf.start(); }, 120_000);
afterAll(async () => { await lf.close(); });
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const isResend = (message: any) => message.memoryNote === "resend";
const sends = (bot: Bot) => lf.readDb(db => (db.prepare("SELECT COUNT(*) AS n FROM owner_sends WHERE thread_id=?").get(bot.threadId) as { n: number }).n);
/** The owner's lines in the chat holding `text` (a copy made by Send again is one more). */
const ownerLines = async (bot: Bot, text: string) => (await lf.messages(bot.threadId)).filter(message => message.role === "user" && String(message.text ?? "").includes(text)).length;
/** A door request in the unsigned context (no paired-profile proof), or the signed one (with it). */
const door = (signed: boolean): Record<string, string> => {
  const token = String(process.env.MURAGE_TEST_DOOR_TOKEN);
  return { "x-murage-companion": "1", "x-murage-door-token": token, "x-murage-companion-token": token, ...(signed ? { "x-murage-paired-profile": token } : {}) };
};
async function doorPress(headers: Record<string, string>, bot: Bot, noteId: string, sendId: string) {
  const response = await fetch(`${lf.fixture.info.url}/api/bots/${bot.id}/messages`, { method: "POST", headers: { ...headers, "content-type": "application/json" },
    body: JSON.stringify({ threadId: bot.threadId, sendId, resendNote: noteId }) });
  const text = await response.text();
  let body: any = {};
  try { body = text ? JSON.parse(text) : {}; } catch { body = { text }; }
  return { status: response.status, body };
}
const pressByRef = (bot: Bot, noteId: string, sendId: string) => lf.api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, sendId, resendNote: noteId });

/** A turn on the afterfence engine that ends with the one D7 resend row, and the row. */
async function lineWithResendRow(name: string, line: string) {
  const bot = await lf.newBot(name, "afterfence", null);
  expect((await lf.say(bot, line, `${name.replace(/\W/g, "-")}-send`)).status).toBe(202);
  await expect.poll(async () => (await lf.messages(bot.threadId)).filter(isResend).length, { timeout: 30_000 }).toBe(1);
  await expect.poll(() => lf.busy(bot.id), { timeout: 30_000 }).toBe(false);
  const resend = (await lf.messages(bot.threadId)).find(isResend)!;
  expect(typeof resend.resendOf?.messageId, "setup: the row names the owner's line").toBe("string");
  return { bot, resend };
}

posixOnly("the Forget fence, delayed D7 after Astra's BLOCK (fencefix1 items 1 and 3)", () => {
  it("D7-HIDDEN a reader not shown the turn cannot copy its line by the row's id; the turn's own context can", async () => {
    const word = "Pellingvarde";
    const { bot, resend } = await lineWithResendRow("Fencefix d7 hidden", `Fixture: hand ${word} the rota`);
    const sendsBefore = sends(bot), linesBefore = await ownerLines(bot, word);
    const hidden = await doorPress(door(false), bot, resend.id, "fencefix1-d7-hidden-press");
    await sleep(1_500);
    const refused = { press: [hidden.status, hidden.body?.code], sent: sends(bot) - sendsBefore, copies: (await ownerLines(bot, word)) - linesBefore,
      rowUsed: (await lf.messages(bot.threadId)).find(message => message.id === resend.id)?.resendUsed === true };
    // control: the context the turn was written in (the owner's signed profile) is shown it, and its press is the one replacement send
    const own = await doorPress(door(true), bot, resend.id, "fencefix1-d7-own-press");
    await expect.poll(() => lf.busy(bot.id), { timeout: 30_000 }).toBe(false);
    const result = { refused, own: own.status, ownSent: sends(bot) - sendsBefore };
    console.info("FENCEFIX1-D7-HIDDEN", JSON.stringify(result));
    expect(result).toEqual({ refused: { press: [409, "resend_unavailable"], sent: 0, copies: 0, rowUsed: false }, own: 202, ownSent: 1 });
  }, 180_000);

  it("D7-QUESTION with a two-part free-text question open, Send again by reference is one claimed send, never an answer part", async () => {
    const line = "Fixture: ask the Thornquill depot for the crates";
    const { bot, resend } = await lineWithResendRow("Fencefix d7 question", line);
    // the chat's engine moves to one with the agents server, and a live turn asks a fresh two-part free-text question (ask_user)
    expect((await lf.api("PATCH", `/api/bots/${bot.id}`, { modelSelection: { instanceId: "steers", model: "ask-1" } })).status).toBe(200);
    expect((await raiseLevel((method, path, body) => lf.api(method, path, body), bot.id, { fullAccess: true, acknowledgeFullAccess: true, noLimits: true, acknowledgeNoLimits: true })).status).toBe(200);
    const ask = lf.askDir();
    for (const file of ["hold", "live", "release", "agents-env.json"]) rmSync(join(ask, file), { force: true });
    writeFileSync(join(ask, "hold"), "");
    expect((await lf.say(bot, "Fixture: plan the depot run", "fencefix1-d7-question-turn")).status).toBe(202);
    await expect.poll(lf.liveTurnId, { timeout: 15_000 }).not.toBeNull();
    await expect.poll(() => existsSync(join(ask, "agents-env.json")), { timeout: 15_000 }).toBe(true);
    const turnId = lf.liveTurnId()!;
    const env = JSON.parse(readFileSync(join(ask, "agents-env.json"), "utf8")) as Record<string, string>;
    const question = { questions: [
      { question: "Who should the depot call?", options: [{ label: "Nobody" }], allowOther: true },
      { question: "When should it call?", options: [{ label: "Today" }], allowOther: true },
    ] };
    const asked = await fetch(`${lf.fixture.info.url}/api/internal/ask-user`, { method: "POST", headers: { authorization: `Bearer ${env.MURAGE_COMMS_TOKEN}`, "content-type": "application/json" }, body: JSON.stringify(question) });
    expect(asked.status, "setup: the question is open").toBe(201);
    const first = await pressByRef(bot, resend.id, "fencefix1-d7-question-a");
    const second = await pressByRef(bot, resend.id, "fencefix1-d7-question-b");
    writeFileSync(join(ask, "release"), turnId);
    await expect.poll(() => lf.busy(bot.id), { timeout: 30_000 }).toBe(false);
    const rows = await lf.messages(bot.threadId);
    const result = {
      first: [first.status, first.body?.questionAnswered === true], second: [second.status, second.body?.code ?? (second.body?.questionAnswered === true ? "answered" : null)],
      rowUsed: rows.find(message => message.id === resend.id)?.resendUsed === true,
      // no owner line holds the question layout: no answer part was saved or sent from the resend
      answerLines: rows.filter(message => message.role === "user" && String(message.text ?? "").includes("\"Who should the depot call?\"")).length,
    };
    console.info("FENCEFIX1-D7-QUESTION", JSON.stringify(result));
    expect(result).toEqual({ first: [202, false], second: [409, "resend_used"], rowUsed: true, answerLines: 0 });
  }, 180_000);
});
