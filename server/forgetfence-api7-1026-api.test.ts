// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// FORGET FENCE, the arbiter's ONE-BUILD scope (ARB-FENCE6-1216 items 1 and 3) through a started server. Owners: these witnesses = MC63
// (cl-fencebuild7); the fixes they prove (pending-delegations-schema.ts forgetInDelegations + handoff-dispatch.ts launch's Forget hold, store.ts
// claimResend) = MC63 (cl-fencebuild7); the fixture = testing/liveforget-fixture.ts (cl-liveforget2; its afterfence engine and owner reach =
// MC63 cl-fencebuild7); the live word Forget = q1025-memraw-forget. OPEN NO-OWNER: none.
//   W2-DELEG     bot B hands a made-up word to busy bot A, with a clean sibling. B's tool Forget commits while both wait. A is released: no
//                engine prompt and no mirror row holds the word, the held hand-off closes with a word-free receipt and no held row (no Send
//                again), and the clean sibling runs once (base: A's engine gets the words)
//   W2-APPROVAL  moved to forgetfence-deleg8-1026.test.ts (the approval harness; this fixture never presents the contact card)
//   W4-D7        a turn ends with the D7 resend row (Send again); a Forget then records the owner's line it is for: POST resend-used answers
//                {claimed:false} and nothing is sent (base: claimed:true, and the app sends the line's words again)
//   W4-CLEAN     control: a Forget that does not touch the line leaves Send again claimable once
// Made-up words only.
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { liveforgetFixture, type Bot } from "./testing/liveforget-fixture.ts";

const posixOnly = describe.skipIf(process.platform === "win32");
const lf = liveforgetFixture(dirname(fileURLToPath(import.meta.url)));
beforeAll(async () => { await lf.start(); }, 120_000);
afterAll(async () => { await lf.close(); });
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const engineHas = (bot: Bot, from: number, text: string) => lf.dump(bot.threadId).slice(from).filter(row => row.text.includes(text) || (row.system ?? "").includes(text)).length;
const agentsEnv = () => join(lf.askDir(), "agents-env.json");
/** Chat rows outside `except` that hold `word` (the room mirror of a hand-off, any teammate's chat). */
const rowsElsewhere = (word: string, except: string) => lf.readDb(db => (db.prepare("SELECT thread_id AS t FROM messages WHERE thread_id<>? AND (instr(COALESCE(text,''), ?) > 0 OR instr(CAST(json AS TEXT), ?) > 0)").all(except, word, word) as Array<{ t: string }>).map(row => row.t));
const receipts = () => { const file = join(lf.fixture.info.dataDir, "delegation-receipts.json"); return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) as Array<Record<string, any>> : []; };
const handoffRows = (source: string) => lf.readDb(db => db.prepare("SELECT id, phase, started_at, item FROM pending_delegations WHERE source_thread_id=?").all(source) as Array<{ id: string; phase: string; started_at: number | null; item: string }>);

/** A held turn of `bot` (the fake engine's hold file), its live turn id, and the comms token that turn mounted. */
async function heldWithToken(bot: Bot, text: string, sendId: string, others: string[] = []) {
  rmSync(agentsEnv(), { force: true });
  rmSync(join(lf.askDir(), "release"), { force: true });
  writeFileSync(join(lf.askDir(), "hold"), "");
  expect((await lf.say(bot, text, sendId)).status).toBe(202);
  await expect.poll(() => { const live = lf.liveTurnId(); return live !== null && !others.includes(live); }, { timeout: 15_000 }).toBe(true);
  const turnId = lf.liveTurnId()!;
  await expect.poll(() => existsSync(agentsEnv()), { timeout: 15_000 }).toBe(true);
  const env = JSON.parse(readFileSync(agentsEnv(), "utf8")) as Record<string, string>;
  return { turnId, token: env.MURAGE_COMMS_TOKEN!, threadId: env.MURAGE_THREAD_ID ?? bot.threadId };
}
const release = async (bot: Bot, turnId: string) => { writeFileSync(join(lf.askDir(), "release"), turnId); await expect.poll(() => lf.busy(bot.id), { timeout: 30_000 }).toBe(false); };
async function delegate(from: Bot, held: { token: string; threadId: string }, to: Bot, message: string) {
  const response = await fetch(`${lf.fixture.info.url}/api/internal/delegate-bot`, { method: "POST", headers: { authorization: `Bearer ${held.token}`, "content-type": "application/json" },
    body: JSON.stringify({ fromBotId: from.id, fromThreadId: held.threadId, toBotId: to.id, message, depth: 0 }) });
  const body = await response.json() as Record<string, any>;
  expect(response.status, `setup: delegate answered ${response.status} ${JSON.stringify(body)}`).toBe(200);
  return body;
}

posixOnly("the Forget fence, ONE-BUILD scope (ARB-FENCE6 items 1 and 3)", () => {
  it.each([" ", "\\n", ": the list\\n\\n"])("W2-DELEG a hand-off waiting on a busy teammate when the sender's Forget commits never carries the words: no prompt, no mirror row, a word-free receipt, no Send again; the clean sibling runs once (%#)", async separator => {
    const word = "Thrandlecombe";
    const mate = await lf.newBot("Fence7 mate"), lead = await lf.newBot("Fence7 lead");
    await lf.holdTurn(mate, "Fixture: sort the crates", "fence7-w2-mate-start");
    const mateTurn = lf.liveTurnId()!;
    const from = lf.dump(mate.threadId).length;
    const held = await heldWithToken(lead, "Fixture: plan the week", "fence7-w2-lead-start", [mateTurn]);
    const asked = await delegate(lead, held, mate, `Fixture: ask${separator}${word} about the barn roof`);
    const clean = await delegate(lead, held, mate, "Fixture: count the clean barrels");
    await release(lead, held.turnId);
    await expect.poll(() => handoffRows(lead.threadId).length, { timeout: 15_000 }).toBe(2);
    const forgot = await lf.forgetWords([word], lead);
    const rowsAfterForget = handoffRows(lead.threadId).map(row => ({ phase: row.phase, words: row.item.includes(word) }));
    await release(mate, mateTurn);
    await expect.poll(() => engineHas(mate, from, "count the clean barrels"), { timeout: 30_000 }).toBeGreaterThan(0);
    await expect.poll(() => lf.busy(mate.id), { timeout: 30_000 }).toBe(false);
    await sleep(3_000);
    const mine = receipts().filter(receipt => receipt.sourceThreadId === lead.threadId);
    const result = {
      forgot: forgot.status, left: (forgot.left ?? []).includes("messages"), asked, clean, rowsAfterForget, receipts: mine, rowsLeft: handoffRows(lead.threadId),
      engineWord: engineHas(mate, from, word), engineHeldLine: engineHas(mate, from, "about the barn roof"), engineClean: engineHas(mate, from, "count the clean barrels"),
      mirror: rowsElsewhere(word, lead.threadId), dump: lf.dump(mate.threadId).slice(from).map(row => row.text.slice(-160)),
    };
    console.info("FENCE7-W2-DELEG", JSON.stringify(result));
    expect({ forgot: result.forgot, queued: [asked.queued, clean.queued] }, "setup: both hand-offs queued and the Forget ran").toEqual({ forgot: 200, queued: [true, true] });
    expect({
      engineWord: result.engineWord, engineHeldLine: result.engineHeldLine, engineClean: result.engineClean, mirror: result.mirror,
      // the waiting row itself keeps no word on disk once the Forget committed (pending_delegations.item, the place's scrub); one the
      // Forget cannot tell from a folder name stays as it was, held, and the answer says messages are left (MAIN r1712)
      left: result.left,
      storedWords: rowsAfterForget.filter(row => row.words).length,
      receiptWords: mine.filter(receipt => JSON.stringify(receipt).includes(word)).length,
      // the held one is closed (a receipt, no row left): never held for the owner's Send again
      heldRows: result.rowsLeft.filter(row => row.phase === "started" && row.started_at === null).length,
      closed: mine.filter(receipt => receipt.status === "cancelled").length,
    }).toEqual({ engineWord: 0, engineHeldLine: 0, engineClean: 1, mirror: [], left: separator !== " ", storedWords: separator === " " ? 0 : 1, receiptWords: 0, heldRows: 0, closed: 1 });
  }, 240_000);

  // W2-APPROVAL runs in forgetfence-deleg8-1026.test.ts (Astra fencebuild7 item 4, MC63 cl-fencebuild8): this fixture never presents the contact
  // card, so the case uses the approval harness of delegations.test.ts and requires an accepted allow and a cancelled receipt

  /** A turn on the afterfence engine that ends with the one D7 resend row, then (optionally) a Forget, then Send again's claim. */
  async function resendThenClaim(name: string, line: string, forget: string[]) {
    const bot = await lf.newBot(name, "afterfence", null);
    expect((await lf.say(bot, line, `${name.replace(/\W/g, "-")}-send`)).status).toBe(202);
    const isResend = (message: any) => message.memoryNote === "resend";
    await expect.poll(async () => (await lf.messages(bot.threadId)).filter(isResend).length, { timeout: 30_000 }).toBe(1);
    await expect.poll(() => lf.busy(bot.id), { timeout: 30_000 }).toBe(false);
    const resend = (await lf.messages(bot.threadId)).find(isResend)!;
    const forgot = await lf.forgetWords(forget, bot);
    const sends = () => lf.readDb(db => (db.prepare("SELECT COUNT(*) AS n FROM owner_sends WHERE thread_id=?").get(bot.threadId) as { n: number }).n);
    const sendsBefore = sends();
    const claim = await lf.api("POST", `/api/threads/${bot.threadId}/messages/${resend.id}/resend-used`, {});
    await sleep(1_000);
    const result = { forgot, resendOf: resend.resendOf, claim: [claim.status, claim.body], sendsBefore, sendsAfter: sends() };
    console.info("FENCE7-W4", name, JSON.stringify(result));
    return result;
  }

  it("W4-D7 Send again on the resend row of a line a Forget recorded is refused: claimed false, nothing sent", async () => {
    const word = "Pendrabollow";
    const done = await resendThenClaim("Fence7 resend held", `Fixture: send ${word} the invoice`, [word]);
    expect({ forgot: done.forgot.status, messages: (done.forgot.messages ?? 0) > 0, resendOf: typeof done.resendOf?.messageId }, "setup: the Forget recorded the line").toEqual({ forgot: 200, messages: true, resendOf: "string" });
    expect({ claim: done.claim, sent: done.sendsAfter - done.sendsBefore }).toEqual({ claim: [200, { claimed: false }], sent: 0 });
  }, 180_000);

  it("W4-D7 pasted message", async () => {
    const done = await resendThenClaim("Fence7 pasted", 'Fixture: {"place":"Visit\\nBrookmere"}', ["Brookmere"]);
    expect(done.forgot.status).toBe(200);
    expect(done.claim).toEqual([200, { claimed: false }]);
    expect(done.forgot.messages).toBeGreaterThan(0);
  }, 180_000);

  it("W4-CLEAN control: a Forget that does not touch the line leaves Send again claimable once", async () => {
    const done = await resendThenClaim("Fence7 resend clean", "Fixture: send the plumber the invoice", ["Wobblethorne"]);
    expect({ forgot: done.forgot.status, claim: done.claim }).toEqual({ forgot: 200, claim: [200, { claimed: true }] });
  }, 180_000);
});
