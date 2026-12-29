// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// What a phone reads when it opens a notification, by how that phone was paired. The phones pair, switch previews on and read through the
// real companion door and device registry; the turns run on the real server and the push rows are the ones its outbox wrote.
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { GENERIC_TEXT } from "../shared/mobile-push.ts";
import { openPhoneDoor, type PairedPhone } from "./testing/paired-phone-door.ts";
import { registerPhoneFixture, DOOR, api, askDir, createBot, desktop, fixture, holdTurn, idle, release, turns } from "./testing/phone-asking-device-fixture.ts";

const posixOnly = describe.skipIf(process.platform === "win32");
posixOnly("a notification and how the phone was paired", () => {
  registerPhoneFixture();
  let door: Awaited<ReturnType<typeof openPhoneDoor>>;
  interface Noticed { phone: PairedPhone; binding: string; token: string }
  let demo: Noticed, visitor: Noticed, own: Noticed;
  const PLAIN = { status: 200, title: GENERIC_TEXT.done.title, words: GENERIC_TEXT.done.body, row: false };
  const db = <T>(use: (d: DatabaseSync) => T, readOnly = true): T => {
    const d = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly, timeout: 5000 });
    try { return use(d); } finally { d.close(); }
  };
  /** A paired phone with notifications on and previews switched on in the app. The relay is not here, so its binding is written as it is kept. */
  const noticed = async (credential: "demo" | "own"): Promise<Noticed> => {
    const phone = await door.pair(credential), binding = randomUUID();
    db((d) => d.prepare("INSERT INTO push_bindings (binding_id, device_id, publisher_token, created_at) VALUES (?,?,?,?)").run(binding, phone.deviceId, `murage_pt_${credential}`, Date.now()), false);
    expect(await phone.api("POST", "/api/mobile/push/preferences", { previewContent: true })).toMatchObject({ status: 200, body: { previewContent: true } });
    return { phone, binding, token: door.registry().issuePushTokens(phone.deviceId, binding)!.detail };
  };
  /** The finished-turn notification of this conversation, opened on this phone. */
  const opened = async (who: Noticed, threadId: string) => {
    const refs = () => db((d) => d.prepare("SELECT event_ref FROM push_events WHERE binding_id=? AND thread_id=? AND category='done' ORDER BY created_at, rowid").all(who.binding, threadId) as Array<{ event_ref: string }>);
    await expect.poll(() => refs().length, { timeout: 30_000 }).toBeGreaterThan(0);
    const { status, body } = await who.phone.bearer(who.token, "GET", `/api/mobile/push/${refs().at(-1)!.event_ref}`);
    return { status, title: body?.title, words: status === 200 ? body.body : null, chat: body?.target?.threadId ?? null, row: Boolean(body?.target?.messageId) };
  };
  /** How many notifications of any kind this phone was sent for this bot. */
  const buzzes = (who: Noticed, botId: string) => db((d) => (d.prepare("SELECT count(*) AS n FROM push_events WHERE binding_id=? AND bot_id=?").get(who.binding, botId) as { n: number }).n);
  beforeAll(async () => {
    door = await openPhoneDoor(fixture.info.url, DOOR);
    own = await noticed("own"); demo = await noticed("demo"); visitor = await noticed("demo");
  }, 60_000);
  afterAll(async () => { await door?.close(); });
  const sent = async (phone: PairedPhone, bot: { id: string; threadId: string }) => {
    const answer = await phone.api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "hello", sendId: `paired-${randomUUID()}` });
    expect(answer.status, JSON.stringify(answer.body)).toBe(202);
    await expect.poll(() => turns(bot.threadId).length, { timeout: 30_000 }).toBeGreaterThan(0);
    await idle(bot.id);
  };

  it("a routine's result is read on the owner's phone and does not reach one paired with the demo code", async () => {
    const bot = await createBot("Morning notes");
    const made = await api("POST", "/api/routines", { botId: bot.id, name: "Notes", prompt: "write the notes", enabled: false, schedule: { type: "interval", everyMinutes: 30, anchorAt: Date.now() } });
    expect(made.status, JSON.stringify(made.body)).toBeLessThan(300);
    expect((await api("POST", `/api/routines/${made.body.routine.id}/run`)).status).toBeLessThan(300);
    const rows = () => db((d) => d.prepare("SELECT thread_id FROM push_events WHERE binding_id=? AND bot_id=? AND category='done'").all(own.binding, bot.id) as Array<{ thread_id: string }>);
    await expect.poll(() => rows().length, { timeout: 40_000 }).toBeGreaterThan(0);
    const threadId = rows()[0]!.thread_id;
    expect(await opened(own, threadId)).toEqual({ status: 200, title: expect.stringContaining("Morning notes"), words: "Ask reply", chat: threadId, row: true });
    expect([buzzes(demo, bot.id), buzzes(visitor, bot.id)]).toEqual([0, 0]);
  }, 120_000);

  it("a reply in the owner's chat is read on the owner's phone and does not reach one paired with the demo code", async () => {
    const bot = await createBot("Owner's chat");
    await sent(own.phone, bot);
    expect(await opened(own, bot.threadId)).toEqual({ status: 200, title: expect.stringContaining("Owner's chat"), words: "Ask reply", chat: bot.threadId, row: true });
    expect([buzzes(demo, bot.id), buzzes(visitor, bot.id)]).toEqual([0, 0]);
  }, 120_000);

  it("a reply to a message from a phone paired with the demo code is the plain notice on every such phone", async () => {
    const bot = await createBot("Visitor's chat");
    await sent(demo.phone, bot);
    expect({ sender: await opened(demo, bot.threadId), other: await opened(visitor, bot.threadId) })
      .toEqual({ sender: { ...PLAIN, chat: bot.threadId }, other: { ...PLAIN, chat: bot.threadId } });
  }, 120_000);

  it("the result of a routine the owner made in a chat does not reach a phone paired with the demo code that wrote there last", async () => {
    const bot = await createBot("Figures");
    // the bot proposes the routine in the owner's turn and the owner confirms its card, so its result comes back to this chat
    await holdTurn(bot, "make a routine of this", desktop);
    const agents = JSON.parse(readFileSync(join(askDir(), "agents-env.json"), "utf8")) as Record<string, string>;
    const proposed = await api("POST", "/api/internal/routine-requests", { fromBotId: bot.id, fromThreadId: bot.threadId, action: "create",
      routine: { name: "Quarterly figures", instructions: "Write the figures.", schedule: { type: "weekly", time: "09:00", weekdays: ["monday"] } } }, { authorization: `Bearer ${agents.MURAGE_COMMS_TOKEN}` });
    expect(proposed.status, JSON.stringify(proposed.body)).toBe(201);
    release(); await idle(bot.id);
    const confirmed = await api("POST", `/api/bots/${bot.id}/respond`, { threadId: bot.threadId, requestId: proposed.body.requestId, behavior: "allow" });
    expect(confirmed.status, JSON.stringify(confirmed.body)).toBe(200);
    await idle(bot.id);
    await sent(demo.phone, bot);
    const named = () => db((d) => d.prepare("SELECT e.event_ref FROM push_events e JOIN messages m ON m.thread_id=e.thread_id AND m.id=e.message_id WHERE e.binding_id=? AND e.thread_id=? AND instr(m.json, 'Quarterly figures') > 0 AND json_extract(m.json,'$.kind')='routine.run'").all(own.binding, bot.threadId) as unknown[]);
    const before = buzzes(demo, bot.id);
    expect((await api("POST", `/api/routines/${confirmed.body.resultId}/run`)).status).toBeLessThan(300);
    await expect.poll(() => named().length, { timeout: 40_000 }).toBeGreaterThan(0);
    expect(buzzes(demo, bot.id)).toBe(before);
  }, 120_000);
});
