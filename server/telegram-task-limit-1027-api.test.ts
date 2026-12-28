// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// The started server through the real Telegram intake: the first request waits for an approval and more requests than the
// three-task limit arrive with it. The approval must reach the chat, its tap must be received, and the held requests run in order.
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";

let fixture: VerificationServer, headers: Record<string, string> = {};
async function ok(method: string, path: string, body?: unknown) {
  const response = await fetch(new URL(path, fixture.info.url), { method, headers: { "content-type": "application/json", ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const answer = await response.json() as any;
  if (response.status >= 300) throw new Error(`setup: ${method} ${path} answered ${response.status} ${JSON.stringify(answer)}`);
  return answer;
}
const user = { id: 777, is_bot: false }, chat = { id: 777, type: "private" };
const rows: unknown[] = [];
const push = (...updates: object[]) => {
  rows.push(...updates);
  const dir = join(fixture.info.dataDir, "telegram-fixture");
  writeFileSync(join(dir, "updates.tmp"), JSON.stringify(rows));
  renameSync(join(dir, "updates.tmp"), join(dir, "updates.json"));
};
const say = (id: number, text: string) => ({ update_id: id, message: { message_id: id, date: 1_700_000_000 + id, text, from: user, chat } });
const lines = (name: string): any[] => {
  const file = join(fixture.info.dataDir, "telegram-fixture", name);
  return existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line)) : [];
};
const channelRuns = async (): Promise<any[]> => (await ok("GET", "/api/routines")).runs.filter((run: any) => run.triggerSource === "channel");

beforeAll(async () => {
  fixture = await launchVerificationServer(process.env, undefined, {
    instrumentationSource: `
      import { appendFileSync, mkdirSync } from 'node:fs';
      import { join } from 'node:path';
      process.env.FAKE_CLAUDE_PERM_ANY_LINE = '1';
      const dir = process.env.FAKE_TELEGRAM_DIR = join(process.env.MURAGE_DATA_DIR, 'telegram-fixture');
      mkdirSync(dir, { recursive: true });
      await import(${JSON.stringify(new URL("./testing/telegram-fetch-preload.mjs", import.meta.url).href)});
      const upstream = globalThis.fetch;
      globalThis.fetch = async (input, init) => {
        const url = String(input);
        if (url.startsWith('https://api.telegram.org/bot') && url.endsWith('/answerCallbackQuery')) {
          appendFileSync(join(dir, 'callbacks.jsonl'), JSON.stringify({ text: JSON.parse(init.body).text ?? '' }) + '\\n');
          return Response.json({ ok: true, result: true });
        }
        const response = await upstream(input, init);
        if (url.startsWith('https://api.telegram.org/bot') && url.endsWith('/sendMessage')) {
          const message = JSON.parse(init.body);
          if (message.reply_markup) appendFileSync(join(dir, 'keyboards.jsonl'),
            JSON.stringify({ messageId: (await response.clone().json()).result.message_id, buttons: message.reply_markup.inline_keyboard.flat() }) + '\\n');
        }
        return response;
      };
    `,
  });
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await ok("GET", "/api/desktop-secret")).secret };
  const model = (await ok("GET", "/api/instances")).instances.find((entry: any) => entry.instanceId === "verification").models.options[0].id;
  const chief = (await ok("POST", "/api/bots", { name: "Task limit chief", modelSelection: { instanceId: "verification", model } })).bot;
  await ok("PATCH", `/api/bots/${chief.id}`, { computer: "off", browser: false, composio: false, chiefOfStaff: true, chiefScope: "workspace", autoReview: "off", autoApprove: false });
  await ok("PATCH", "/api/config", { telegram: { botToken: "123:abcdefghijklmnopqrstuvwxyz123456" } });
  const pair = await ok("POST", "/api/telegram/pair", { targetBotId: chief.id });
  push(say(1, `/pair ${pair.code}`));
  for (const deadline = Date.now() + 20_000; !(await ok("GET", "/api/telegram/status")).paired;) {
    if (Date.now() > deadline) throw new Error("setup: Telegram never paired");
    await new Promise(resolve => setTimeout(resolve, 200));
  }
  const binding = (await ok("POST", "/api/memory/action", { action: "humans" })).bindings[0];
  await ok("POST", "/api/memory/action", { action: "human-link", bindingId: binding.id, expectedRevision: binding.revision, as: "owner" });
}, 120_000);
afterAll(async () => { await fixture?.close(); });

it("more requests than the task limit never keep the first one's approval from the chat, and all run in order", async () => {
  push(say(2, "__fixture_permission_tool__ LIMIT_ONE"), say(3, "LIMIT_TWO"), say(4, "LIMIT_THREE"), say(5, "LIMIT_FOUR"), say(6, "LIMIT_FIVE"));
  await expect.poll(async () => (await channelRuns()).filter(run => ["queued", "running", "waiting"].includes(run.status)).length, { timeout: 30_000, interval: 200 }).toBe(3);
  await expect.poll(() => lines("keyboards.jsonl").length, { timeout: 20_000, interval: 200 }).toBe(1);
  // Two requests wait in the channel for a free place: that is no connection error.
  expect(await ok("GET", "/api/telegram/status")).toMatchObject({ error: null, pending: 5 });
  // The sender is told once that those two wait.
  await expect.poll(() => lines("sent.jsonl").filter(sent => String(sent.text).includes("earlier messages")).length, { timeout: 20_000, interval: 200 }).toBe(1);

  // The owner taps Allow on every offer (the fixture engine may ask again in a later request that repeats the first one's text).
  let tapped = 0;
  const allowOffers = () => {
    for (const offer of lines("keyboards.jsonl").slice(tapped)) push({ update_id: 7 + tapped++, callback_query: { id: `fixture-tap-${tapped}`, from: user, chat_instance: "fixture-chat",
      data: offer.buttons.find((button: any) => button.callback_data.endsWith(":a")).callback_data, message: { message_id: offer.messageId, date: 1_700_000_007, chat } } });
  };
  const progress = async () => {
    allowOffers();
    return (await channelRuns()).sort((a, b) => (a.startedAt ?? Infinity) - (b.startedAt ?? Infinity)).map(run => [/LIMIT_\w+/.exec(run.prompt)![0], run.status]);
  };
  await expect.poll(progress, { timeout: 60_000, interval: 200 })
    .toEqual(["LIMIT_ONE", "LIMIT_TWO", "LIMIT_THREE", "LIMIT_FOUR", "LIMIT_FIVE"].map(name => [name, "completed"]));
  await expect.poll(async () => (await ok("GET", "/api/telegram/status")).pending, { timeout: 20_000, interval: 200 }).toBe(0);
}, 150_000);
