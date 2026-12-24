// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// FORGET FENCE, delayed D7 (DESIGN-FENCEPOST-1216 C) through a started server: Send again on a chat resend row sends only the row's id and a
// send id; the server reads the words from the line the row names. Owners: these witnesses and the fix they prove (store.ts resendNoteSource,
// index.ts resendNoteGuard + the /api/bots/:id/messages resendNote body, send-store.ts AcceptInput.guard) = MC63 (cl-fencepost2/3); the fixture
// = testing/liveforget-fixture.ts (cl-liveforget2; its afterfence engine = MC63 cl-fencebuild7); the live word Forget = q1025-memraw-forget.
// OPEN NO-OWNER: none.
//   D7-HELD    a turn ends with the resend row; a Forget records the owner's line; Send again by reference answers 409 forget_held, no new
//              send, no new line, the engine never gets the words again (base: the route has no reference Send again, so no 409 code)
//   D7-ONCE    clean line: the press is accepted, a retry of the same send id (a lost answer) is that one send (exactly one replacement line),
//              and a second press with a new send id is refused 409 resend_used (base: no reference Send again)
// Made-up words only.
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { liveforgetFixture, type Bot } from "./testing/liveforget-fixture.ts";

const posixOnly = describe.skipIf(process.platform === "win32");
const lf = liveforgetFixture(dirname(fileURLToPath(import.meta.url)));
beforeAll(async () => { await lf.start(); }, 120_000);
afterAll(async () => { await lf.close(); });
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const isResend = (message: any) => message.memoryNote === "resend";
const sends = (bot: Bot) => lf.readDb(db => (db.prepare("SELECT COUNT(*) AS n FROM owner_sends WHERE thread_id=?").get(bot.threadId) as { n: number }).n);
const ownerLines = async (bot: Bot, text: string) => (await lf.messages(bot.threadId)).filter(message => message.role === "user" && (message.text ?? "").trim() === text).length;
const engineHas = (bot: Bot, from: number, text: string) => lf.dump(bot.threadId).slice(from).filter(row => row.text.includes(text) || (row.system ?? "").includes(text)).length;
/** Send again by reference, as the client sends it: the row's id and a send id, no words. */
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

posixOnly("the Forget fence, delayed D7 (Send again by reference)", () => {
  it("D7-HELD Forget, then Send again on the resend row: 409 forget_held, nothing sent, no line, no engine input", async () => {
    const word = "Quillithorpe";
    const line = `Fixture: send ${word} the ledger`;
    const { bot, resend } = await lineWithResendRow("Fence d7 held", line);
    const forgot = await lf.forgetWords([word], bot);
    expect({ forgot: forgot.status, messages: (forgot.messages ?? 0) > 0 }, "setup: the Forget recorded the line").toEqual({ forgot: 200, messages: true });
    const sendsBefore = sends(bot), engineBefore = lf.dump(bot.threadId).length;
    const press = await pressByRef(bot, resend.id, "fence-d7-held-press");
    await sleep(1_500);
    const result = { press: [press.status, press.body?.code], sent: sends(bot) - sendsBefore, engineWord: engineHas(bot, engineBefore, word), busy: await lf.busy(bot.id) };
    console.info("FENCE-D7-HELD", JSON.stringify(result));
    expect(result).toEqual({ press: [409, "forget_held"], sent: 0, engineWord: 0, busy: false });
  }, 180_000);

  it("D7-ONCE a lost answer's retry is the one replacement; a second press is refused resend_used", async () => {
    const line = "Fixture: send the glazier the Brambleworth quote";
    const { bot, resend } = await lineWithResendRow("Fence d7 once", line);
    const sendsBefore = sends(bot), linesBefore = await ownerLines(bot, line);
    const first = await pressByRef(bot, resend.id, "fence-d7-once-press");
    // the answer was lost: the client retries the same send id
    const retry = await pressByRef(bot, resend.id, "fence-d7-once-press");
    await expect.poll(() => lf.busy(bot.id), { timeout: 30_000 }).toBe(false);
    const second = await pressByRef(bot, resend.id, "fence-d7-once-again");
    await sleep(1_500);
    const result = { first: first.status, retry: retry.status, second: [second.status, second.body?.code], sent: sends(bot) - sendsBefore,
      replacements: (await ownerLines(bot, line)) - linesBefore,
      rowUsed: (await lf.messages(bot.threadId)).find(message => message.id === resend.id)?.resendUsed === true };
    console.info("FENCE-D7-ONCE", JSON.stringify(result));
    expect(result).toEqual({ first: 202, retry: 202, second: [409, "resend_used"], sent: 1, replacements: 1, rowUsed: true });
  }, 180_000);
});
