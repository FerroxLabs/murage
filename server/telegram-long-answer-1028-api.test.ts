// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// The started server through the real Telegram intake and a real run: an ordinary answer longer than one Telegram message
// arrives whole, and the run's own summary, which lists and cards read, stays short.
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";

const LONG = Array.from({ length: 20 }, (_, i) => `Paragraph ${i + 1} ${"word ".repeat(100)}end${i + 1}.`).join("\n\n");
const JUST = "word ".repeat(500).trim();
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
      import { mkdirSync } from 'node:fs';
      import { join } from 'node:path';
      process.env.FAKE_CLAUDE_SCRIPT = ${JSON.stringify(JSON.stringify([[["text", "Looking it up."], ["text", LONG]], [["text", JUST]], [["text", "Short."]]]))};
      process.env.FAKE_CLAUDE_SCRIPT_STATE = join(process.env.MURAGE_DATA_DIR, 'script-turn');
      const dir = process.env.FAKE_TELEGRAM_DIR = join(process.env.MURAGE_DATA_DIR, 'telegram-fixture');
      mkdirSync(dir, { recursive: true });
      await import(${JSON.stringify(new URL("./testing/telegram-fetch-preload.mjs", import.meta.url).href)});
    `,
  });
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await ok("GET", "/api/desktop-secret")).secret };
  const model = (await ok("GET", "/api/instances")).instances.find((entry: any) => entry.instanceId === "verification").models.options[0].id;
  const chief = (await ok("POST", "/api/bots", { name: "Long answer chief", modelSelection: { instanceId: "verification", model } })).bot;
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

it("an ordinary answer of any length arrives whole, and only the chat gets the long one", async () => {
  const answers = () => lines("sent.jsonl").map(line => line.text as string).filter(text => /word|Short/.test(text));
  push(say(2, "Tell me everything"));
  await expect.poll(() => answers().length, { timeout: 60_000, interval: 200 }).toBeGreaterThan(0);
  await expect.poll(async () => (await ok("GET", "/api/telegram/status")).pending, { timeout: 30_000, interval: 200 }).toBe(0);
  const parts = answers();
  expect(parts.length).toBeGreaterThan(2);
  for (const part of parts) expect(part.length).toBeLessThanOrEqual(4096);
  expect(parts.map(part => part.replace(/^\(\d+\/\d+\)\n/, "")).join("\n\n")).toBe(LONG);

  push(say(3, "And again"));
  await expect.poll(() => answers().length, { timeout: 60_000, interval: 200 }).toBe(parts.length + 1);
  expect(answers().at(-1)).toBe(JUST);
  push(say(4, "Once more"));
  await expect.poll(() => answers().at(-1), { timeout: 60_000, interval: 200 }).toBe("Short.");

  const runs = await channelRuns();
  expect(runs).toHaveLength(3);
  for (const run of runs) expect(run.output.length).toBeLessThanOrEqual(2_000);
}, 180_000);
