// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// Owner: q1025-remotedm. 1.0.25 remotedm (A), approvals while paused, on the started server through the real Telegram intake and
// the production wiring (server/index.ts TelegramService approvals): an Ask chief opens a permission card in the DM's channel
// conversation.
//   A-APPROVE-OFFER  paused, the card is not offered to the DM; resumed, it is (the same card, so the offer path is live);
//   A-APPROVE-TAP    paused again, a tap on that earlier offer approves or denies nothing: the card stays open in the app.
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";

let fixture: VerificationServer;
let headers: Record<string, string>;
async function api(method: string, path: string, body?: unknown) {
  const response = await fetch(new URL(path, fixture.info.url), { method,
    headers: { "content-type": "application/json", ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return { status: response.status, body: await response.json() as any };
}
async function ok(method: string, path: string, body?: unknown) {
  const result = await api(method, path, body);
  expect(result.status, `${method} ${path}: ${JSON.stringify(result.body)}`).toBeLessThan(300);
  return result.body;
}
const user = { id: 777, is_bot: false };
const chat = { id: 777, type: "private" };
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

let chiefId = "";
beforeAll(async () => {
  fixture = await launchVerificationServer(process.env, undefined, {
    instrumentationSource: `
      import { appendFileSync, mkdirSync } from 'node:fs';
      import { join } from 'node:path';
      const dir = process.env.FAKE_TELEGRAM_DIR = join(process.env.MURAGE_DATA_DIR, 'telegram-fixture');
      mkdirSync(dir, { recursive: true });
      await import(${JSON.stringify(new URL("./testing/telegram-fetch-preload.mjs", import.meta.url).href)});
      // Record what the channel offers (a sendMessage with buttons) and how it answers a tap.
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
  const proof = await (await fetch(new URL("/api/desktop-secret", fixture.info.url))).json() as { secret: string };
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
  const model = (await ok("GET", "/api/instances")).instances.find((entry: any) => entry.instanceId === "verification").models.options[0].id;
  const chief = (await ok("POST", "/api/bots", { name: "Approval fixture chief", modelSelection: { instanceId: "verification", model } })).bot;
  await ok("PATCH", `/api/bots/${chief.id}`, { computer: "off", browser: false, composio: false, chiefOfStaff: true, chiefScope: "workspace", autoApprove: false });
  chiefId = chief.id;
  await ok("PATCH", "/api/config", { telegram: { botToken: "123:abcdefghijklmnopqrstuvwxyz123456" } });
  const pair = await ok("POST", "/api/telegram/pair", { targetBotId: chief.id });
  push({ update_id: 1, message: { message_id: 1, date: 1_700_000_001, text: `/pair ${pair.code}`, from: user, chat } });
  for (const deadline = Date.now() + 20_000; !(await ok("GET", "/api/telegram/status")).paired;) {
    if (Date.now() > deadline) throw new Error("Telegram never paired");
    await new Promise(resolve => setTimeout(resolve, 200));
  }
  const binding = (await ok("POST", "/api/memory/action", { action: "humans" })).bindings[0];
  await ok("POST", "/api/memory/action", { action: "human-link", bindingId: binding.id, expectedRevision: binding.revision, as: "owner" });
}, 120_000);
afterAll(async () => { await fixture?.close(); });

it("A-APPROVE: paused, a DM is offered no card and a tap on an earlier offer resolves nothing; the card stays open", async () => {
  // A DM opens the channel conversation the cards are offered from.
  push({ update_id: 2, message: { message_id: 2, date: 1_700_000_002, text: "REMOTE_APPROVE_HELLO hello", from: user, chat } });
  let threadId = "";
  await expect.poll(async () => {
    const run = (await channelRuns()).find(item => String(item.prompt ?? "").includes("REMOTE_APPROVE_HELLO"));
    threadId = run?.threadId ?? "";
    return run && !["queued", "running", "waiting"].includes(run.status);
  }, { timeout: 30_000, interval: 200 }).toBe(true);

  await api("POST", "/api/remote-control", { channel: "telegram", paused: true });
  expect((await api("POST", `/api/bots/${chiefId}/messages`, { threadId, text: "__fixture_permission_tool__ REMOTE_APPROVE_CARD" })).status).toBe(202);
  const openCard = async () => ((await ok("GET", `/api/threads/${threadId}/messages?limit=50`)).messages as any[])
    .find(message => message.card?.requestHandle && !message.card.answered && !message.card.dismissed);
  try { await expect.poll(async () => Boolean(await openCard()), { timeout: 30_000, interval: 200 }).toBe(true); }
  catch (error) {
    const task = (await api("GET", `/api/bots/${chiefId}/tasks/${threadId}`)).body?.task;
    const seen = ((await ok("GET", `/api/threads/${threadId}/messages?limit=50`)).messages as any[]).map(message => [message.role, message.kind, String(message.text ?? "").slice(0, 120), message.card ? Object.keys(message.card) : null]);
    throw new Error(`no open card: task ${JSON.stringify({ autoApprove: task?.autoApprove, fullAccess: task?.fullAccess, noLimits: task?.noLimits })} messages ${JSON.stringify(seen)}`, { cause: error });
  }
  // A-APPROVE-OFFER: several polls of the channel pass with the card open; none of them offers it to the paused DM.
  const polls = lines("polls.jsonl").length;
  await expect.poll(() => lines("polls.jsonl").length, { timeout: 30_000, interval: 200 }).toBeGreaterThanOrEqual(polls + 4);
  expect(lines("keyboards.jsonl")).toEqual([]);

  // Resumed, the same card is offered: the offer path is live, so the silence above was the pause.
  await ok("POST", "/api/remote-control", { channel: "telegram", paused: false });
  await expect.poll(() => lines("keyboards.jsonl").length, { timeout: 30_000, interval: 200 }).toBe(1);
  const keyboard = lines("keyboards.jsonl")[0];
  const deny = (keyboard.inline_keyboard as any[]).flat().find((button: any) => /:d$/.test(button.callback_data));
  expect(deny).toBeTruthy();

  // A-APPROVE-TAP: paused again, the DM taps Deny on that earlier offer. The tap is answered, and the card stays open
  // (the tap is refused by the paused pending(); the resolve gate is a second layer, mutants-survived A-APPROVE-TAP).
  await ok("POST", "/api/remote-control", { channel: "telegram", paused: true });
  const offerMessageId = lines("sent.jsonl").length;
  push({ update_id: 3, callback_query: { id: "fixture-tap", from: user, chat_instance: "fixture-chat", data: deny.callback_data,
    message: { message_id: offerMessageId, date: 1_700_000_003, chat } } });
  await expect.poll(() => lines("callbacks.jsonl").length, { timeout: 30_000, interval: 200 }).toBe(1);
  expect(await openCard()).toBeTruthy();
  await ok("POST", "/api/remote-control", { channel: "telegram", paused: false });
}, 150_000);
