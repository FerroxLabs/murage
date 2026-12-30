// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// PHONESHARED-1028 through the real server, two promises to the owner. At Ask, the phone keeps its own time after Allow on the computer: 120
// seconds for an answer, then the time to report back, and the line in the chat when either runs out. And the last bot that was shared cannot
// be deleted before the computer itself is marked. The rows run in order: the computer is unmarked until the last one.
import { once } from "node:events";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { OWN_WRITE_APPLY_MS } from "./own-write-holds.ts";
import { OWN_WRITE_COPY } from "../shared/own-write-card.ts";
import { PHONE_COPY } from "./phones/copy.ts";
import { registerPhoneFixture, CAL, PHONE_B, api, askDir, createBot, desktop, finish, fixture, holdTurn, idle, jobsEnv, messages, noLimits, release, restartClean } from "./testing/phone-asking-device-fixture.ts";

const posixOnly = describe.skipIf(process.platform === "win32");
type Bot = { id: string; threadId: string };
const EVENT = { id: "ev-1", title: "HERON-CANARY", start: "2026-10-27T09:00:00-07:00", end: "2026-10-27T09:15:00-07:00", allDay: false, calendar: "Work", location: "Room 4", notes: "Bring the numbers" };
const phone = (method: string, path: string, body?: unknown) => api(method, `/api/phones/self/jobs${path}`, body, jobsEnv(PHONE_B));
const callWith = (token: string | undefined) => api("POST", "/api/internal/device/call", CAL, { authorization: `Bearer ${token}` });
const offered = async (bot: Bot) => ((await phone("GET", "")).body.jobs ?? []).find((job: any) => job.bot?.id === bot.id);
const offerFor = async (bot: Bot) => { let offer: any; await expect.poll(async () => (offer = await offered(bot)) !== undefined, { timeout: 20000 }).toBe(true); return offer; };
const lease = async (offer: any) => (await phone("POST", `/${offer.operationId}/lease`, { offerId: offer.offerId })).body;
const answer = (offer: any, leaseToken: string) => phone("POST", `/${offer.operationId}/result`, { leaseToken, ok: true, result: { events: [EVENT], truncated: false } });
const lineIn = async (threadId: string, text: string) => (await messages(threadId)).filter((m) => m.tool?.name === text).length;
/** The computer's own "check the result" lines for changes it could not finish. */
const checkLines = async (threadId: string) => (await messages(threadId)).filter((m) => m.kind === "text" && m.text?.endsWith(`: ${OWN_WRITE_COPY.unknown}.`)).length;
const mayHaveRunLines = async (threadId: string) => (await messages(threadId)).filter((m) => m.kind === "text" && m.text === PHONE_COPY.mayHaveRun).length;
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
/** The held turn at Ask calls the phone, and the owner presses Allow on the computer. */
const allowedAtAsk = async (bot: Bot, token: string | undefined) => {
  const known = new Set((await messages(bot.threadId)).map((m) => m.card?.requestId));
  const call = callWith(token);
  let own: any;
  await expect.poll(async () => { own = (await messages(bot.threadId)).find((m) => m.card?.kind === "own-write" && !known.has(m.card.requestId))?.card; return own?.writer?.state; }, { timeout: 20000 }).toBe("waiting");
  void api("POST", `/api/threads/${bot.threadId}/respond`, { threadId: bot.threadId, requestId: own.requestId, behavior: "allow", stateRevision: own.writer.stateRevision }).catch(() => undefined);
  return { call, offer: await offerFor(bot) };
};

posixOnly("the phone's own time at Ask, and the computer's mark (PHONESHARED-1028)", () => {
  registerPhoneFixture();

  it("at Ask the request outlives the limit for Murage's own changes, and an answer after it reaches the bot", async () => {
    const bot = await createBot("Ask slow answer", false);
    const { env } = await holdTurn(bot, "check my calendar", desktop);
    const { call, offer } = await allowedAtAsk(bot, env?.MURAGE_CONTROL_TOKEN);
    await pause(OWN_WRITE_APPLY_MS + 2000);
    const still = await offered(bot);
    expect(still?.operationId).toBe(offer.operationId);
    const taken = await lease(still);
    expect(taken.active).toBe(true);
    expect((await answer(still, taken.leaseToken)).status).toBe(200);
    expect(JSON.stringify((await call).body)).toContain(EVENT.title);
    release(); await idle(bot.id);
  }, 120000);

  it("at Ask nobody answers: the owner's line comes at 120 seconds; the phone takes it and goes silent: the other line", async () => {
    const bot = await createBot("Ask no answer", false);
    const { env } = await holdTurn(bot, "check my calendar", desktop);
    const first = await allowedAtAsk(bot, env?.MURAGE_CONTROL_TOKEN);
    try {
      writeFileSync(join(askDir(), "late-clock"), "120000");
      expect(await lease(first.offer)).toEqual({ active: false });
      expect((await first.call).body.ok).not.toBe(true);
    } finally { rmSync(join(askDir(), "late-clock"), { force: true }); }
    await expect.poll(() => lineIn(bot.threadId, PHONE_COPY.ownerNoAnswer)).toBe(1);
    const before = await checkLines(bot.threadId);
    const second = await allowedAtAsk(bot, env?.MURAGE_CONTROL_TOKEN);
    expect((await lease(second.offer)).active).toBe(true);
    // the phone's real 45 s to report back
    expect((await second.call).body.ok).not.toBe(true);
    expect(await mayHaveRunLines(bot.threadId)).toBe(1);
    expect(await checkLines(bot.threadId)).toBe(before);
    expect(await lineIn(bot.threadId, PHONE_COPY.ownerNoReport)).toBe(0);
    expect(await lineIn(bot.threadId, PHONE_COPY.ownerNoAnswer)).toBe(1);
    release(); await idle(bot.id);
  }, 180000);

  it("at Ask the phone refuses after taking it: the chat gets no line that asks to check", async () => {
    const bot = await createBot("Ask refused", false);
    const { env } = await holdTurn(bot, "check my calendar", desktop);
    const { call, offer } = await allowedAtAsk(bot, env?.MURAGE_CONTROL_TOKEN);
    const taken = await lease(offer);
    expect((await phone("POST", `/${offer.operationId}/result`, { leaseToken: taken.leaseToken, ok: false, code: "denied" })).status).toBe(200);
    expect((await call).body.ok).not.toBe(true);
    release(); await idle(bot.id);
    expect(await mayHaveRunLines(bot.threadId)).toBe(0);
    expect(await checkLines(bot.threadId)).toBe(0);
  }, 120000);

  it("at Ask the computer dies while the phone holds the request: one line after every start", async () => {
    const bot = await createBot("Ask crash", false);
    const { env } = await holdTurn(bot, "check my calendar", desktop);
    const { call, offer } = await allowedAtAsk(bot, env?.MURAGE_CONTROL_TOKEN);
    void call.catch(() => undefined);
    expect((await lease(offer)).active).toBe(true);
    const exited = once(fixture.child, "exit");
    expect(fixture.child.kill("SIGKILL")).toBe(true);
    await exited;
    for (let boot = 1; boot <= 2; boot++) {
      await restartClean();
      expect.soft(await mayHaveRunLines(bot.threadId)).toBe(1);
      expect.soft(await checkLines(bot.threadId)).toBe(0);
    }
  }, 180000);

  it("the start could not save the computer's mark: the last shared bot stays until it can be saved, and after that every request still shows the card", async () => {
    const shared = await createBot("Shared once"), free = await createBot("Never shared"); await noLimits(free);
    expect((await api("PATCH", `/api/bots/${shared.id}/sharing`, { mode: "all" })).status).toBe(200);
    expect((await api("PATCH", `/api/bots/${shared.id}/sharing`, { mode: "none" })).status).toBe(200);
    const onDisk = (run: (db: DatabaseSync) => void) => { const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { timeout: 5000 }); try { run(db); } finally { db.close(); } };
    // as a start whose write of the mark failed leaves it: the bot is marked, the computer is not, and the write still fails
    onDisk((db) => {
      expect(db.prepare("DELETE FROM transcript_index_state WHERE name='bot-shared-ever'").run().changes).toBe(1);
      db.exec("CREATE TRIGGER no_mark BEFORE INSERT ON transcript_index_state WHEN NEW.name='bot-shared-ever' BEGIN SELECT RAISE(ABORT, 'no room'); END");
    });
    const listed = async () => ((await api("GET", "/api/bots?messages=0")).body.bots as Bot[]).some((bot) => bot.id === shared.id);
    try {
      const refused = await api("DELETE", `/api/bots/${shared.id}`);
      expect(refused.status).toBeGreaterThanOrEqual(400);
      expect(refused.body.error).toBe("Murage couldn't save this. Free up some disk space and try again.");
      expect(await listed()).toBe(true);
    } finally { onDisk((db) => db.exec("DROP TRIGGER no_mark")); }
    expect((await api("DELETE", `/api/bots/${shared.id}`)).status).toBeLessThan(300);
    expect(await listed()).toBe(false);
    const { env } = await holdTurn(free, "check my calendar", desktop);
    const call = callWith(env?.MURAGE_CONTROL_TOKEN);
    expect(await offerFor(free)).not.toHaveProperty("permission");
    await finish(free, call);
  }, 120000);
});
