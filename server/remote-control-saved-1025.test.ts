// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// Owner: q1025-remotedm. 1.0.25 remotedm (A), the saved pause, judged by what it does: on the started server, through the real
// Telegram intake (the fetch fixture), a DM from the paired owner after a server start. Each row sets the saved state, restarts
// the server and sends one DM; the DM must start no run.
//   S-RESTART    a pause the owner set through the app holds after the server restarts;
//   S-SAVED      a pause saved in the data folder before the server started holds;
//   S-UNREADABLE a pause file that cannot be read pauses (fail closed).
// On a build without the pause every one of these DMs runs.
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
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
const runsFor = async (marker: string) => ((await ok("GET", "/api/routines")).runs as any[])
  .filter(run => run.triggerSource === "channel" && String(run.prompt ?? "").includes(marker));
/** Wait for a condition outside expect (beforeAll cannot poll); a timeout names what never happened. */
const until = async (what: string, check: () => Promise<boolean> | boolean) => {
  for (const deadline = Date.now() + 30_000; !(await check());) {
    if (Date.now() > deadline) throw new Error(`timed out: ${what}`);
    await new Promise(resolve => setTimeout(resolve, 200));
  }
};
const pauseFile = () => join(fixture.info.dataDir, "remote-control.json");
const restart = async () => {
  await fixture.restart();
  const proof = await (await fetch(new URL("/api/desktop-secret", fixture.info.url))).json() as { secret: string };
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
  await until("Telegram paired after the restart", async () => (await ok("GET", "/api/telegram/status")).paired === true);
};
/** One DM after the start: wait until it is either answered as paused or has started a run, then judge it. */
let nextUpdate = 10;
const dmStartsNothing = async (marker: string) => {
  const replies = sent().filter(text => text.includes(PAUSED_REPLY)).length;
  dm(nextUpdate++, `${marker} delete the old drafts`);
  await until(`${marker} answered as paused or started`, async () => sent().filter(text => text.includes(PAUSED_REPLY)).length > replies || (await runsFor(marker)).length > 0);
  return (await runsFor(marker)).map(run => run.prompt);
};

beforeAll(async () => {
  fixture = await launchVerificationServer(process.env, undefined, {
    instrumentationSource: `
      import { mkdirSync } from 'node:fs';
      import { join } from 'node:path';
      process.env.FAKE_TELEGRAM_DIR = join(process.env.MURAGE_DATA_DIR, 'telegram-fixture');
      mkdirSync(process.env.FAKE_TELEGRAM_DIR, { recursive: true });
      await import(${JSON.stringify(new URL("./testing/telegram-fetch-preload.mjs", import.meta.url).href)});
    `,
  });
  const proof = await (await fetch(new URL("/api/desktop-secret", fixture.info.url))).json() as { secret: string };
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
  const model = (await ok("GET", "/api/instances")).instances.find((entry: any) => entry.instanceId === "verification").models.options[0].id;
  const chief = (await ok("POST", "/api/bots", { name: "Saved pause fixture chief", modelSelection: { instanceId: "verification", model } })).bot;
  await ok("PATCH", `/api/bots/${chief.id}`, { computer: "off", browser: false, composio: false, chiefOfStaff: true, chiefScope: "workspace" });
  await ok("PATCH", "/api/config", { telegram: { botToken: "123:abcdefghijklmnopqrstuvwxyz123456" } });
  const pair = await ok("POST", "/api/telegram/pair", { targetBotId: chief.id });
  dm(1, `/pair ${pair.code}`);
  await until("Telegram paired", async () => (await ok("GET", "/api/telegram/status")).paired === true);
  const binding = (await ok("POST", "/api/memory/action", { action: "humans" })).bindings[0];
  await ok("POST", "/api/memory/action", { action: "human-link", bindingId: binding.id, expectedRevision: binding.revision, as: "owner" });
  // The owner's DM runs while nothing is paused, so a DM that starts nothing below was stopped by the pause.
  const open = await dmStartsNothing("SAVED_CONTROL_OPEN");
  if (open.length !== 1) throw new Error(`the open control DM did not run: ${JSON.stringify(open)}`);
}, 120_000);
afterAll(async () => { await fixture?.close(); });

it("S-RESTART: a pause the owner set through the app holds after the server restarts", async () => {
  rmSync(pauseFile(), { force: true });
  await restart();
  // Not ok(): on a build without the pause route the 404 is ignored, so the run reaches the DM below.
  await api("POST", "/api/remote-control", { channel: "telegram", paused: true });
  await restart();
  expect(await dmStartsNothing("SAVED_AFTER_RESTART")).toEqual([]);
}, 120_000);

it("S-SAVED: a pause saved before the server started holds", async () => {
  writeFileSync(pauseFile(), JSON.stringify({ paused: { telegram: true, slack: false, discord: false } }));
  await restart();
  expect(await dmStartsNothing("SAVED_BEFORE_START")).toEqual([]);
}, 120_000);

it("S-UNREADABLE: a pause file that cannot be read pauses the app", async () => {
  writeFileSync(pauseFile(), "{ not json");
  await restart();
  expect(await dmStartsNothing("SAVED_UNREADABLE")).toEqual([]);
}, 120_000);
