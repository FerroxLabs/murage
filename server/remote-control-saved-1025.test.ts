// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// Owner: q1025-remotedm. 1.0.25 remotedm (A), the saved pause, judged by what it does: on the started server, through the real
// Telegram intake (the fetch fixture), a DM from the paired owner after a server start. Each row sets the saved state, restarts
// the server and sends one DM; the DM must start no run.
//   S-RESTART    a pause the owner set through the app holds after the server restarts;
//   S-SAVED      a pause saved in the data folder before the server started holds;
//   S-UNREADABLE a pause file that cannot be read pauses (fail closed).
//   S-SEEN       (1.0.26 H85) Got it on the Needs you notice is saved in the same file and holds across a restart.
//   S-SEEN-FUTURE (1.0.26 H85) Got it with a time in the future is saved as now.
//   S-REFUSED    (1.0.26 H85) a DM queued behind a held run, then refused at dispatch by Channel messages off, ran nothing,
//                so the feed (and with it the Needs you notice) does not list it.
//   S-LEGACY     (1.0.26 H85) the same refusal saved by 1.0.20-1.0.25 (with a start time) is not listed after the upgrade.
// On a build without the pause every one of these DMs runs.
import { appendFileSync, existsSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";

const PAUSED_REPLY = "Remote control is paused in Murage, so this message did not start anything.";
// The two Channel messages off answers, as 1.0.20-1.0.26 write them (server/no-limits-origin.ts).
const PLAIN_OFF = "Channel messages are off. Turn them on in Settings > Bot permissions > Channel messages.";
const NO_LIMITS_OFF = "Channel messages are off; turn them on in this bot’s Permissions → Channel messages.";
const AUTOMATIC_OFF_DE = "Kanalnachrichten sind aus. Öffne bei diesem Bot „Permissions“, wähle „Automatic“ und schalte „Also skip approvals for my messages from Telegram, Slack and Discord“ ein.";
let fixture: VerificationServer;
let chiefId = "";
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
      process.env.FAKE_CLAUDE_HOLD_MARKER = 'SAVED_HOLD_MARKER';
      process.env.FAKE_CLAUDE_HOLD_GATE = join(process.env.MURAGE_DATA_DIR, 'saved-hold');
      process.env.FAKE_TELEGRAM_DIR = join(process.env.MURAGE_DATA_DIR, 'telegram-fixture');
      mkdirSync(process.env.FAKE_TELEGRAM_DIR, { recursive: true });
      await import(${JSON.stringify(new URL("./testing/telegram-fetch-preload.mjs", import.meta.url).href)});
    `,
  });
  const proof = await (await fetch(new URL("/api/desktop-secret", fixture.info.url))).json() as { secret: string };
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
  const model = (await ok("GET", "/api/instances")).instances.find((entry: any) => entry.instanceId === "verification").models.options[0].id;
  const chief = (await ok("POST", "/api/bots", { name: "Saved pause fixture chief", modelSelection: { instanceId: "verification", model } })).bot;
  chiefId = chief.id;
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

// 1.0.26 H85 (MAIN-RULING 2026-12-10T05:33Z, owner q1026-rcnotice): Got it on the Needs you notice saves the newest DM run the owner
// has seen. It holds across a restart and a pause change, and a DM after it is newer, so Needs you shows the notice again.
// On the 1.0.25 base there is no Got it route and the feed carries no seenAt.
it("S-SEEN: Got it holds across a restart and a pause change; the next DM run is newer than it", async () => {
  rmSync(pauseFile(), { force: true });
  await restart();
  const feed = async () => (await ok("GET", "/api/remote-control")) as { seenAt?: number; actions: { at: number }[] };
  const latest = (await feed()).actions.reduce((at, row) => Math.max(at, row.at), 0);
  expect(latest).toBeGreaterThan(0);
  await api("POST", "/api/remote-control/seen", { at: latest });
  await restart();
  await api("POST", "/api/remote-control", { channel: "telegram", paused: true });
  await api("POST", "/api/remote-control", { channel: "telegram", paused: false });
  expect((await feed()).seenAt).toBe(latest);
  // It never moves back, and a body without a time is refused.
  expect((await api("POST", "/api/remote-control/seen", { at: latest - 1 })).status).toBe(200);
  expect((await api("POST", "/api/remote-control/seen", { at: "soon" })).status).toBe(400);
  expect((await feed()).seenAt).toBe(latest);
  // Not paused, so this DM runs (the helper returns the runs it started).
  expect(await dmStartsNothing("SEEN_THEN_NEW")).toHaveLength(1);
  await until("the new DM run is in the feed", async () => (await feed()).actions.length > 0 && Math.max(...(await feed()).actions.map(row => row.at)) > latest);
  expect((await feed()).seenAt).toBe(latest);
}, 180_000);

// 1.0.26 H85 (Fable Medium on 97bf8330f1): Got it marks what was seen up to now; a time in the future must not hide the next DM.
it("S-SEEN-FUTURE: Got it with a future time is saved as now", async () => {
  const before = Date.now();
  await api("POST", "/api/remote-control/seen", { at: before + 365 * 86_400_000 });
  const seenAt = (await ok("GET", "/api/remote-control")).seenAt;
  expect(typeof seenAt === "number" && seenAt >= before && seenAt <= Date.now(), `seenAt ${seenAt}`).toBe(true);
}, 60_000);

// 1.0.26 H85 (Astra/Opus/Fable High on 97bf8330f1): Needs you shows the notice only for a DM that ran something. A DM queued while
// Channel messages was on and refused at dispatch after it was turned off is answered with no engine; on the base the dispatch
// refusal stamps a start time, so the feed lists it and the notice comes up for a DM that ran nothing.
it("S-COPY-EARLY: a DM refused on arrival names the Automatic option in the app language", async () => {
  rmSync(pauseFile(), { force: true });
  await restart();
  await ok("PATCH", "/api/config", { language: "de" });
  await ok("PATCH", `/api/bots/${chiefId}`, { fullAccessChannelMessages: false });
  try {
    dm(nextUpdate++, "REFUSED_ON_ARRIVAL");
    await until("the DM was answered", async () => (await runsFor("REFUSED_ON_ARRIVAL")).some(run => run.status === "completed"));
    expect((await runsFor("REFUSED_ON_ARRIVAL"))[0]?.output).toBe(AUTOMATIC_OFF_DE);
  } finally {
    await ok("PATCH", `/api/bots/${chiefId}`, { fullAccessChannelMessages: true });
    await ok("PATCH", "/api/config", { language: "en" });
  }
}, 120_000);

it("S-REFUSED: a DM refused at dispatch by Channel messages off is not in the feed", async () => {
  rmSync(pauseFile(), { force: true });
  await restart();
  await ok("PATCH", "/api/config", { language: "de" });
  const held = async () => (await runsFor("SAVED_HOLD_MARKER"))[0];
  const refused = async () => (await runsFor("REFUSED_AT_DISPATCH"))[0];
  dm(nextUpdate++, "SAVED_HOLD_MARKER keep working on the export");
  await until("the held DM run is running", async () => (await held())?.status === "running");
  try {
    dm(nextUpdate++, "REFUSED_AT_DISPATCH delete the old drafts");
    await until("the second DM is queued behind the held one", async () => (await refused())?.status === "queued");
    await ok("PATCH", `/api/bots/${chiefId}`, { fullAccessChannelMessages: false });
  } finally {
    writeFileSync(join(fixture.info.dataDir, "saved-hold"), "");
  }
  try {
    await until("the queued DM is settled", async () => !["queued", "running", "waiting"].includes((await refused())?.status));
    // It took the dispatch-time refusal: answered with the Channel messages off line, no engine run.
    expect(await refused()).toMatchObject({ status: "completed", output: AUTOMATIC_OFF_DE });
    // It ran nothing, so it has no start time (on 1.0.25 the dispatch refusal stamped one).
    expect((await refused()).startedAt).toBeUndefined();
    const feed = (await ok("GET", "/api/remote-control")).actions as { runId: string }[];
    expect(feed.map(row => row.runId)).toContain((await held()).id);
    expect(feed.map(row => row.runId)).not.toContain((await refused()).id);
  } finally {
    await ok("PATCH", `/api/bots/${chiefId}`, { fullAccessChannelMessages: true });
    await ok("PATCH", "/api/config", { language: "en" });
  }
}, 180_000);

// 1.0.26 H85 (Astra pass 1 High on 726565ec9a): 1.0.20-1.0.25 stamped a start time on the dispatch refusal, and those runs stay in the
// run journal across the upgrade. The refused run from S-REFUSED is saved again exactly as 1.0.25 wrote it (a later full snapshot line
// for the same run id replaces the earlier one), the server restarts, and the feed must still leave it out.
it("S-LEGACY: a Channel messages off refusal saved by 1.0.25 with a start time is not in the feed after the upgrade", async () => {
  const run = (await runsFor("REFUSED_AT_DISPATCH"))[0];
  expect(run?.status).toBe("completed");
  const dir = join(fixture.info.dataDir, "events", "routine-runs");
  const file = readdirSync(dir).map(name => join(dir, name)).find(path => readFileSync(path, "utf8").includes(run.id));
  if (!file) throw new Error(`no journal file holds ${run.id}`);
  const saved = readFileSync(file, "utf8").split("\n").filter(Boolean).map(line => { try { return JSON.parse(line); } catch { return null; } })
    .filter(line => line?.id === run.id).at(-1);
  const { $c: _tag, ...snapshot } = saved;
  // This bot is not No limits, so its refusal carries the plain line; a No limits bot's refusal carries the Permissions line.
  const noLimitsId = `${run.id}-nolimits`;
  appendFileSync(file, `${JSON.stringify({ ...snapshot, startedAt: snapshot.finishedAt, output: PLAIN_OFF })}\n`
    + `${JSON.stringify({ ...snapshot, id: noLimitsId, startedAt: snapshot.finishedAt, output: NO_LIMITS_OFF })}\n`);
  await restart();
  const legacy = await runsFor("REFUSED_AT_DISPATCH");
  // The 1.0.25 shape is what the server loaded: completed, the Channel messages off line, a start time.
  expect(legacy.find(row => row.id === run.id)).toMatchObject({ status: "completed", startedAt: snapshot.finishedAt, output: PLAIN_OFF });
  expect(legacy.find(row => row.id === noLimitsId)).toMatchObject({ status: "completed", startedAt: snapshot.finishedAt, output: NO_LIMITS_OFF });
  const feed = ((await ok("GET", "/api/remote-control")).actions as { runId: string }[]).map(row => row.runId);
  expect(feed.length).toBeGreaterThan(0);
  expect(feed).not.toContain(run.id);
  expect(feed).not.toContain(noLimitsId);
}, 120_000);
