// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// q1026-final (MAIN-RULING :34022/:34051): a word Forget records the line by id and never rewrites it (fencefix1), so the automatic
// Fuigo busy resend's digest does not move. Real route: the owner sends to a busy Fuigo (free 503 with a 7 s retry), a word Forget runs
// during the countdown (the real forgetOne), then no engine turn carries the forgotten words and the busy card stays held with no retry.
// On the real tree the Forget's own Stop (stopBotEverywhere) already ends the pending resend; the recorded-id check in busyResendSource is
// the second fence, proven with that Stop's cancel cut (receipts in the lane's job dir: RED without the check, GREEN with it).
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { setTimeout as sleep } from "node:timers/promises";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { FORGET_HELD_MESSAGE } from "./forget-queues.ts";
import { api, cardOnly, desktop, failure, fixture, flag, refuse, startFixture, words, zero } from "./testing/gateway-busy-resend-fixture.ts";

const due7 = { ...failure, upstream: { http_status: 503, retry_after_s: 7 }, usage: zero };

async function idle(botId: string) {
  await expect.poll(async () => (await api("GET", "/api/bots?messages=0")).bots.find((row: any) => row.id === botId)?.busy ?? false, { timeout: 15_000 }).toBe(false);
}
// Opus M3 (MAIN-RULING :34187 (c)): the needle is proven to match the text the fixture really sends: the refused send (ordinal 1) carried it
function carriedFirst(run: { prompts(): Array<{ ordinal: number; text?: unknown }> }, needle: string) {
  expect(run.prompts().filter(prompt => prompt.ordinal === 1).some(prompt => String(prompt.text).includes(needle)), `setup: the refused send carried "${needle}"`).toBe(true);
}
async function forgetWords(forgotten: string[], bot: { id: string; threadId: string }) {
  rmSync(flag("forget-result.json"), { force: true });
  writeFileSync(flag("forget-request.json"), JSON.stringify({ words: forgotten, reach: { botId: bot.id, threadId: bot.threadId } }));
  await expect.poll(() => existsSync(flag("forget-result.json")), { timeout: 60_000 }).toBe(true);
  return JSON.parse(readFileSync(flag("forget-result.json"), "utf8")) as { status: number; messages?: number };
}

describe("busy resend x word Forget", () => {
  beforeAll(() => startFixture(false, true), 120_000);
  afterAll(async () => { await fixture?.close(); });

  it.each([
    ["a Forget of the sent line's words", undefined, ["answer this fixture"], "answer this fixture"],
    ["a Forget of the QUOTED line's words", "The garnet ledger code is quoted here.", ["garnet ledger"], "garnet ledger"],
  ] as const)("%s during the countdown: no engine turn carries the words and the chip is held", async (_name, quote, forgotten, needle) => {
    const run = await refuse(due7, quote ? { quote } : {});
    await expect.poll(run.scheduled).toBe(true);
    carriedFirst(run, needle);
    await idle(run.bot.id);
    const forgot = await forgetWords([...forgotten], run.bot);
    expect(forgot.status, "the word Forget ran").toBe(200);
    expect(forgot.messages, "the Forget recorded the line").toBeGreaterThan(0);
    await sleep(10_000);
    const after = run.prompts().filter(prompt => prompt.ordinal > 1);
    expect(after.filter(prompt => String(prompt.text).includes(needle)), "an engine turn after the Forget carried the forgotten words").toEqual([]);
    expect(after).toEqual([]);
    expect(await cardOnly(run.bot.threadId)).toEqual([undefined]);
  }, 60_000);

  it.each([
    ["the sent line's words", undefined, ["answer this fixture"], "answer this fixture"],
    ["the QUOTED line's words", "The garnet ledger code is quoted here.", ["garnet ledger"], "garnet ledger"],
  ] as const)("a Forget of %s while the resend waits in its held admission: no engine turn carries the words", async (_name, quote, forgotten, needle) => {
    const run = await refuse(due7, quote ? { quote } : {});
    await expect.poll(run.scheduled).toBe(true);
    carriedFirst(run, needle);
    await idle(run.bot.id);
    rmSync(flag("admission-entered"), { force: true });
    writeFileSync(flag("hold-admission"), "");
    let forgot: { status: number; messages?: number };
    try {
      await expect.poll(() => existsSync(flag("admission-entered")), { timeout: 15_000 }).toBe(true);
      const pending = forgetWords([...forgotten], run.bot);
      await sleep(1_500);
      rmSync(flag("hold-admission"), { force: true });
      forgot = await pending;
    } finally { rmSync(flag("hold-admission"), { force: true }); }
    await sleep(6_000);
    const after = run.prompts().filter(prompt => prompt.ordinal > 1);
    expect(after.filter(prompt => String(prompt.text).includes(needle)), `an engine turn after the Forget (${JSON.stringify(forgot)}) carried the forgotten words`).toEqual([]);
  }, 60_000);
});

// H125s (MAIN-RULING :34187 (g)): after the Forget's Stop puts the busy card back, the card's Send again is an edit of the kept line with
// its original words (src/state/store.tsx editMessage -> POST /api/bots/:id/messages/:messageId/edit -> startDirectEdit). A press on a line
// a Forget recorded (or whose quote it recorded) runs nothing; the control row (a): an unrelated Forget still ends the automatic resend, and
// the owner's one press sends the unchanged line exactly once.
async function pressSendAgain(bot: { id: string; threadId: string }, sendId: string) {
  const source = (await api("GET", `/api/threads/${bot.threadId}/messages?limit=200`)).messages.find((row: any) => row.role === "user" && row.text === words);
  expect(source?.id, "setup: the kept owner line").toBeTruthy();
  const response = await fetch(`${fixture.info.url}/api/bots/${bot.id}/messages/${source.id}/edit`, {
    method: "POST", headers: { ...desktop, "content-type": "application/json" }, body: JSON.stringify({ text: words, threadId: bot.threadId, sendId }) });
  return { status: response.status, body: await response.text() };
}

describe("busy card Send again x word Forget (H125s)", () => {
  beforeAll(() => startFixture(false, true), 120_000);
  afterAll(async () => { await fixture?.close(); });

  it.each([
    ["the sent line's words", undefined, ["answer this fixture"], "answer this fixture"],
    ["the QUOTED line's words", "The garnet ledger code is quoted here.", ["garnet ledger"], "garnet ledger"],
  ] as const)("a Forget of %s during the countdown, then the card's Send again: no engine turn carries the line", async (_name, quote, forgotten, needle) => {
    const run = await refuse(due7, quote ? { quote } : {});
    await expect.poll(run.scheduled).toBe(true);
    carriedFirst(run, needle);
    await idle(run.bot.id);
    const forgot = await forgetWords([...forgotten], run.bot);
    expect({ status: forgot.status, recorded: (forgot.messages ?? 0) > 0 }, "setup: the word Forget ran and recorded the line").toEqual({ status: 200, recorded: true });
    await idle(run.bot.id);
    const press = await pressSendAgain(run.bot, `h125s-${forgotten[0]!.replaceAll(" ", "-")}`);
    await sleep(8_000);
    const after = run.prompts().filter(prompt => prompt.ordinal > 1);
    expect({ carried: after.filter(prompt => JSON.stringify(prompt).includes(needle)).length, turns: after.length },
      `the card's Send again after the Forget (${press.status} ${press.body.slice(0, 160)}) ran the forgotten line`).toEqual({ carried: 0, turns: 0 });
    expect({ status: press.status, body: JSON.parse(press.body) }, "the owner sees the Forget's existing held answer (forget-queues.ts FORGET_HELD_MESSAGE)")
      .toEqual({ status: 409, body: { code: "forget_held", error: FORGET_HELD_MESSAGE } });
  }, 60_000);

  it("control: an unrelated Forget during the countdown ends the automatic resend; the card's one press sends the unchanged line once", async () => {
    const run = await refuse(due7);
    await expect.poll(run.scheduled).toBe(true);
    await idle(run.bot.id);
    const forgot = await forgetWords(["violet harbour"], run.bot);
    expect(forgot.status, "setup: the unrelated Forget ran").toBe(200);
    await sleep(10_000);
    expect(run.prompts().filter(prompt => prompt.ordinal > 1), "no automatic resend after the Forget's Stop").toEqual([]);
    const press = await pressSendAgain(run.bot, "h125s-control-press");
    expect(press.status, press.body.slice(0, 200)).toBe(202);
    await expect.poll(() => run.prompts().filter(prompt => prompt.ordinal > 1).length, { timeout: 15_000 }).toBeGreaterThan(0);
    await sleep(3_000);
    const sent = run.prompts().filter(prompt => prompt.ordinal > 1);
    expect({ turns: sent.length, carried: JSON.stringify(sent).includes("answer this fixture") }, "the press ran the unchanged line exactly once").toEqual({ turns: 1, carried: true });
  }, 60_000);
});
