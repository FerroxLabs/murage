// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// 1.0.25 remotedm (A): a DM from the owner's paired Telegram acts as the owner. On the started server, through the real
// Telegram intake (the fetch fixture) and the app's own routes:
//   A-FEED   every run a DM started is listed: what it asked, when, which channel, on the bot and in the all-bots view;
//   A-PAUSE  Pause remote control for Telegram: the next DM starts no run and the DM is told it is paused;
//   A-RESUME resumed, a DM runs again;
//   A-ALL    Pause remote control for all apps does the same for Telegram;
//   A-INFLIGHT pausing cancels a run the DM already started.
// Pairing and linking the owner are the existing steps, unchanged.
import { readFileSync, renameSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";

const PAUSED_REPLY = "Remote control is paused in Murage, so this message did not start anything.";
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
const rows: unknown[] = [];
const dm = (id: number, text: string) => {
  rows.push({ update_id: id, message: { message_id: id, date: 1_700_000_000 + id, text, from: { id: 777, is_bot: false }, chat: { id: 777, type: "private" } } });
  const dir = join(fixture.info.dataDir, "telegram-fixture");
  writeFileSync(join(dir, "updates.tmp"), JSON.stringify(rows));
  renameSync(join(dir, "updates.tmp"), join(dir, "updates.json"));
};
const sent = (): string[] => {
  const file = join(fixture.info.dataDir, "telegram-fixture", "sent.jsonl");
  return existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean).map(line => String(JSON.parse(line).text)) : [];
};
const channelRuns = async () => ((await ok("GET", "/api/routines")).runs as any[]).filter(run => run.triggerSource === "channel");
const settled = async (marker: string) => {
  await expect.poll(async () => (await channelRuns()).some(run => String(run.prompt ?? "").includes(marker) && !["queued", "running", "waiting"].includes(run.status)),
    { timeout: 30_000, interval: 200 }).toBe(true);
};

let chiefId = "";
let otherId = "";
beforeAll(async () => {
  fixture = await launchVerificationServer(process.env, undefined, {
    instrumentationSource: `
      import { mkdirSync } from 'node:fs';
      import { join } from 'node:path';
      process.env.FAKE_CLAUDE_HOLD_MARKER = 'REMOTE_HOLD_MARKER';
      process.env.FAKE_CLAUDE_HOLD_GATE = join(process.env.MURAGE_DATA_DIR, 'remote-hold');
      process.env.FAKE_TELEGRAM_DIR = join(process.env.MURAGE_DATA_DIR, 'telegram-fixture');
      mkdirSync(process.env.FAKE_TELEGRAM_DIR);
      await import(${JSON.stringify(new URL("./testing/telegram-fetch-preload.mjs", import.meta.url).href)});
    `,
  });
  const proof = await (await fetch(new URL("/api/desktop-secret", fixture.info.url))).json() as { secret: string };
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
  const model = (await ok("GET", "/api/instances")).instances.find((entry: any) => entry.instanceId === "verification").models.options[0].id;
  const chief = (await ok("POST", "/api/bots", { name: "Remote fixture chief", modelSelection: { instanceId: "verification", model } })).bot;
  await ok("PATCH", `/api/bots/${chief.id}`, { computer: "off", browser: false, composio: false, chiefOfStaff: true, chiefScope: "workspace" });
  const other = (await ok("POST", "/api/bots", { name: "Remote fixture other", modelSelection: { instanceId: "verification", model } })).bot;
  chiefId = chief.id; otherId = other.id;
  await ok("PATCH", "/api/config", { telegram: { botToken: "123:abcdefghijklmnopqrstuvwxyz123456" } });
  const pair = await ok("POST", "/api/telegram/pair", { targetBotId: chief.id });
  dm(1, `/pair ${pair.code}`);
  for (const deadline = Date.now() + 20_000; !(await ok("GET", "/api/telegram/status")).paired;) {
    if (Date.now() > deadline) throw new Error("Telegram never paired");
    await new Promise(resolve => setTimeout(resolve, 200));
  }
  const binding = (await ok("POST", "/api/memory/action", { action: "humans" })).bindings[0];
  await ok("POST", "/api/memory/action", { action: "human-link", bindingId: binding.id, expectedRevision: binding.revision, as: "owner" });
}, 120_000);
afterAll(async () => { await fixture?.close(); });

it("A-FEED: a run the owner's DM started is listed with what, when and which channel, on the bot and in the all-bots view", async () => {
  const before = Date.now();
  dm(2, "REMOTE_FEED_FIRST please summarise the plan");
  await settled("REMOTE_FEED_FIRST");
  // The app's own route: on a build without the feed the row is simply not there.
  const all = (await api("GET", "/api/remote-control")).body;
  const row = ((all.actions ?? []) as any[]).find(item => String(item.what).includes("REMOTE_FEED_FIRST"));
  expect(row).toMatchObject({ channel: "telegram", botId: chiefId, botName: "Remote fixture chief", what: "REMOTE_FEED_FIRST please summarise the plan" });
  expect(row.at).toBeGreaterThanOrEqual(before - 1_000);
  expect(all.paired.telegram).toBe(true);
  expect(all.paused).toEqual({ telegram: false, slack: false, discord: false });
  expect((await ok("GET", `/api/remote-control?botId=${chiefId}`)).actions.map((item: any) => item.runId)).toContain(row.runId);
  expect((await ok("GET", `/api/remote-control?botId=${otherId}`)).actions).toEqual([]);
}, 60_000);

it("A-PAUSE / A-RESUME: paused, a Telegram DM starts nothing and is told so; resumed, it runs again", async () => {
  const paused = (await api("POST", "/api/remote-control", { channel: "telegram", paused: true })).body;
  const runsBefore = (await channelRuns()).length;
  dm(3, "REMOTE_WHILE_PAUSED delete the old drafts");
  // The DM is answered: nothing ran. On a build without the pause the DM runs and gets the bot's reply instead.
  await expect.poll(() => sent().filter(text => text.includes(PAUSED_REPLY)).length, { timeout: 20_000, interval: 200 }).toBe(1);
  expect(paused.paused).toEqual({ telegram: true, slack: false, discord: false });
  const runs = await channelRuns();
  expect(runs.some(run => String(run.prompt ?? "").includes("REMOTE_WHILE_PAUSED"))).toBe(false);
  expect(runs).toHaveLength(runsBefore);
  expect((await ok("GET", "/api/remote-control")).paused.telegram).toBe(true);

  await ok("POST", "/api/remote-control", { channel: "telegram", paused: false });
  dm(4, "REMOTE_AFTER_RESUME what is next");
  await settled("REMOTE_AFTER_RESUME");
  expect(sent().filter(text => text.includes(PAUSED_REPLY))).toHaveLength(1);
}, 60_000);

it("A-ALL: Pause remote control for all apps pauses Telegram too", async () => {
  const pausedReplies = sent().filter(text => text.includes(PAUSED_REPLY)).length;
  const all = (await api("POST", "/api/remote-control", { channel: "all", paused: true })).body;
  dm(5, "REMOTE_ALL_PAUSED send the invoice");
  await expect.poll(() => sent().filter(text => text.includes(PAUSED_REPLY)).length, { timeout: 20_000, interval: 200 }).toBe(pausedReplies + 1);
  expect(all.paused).toEqual({ telegram: true, slack: true, discord: true });
  expect((await channelRuns()).some(run => String(run.prompt ?? "").includes("REMOTE_ALL_PAUSED"))).toBe(false);
  expect((await api("POST", "/api/remote-control", { channel: "email", paused: true })).status).toBe(400);
  await ok("POST", "/api/remote-control", { channel: "all", paused: false });
}, 60_000);

it("A-INFLIGHT: pausing stops a run the DM already started; it does not finish acting after the pause", async () => {
  dm(6, "REMOTE_HOLD_MARKER keep working on the export");
  const held = async () => (await channelRuns()).find(run => String(run.prompt ?? "").includes("REMOTE_HOLD_MARKER"));
  await expect.poll(async () => (await held())?.status, { timeout: 30_000, interval: 200 }).toBe("running");
  try {
    await api("POST", "/api/remote-control", { channel: "telegram", paused: true });
    await expect.poll(async () => (await held())?.status, { timeout: 20_000, interval: 200 }).toBe("cancelled");
  } finally {
    writeFileSync(join(fixture.info.dataDir, "remote-hold"), "");
    await api("POST", "/api/remote-control", { channel: "all", paused: false });
  }
  expect((await held())?.status).toBe("cancelled");
}, 90_000);

