// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// A-W6 old Telegram callback leg (DESIGN-CARRIED-A-1026 r4 A3, MAIN-RULING :24719 (3)). Owners: witness = q1026-carried-a;
// ruling = MAIN. On the started server, through the real Telegram intake and the production channel wiring
// (server/index.ts channelApprovalActions): a No limits chief's wipe card is offered to the owner's DM, its held
// evidence is then the other fingerprint version's (as an upgrade from 1.0.25 leaves it); both stale answers are taps.
//   tap Allow on the offer      -> 0 deliveries, the card is replaced by exactly 1 new card;
//   tap Allow on the OLD offer  -> 0 deliveries, the new card stays the one open card;
//   Allow on the new card       -> exactly 1 delivery. It is answered in the app: the replacement presented by the release
//   guard is not offered to the channel (askMessageByRequest still names the old message, server/index.ts:3379 vs :23054),
//   which fails closed and is reported to MAIN, not pinned here.
// The fake Claude CLI never executes the command; a delivery is its 'permission: allowed' line.
import { existsSync, mkdtempSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../../scripts/control-murage.ts";
import { removeTempDir } from "../testing/cleanup.ts";
import { raiseLevel } from "../testing/raise-level.ts";

let fixture: VerificationServer, headers: Record<string, string> = {}, cwd = "";
async function api(method: string, path: string, body?: unknown) {
  const response = await fetch(new URL(path, fixture.info.url), { method,
    headers: { "content-type": "application/json", ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : {} };
}
async function ok(method: string, path: string, body?: unknown) {
  const result = await api(method, path, body);
  if (result.status >= 300) throw new Error(`setup: ${method} ${path} answered ${result.status} ${JSON.stringify(result.body)}`);
  return result.body;
}
const user = { id: 778, is_bot: false };
const chat = { id: 778, type: "private" };
const rows: unknown[] = [];
const push = (update: object) => {
  rows.push(update);
  const dir = join(fixture.info.dataDir, "telegram-fixture");
  writeFileSync(join(dir, "updates.tmp"), JSON.stringify(rows));
  renameSync(join(dir, "updates.tmp"), join(dir, "updates.json"));
};
const lines = (name: string): any[] => {
  const file = join(fixture.info.dataDir, "telegram-fixture", name);
  return existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line)) : [];
};
const channelRuns = async () => ((await ok("GET", "/api/routines")).runs as any[]).filter(run => run.triggerSource === "channel");
const messages = async (threadId: string): Promise<any[]> => (await ok("GET", `/api/threads/${threadId}/messages?limit=80`)).messages;
const delivered = async (threadId: string) => (await messages(threadId)).filter(message => message.text === "permission: allowed").length;
const openCards = async (threadId: string) => (await messages(threadId)).filter(message => message.card?.requestHandle && !message.card.answered && !message.card.dismissed);
const allow = (keyboard: any): string => (keyboard.inline_keyboard as any[]).flat().find((button: any) => /:a$/.test(button.callback_data)).callback_data;
let update = 10;
/** A tap on the offer that `messageId` carries (the fake numbers sent messages 1, 2, ... in sent.jsonl order). */
async function tap(data: string, messageId: number) {
  const answered = lines("callbacks.jsonl").length;
  push({ update_id: ++update, callback_query: { id: `fixture-tap-${update}`, from: user, chat_instance: "fixture-chat", data,
    message: { message_id: messageId, date: 1_700_000_000 + update, chat } } });
  await expect.poll(() => lines("callbacks.jsonl").length, { timeout: 30_000, interval: 200 }).toBe(answered + 1);
}

let chiefId = "";
describe.skipIf(process.platform === "win32")("A-W6 old Telegram callback on a wipe card held under the other fingerprint version", () => {
  beforeAll(async () => {
    cwd = mkdtempSync(join(tmpdir(), "aw6-telegram-"));
    fixture = await launchVerificationServer(process.env, undefined, {
      instrumentationSource: `
        import { appendFileSync, mkdirSync } from 'node:fs';
        import { join } from 'node:path';
        process.env.FAKE_CLAUDE_PERM_TOOL = 'Bash';
        process.env.FAKE_CLAUDE_PERM_INPUT = JSON.stringify({ command: 'rm -rf /', cwd: ${JSON.stringify(cwd)} });
        const dir = process.env.FAKE_TELEGRAM_DIR = join(process.env.MURAGE_DATA_DIR, 'telegram-fixture');
        mkdirSync(dir, { recursive: true });
        await import(${JSON.stringify(new URL("../testing/telegram-fetch-preload.mjs", import.meta.url).href)});
        // Record what the channel offers (a sendMessage with buttons) and every tap it answers.
        const upstream = globalThis.fetch;
        globalThis.fetch = (input, init) => {
          const url = String(input);
          if (url.startsWith('https://api.telegram.org/bot') && url.endsWith('/sendMessage')) {
            const message = JSON.parse(init.body);
            if (message.reply_markup) appendFileSync(join(dir, 'keyboards.jsonl'), JSON.stringify(message.reply_markup) + '\\n');
          }
          if (url.startsWith('https://api.telegram.org/bot') && url.endsWith('/answerCallbackQuery')) {
            appendFileSync(join(dir, 'callbacks.jsonl'), JSON.stringify({ text: JSON.parse(init.body).text ?? '' }) + '\\n');
            return Promise.resolve(Response.json({ ok: true, result: true }));
          }
          return upstream(input, init);
        };
      `,
    });
    headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await ok("GET", "/api/desktop-secret")).secret };
    const model = (await ok("GET", "/api/instances")).instances.find((entry: any) => entry.instanceId === "verification").models.options[0].id;
    const chief = (await ok("POST", "/api/bots", { name: "Wipe fixture chief", modelSelection: { instanceId: "verification", model } })).bot;
    await ok("PATCH", `/api/bots/${chief.id}`, { computer: "off", browser: false, composio: false, chiefOfStaff: true, chiefScope: "workspace", autoReview: "off" });
    chiefId = chief.id;
    await ok("PATCH", "/api/config", { telegram: { botToken: "123:abcdefghijklmnopqrstuvwxyz123456" } });
    const pair = await ok("POST", "/api/telegram/pair", { targetBotId: chief.id });
    push({ update_id: 1, message: { message_id: 1, date: 1_700_000_001, text: `/pair ${pair.code}`, from: user, chat } });
    for (const deadline = Date.now() + 20_000; !(await ok("GET", "/api/telegram/status")).paired;) {
      if (Date.now() > deadline) throw new Error("setup: Telegram never paired");
      await new Promise(resolve => setTimeout(resolve, 200));
    }
    const binding = (await ok("POST", "/api/memory/action", { action: "humans" })).bindings[0];
    await ok("POST", "/api/memory/action", { action: "human-link", bindingId: binding.id, expectedRevision: binding.revision, as: "owner" });
  }, 120_000);
  afterAll(async () => { await fixture?.close(); if (cwd) await removeTempDir(cwd); });

  it("A-W6 TG: a stale-version Allow tap delivers nothing and leaves 1 new card; a tap on the old offer delivers nothing; the fresh Allow delivers once", async () => {
    // A DM opens the channel conversation the cards are offered from.
    push({ update_id: 2, message: { message_id: 2, date: 1_700_000_002, text: "AW6_TELEGRAM_HELLO hello", from: user, chat } });
    let threadId = "";
    await expect.poll(async () => {
      const run = (await channelRuns()).find(item => String(item.prompt ?? "").includes("AW6_TELEGRAM_HELLO"));
      threadId = run?.threadId ?? "";
      return run && !["queued", "running", "waiting"].includes(run.status);
    }, { timeout: 30_000, interval: 200 }).toBe(true);
    const raised = await raiseLevel(async (method, path, body) => await api(method, path, body), chiefId, { noLimits: true, acknowledgeNoLimits: true });
    if (raised.status !== 200) throw new Error(`setup: raising to No limits answered ${raised.status} ${JSON.stringify(raised.body)}`);
    if ((await api("POST", `/api/bots/${chiefId}/messages`, { threadId, text: "__fixture_permission_tool__ AW6_TELEGRAM_WIPE" })).status !== 202) throw new Error("setup: turn not accepted");
    await expect.poll(async () => (await openCards(threadId)).length, { timeout: 30_000, interval: 200 }).toBe(1);
    const [oldCard] = await openCards(threadId);
    await expect.poll(() => lines("keyboards.jsonl").length, { timeout: 30_000, interval: 200 }).toBe(1);
    const oldAllow = allow(lines("keyboards.jsonl")[0]);
    const offers = lines("sent.jsonl").flatMap((sent, index) => String(sent.text).includes("requests approval") ? [index + 1] : []);
    if (offers.length !== 1) throw new Error(`setup: ${offers.length} approval offers sent`);
    const oldOffer = offers[0]!;

    // The held wipe evidence as 1.0.25 wrote it: same facts, fingerprint version 4 (the tip writes 5).
    const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { timeout: 5_000 });
    try {
      const row = db.prepare("SELECT id, evidence FROM approval_records WHERE thread_id=? AND state='open'").get(threadId) as { id: string; evidence: string };
      const payload = JSON.parse(row.evidence), held = payload.releaseEvidence?.inspection?.wipes;
      if (!held?.length) throw new Error(`setup: no held wipe evidence ${row.evidence.slice(0, 300)}`);
      payload.releaseEvidence.inspection.wipes = held.map((wipe: { fingerprint: string }) => {
        const print = JSON.parse(wipe.fingerprint);
        if (print.version !== 5) throw new Error(`setup: held fingerprint version ${print.version}`);
        return { ...wipe, fingerprint: JSON.stringify({ ...print, version: 4 }) };
      });
      db.prepare("UPDATE approval_records SET evidence=? WHERE id=?").run(JSON.stringify(payload), row.id);
    } finally { db.close(); }

    // Allow tapped on the offer: nothing is delivered, the card is replaced by one new card, and that card is offered.
    await tap(oldAllow, oldOffer);
    const fresh = async () => (await openCards(threadId)).filter(message => message.id !== oldCard.id).length;
    await expect.poll(async () => await fresh() > 0 || await delivered(threadId) > 0, { timeout: 30_000, interval: 200 }).toBe(true);
    expect(await delivered(threadId)).toBe(0);
    expect(await fresh()).toBe(1);
    const [newCard] = await openCards(threadId);
    expect(newCard.id).not.toBe(oldCard.id);
    // The OLD offer tapped again: the tap is answered, nothing is delivered and the new card stays the one open card.
    await tap(oldAllow, oldOffer);
    // A delivery lands within milliseconds of an accepted tap; 2 s bounds the count, it times nothing.
    await new Promise(resolve => setTimeout(resolve, 2_000));
    expect(await delivered(threadId)).toBe(0);
    expect((await openCards(threadId)).map(message => message.id)).toEqual([newCard.id]);
    // and the DM is told so, never that it was approved (server/telegram-approvals.ts:323).
    expect(lines("callbacks.jsonl").at(-1).text).toBe("This approval is expired, changed, or already answered. Review it in Murage.");

    // The fresh Allow (in the app: the replacement is not offered to the channel, see the header) delivers exactly once.
    const answered = await api("POST", `/api/threads/${threadId}/respond`, { requestHandle: newCard.card.requestHandle, action: "allow" });
    if (answered.status !== 200) {
      const probe = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true });
      const records = probe.prepare("SELECT id, state, delivery, why, chat_message_id, request_id, answer FROM approval_records WHERE thread_id=?").all(threadId);
      probe.close();
      const seen = (await messages(threadId)).map(message => [message.id, message.role, message.kind, String(message.text ?? "").slice(0, 100), message.card ? { ...message.card, input: undefined, detail: undefined } : null]);
      throw new Error(`setup: in-app Allow answered ${answered.status} ${JSON.stringify(answered.body)} records ${JSON.stringify(records)} messages ${JSON.stringify(seen).slice(0, 6000)}`);
    }
    await expect.poll(async () => await delivered(threadId), { timeout: 30_000, interval: 200 }).toBe(1);
    await new Promise(resolve => setTimeout(resolve, 2_000));
    expect(await delivered(threadId)).toBe(1);
    expect(await openCards(threadId)).toEqual([]);
  }, 150_000);
});
