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
//   S-SAME-WORDS (1.0.26 H212) a DM that ran and answered in the same words as that refusal is listed: the feed judges the run by
//                its saved execution, including runs saved before slots or turn IDs.
//   S-LIMIT-RETRY (H212) old pre-work refusals can carry a stale turn ID and cost. A retry that worked stays visible.
// On a build without the pause every one of these DMs runs.
import { appendFileSync, existsSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { RoutineRun } from "./routines.ts";
import { afterAll, beforeAll, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import de from "../src/locales/de.json" with { type: "json" };

const PAUSED_REPLY = "Remote control is paused in Murage, so this message did not start anything.";
// The two Channel messages off answers, as 1.0.20-1.0.26 write them (server/no-limits-origin.ts).
const PLAIN_OFF = "Channel messages are off. Turn them on in Settings > Bot permissions > Channel messages.";
const NO_LIMITS_OFF = "Channel messages are off; turn them on in this bot’s Permissions → Channel messages.";
const FULL_ACCESS_OFF_DE = de["channelReply.messagesOffAutomatic"];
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
      import { existsSync, mkdirSync, readFileSync } from 'node:fs';
      import { join } from 'node:path';
      process.env.FAKE_CLAUDE_HOLD_MARKER = 'SAVED_HOLD_MARKER';
      process.env.FAKE_CLAUDE_HOLD_GATE = join(process.env.MURAGE_DATA_DIR, 'saved-hold');
      process.env.FAKE_CLAUDE_MENTION_MARKER = 'SAME_WORDS_MARKER';
      process.env.FAKE_CLAUDE_MENTION_REPLY = ${JSON.stringify(PLAIN_OFF)};
      const script = join(process.env.MURAGE_DATA_DIR, 'retry-script.json');
      if (existsSync(script)) {
        // A slow MCP status check adds a loading row to an otherwise silent retry.
        process.env.FAKE_CLAUDE_MCP_STATUS = 'error';
        process.env.FAKE_CLAUDE_SCRIPT = readFileSync(script, 'utf8');
        process.env.FAKE_CLAUDE_SCRIPT_STATE = join(process.env.MURAGE_DATA_DIR, 'retry-script-state');
      }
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
it("S-COPY-EARLY: a DM refused on arrival names the Full access option in the app language", async () => {
  rmSync(pauseFile(), { force: true });
  await restart();
  await ok("PATCH", "/api/config", { language: "de" });
  await ok("PATCH", `/api/bots/${chiefId}`, { fullAccessChannelMessages: false });
  try {
    dm(nextUpdate++, "REFUSED_ON_ARRIVAL");
    await until("the DM was answered", async () => (await runsFor("REFUSED_ON_ARRIVAL")).some(run => run.status === "completed"));
    expect(FULL_ACCESS_OFF_DE).toContain("Kanalnachrichten sind aus.");
    expect((await runsFor("REFUSED_ON_ARRIVAL"))[0]?.output).toBe(FULL_ACCESS_OFF_DE);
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
    expect(await refused()).toMatchObject({ status: "completed", output: FULL_ACCESS_OFF_DE });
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
  // A DM a restart put back in the queue kept the slot of its first start (1.0.20 routines.ts:3376) when dispatch then refused it, and
  // the two clock reads of that refusal can be apart (a pause between them): neither is a turn.
  const requeuedId = `${run.id}-requeued`, gapId = `${run.id}-gap`, otherWordsId = `${run.id}-other-words`;
  appendFileSync(file, `${JSON.stringify({ ...snapshot, startedAt: snapshot.finishedAt, output: PLAIN_OFF })}\n`
    + `${JSON.stringify({ ...snapshot, id: noLimitsId, startedAt: snapshot.finishedAt, output: NO_LIMITS_OFF })}\n`
    + `${JSON.stringify({ ...snapshot, output: PLAIN_OFF, id: requeuedId, startedAt: snapshot.finishedAt, slotAt: snapshot.finishedAt - 60_000 })}\n`
    + `${JSON.stringify({ ...snapshot, output: PLAIN_OFF, id: gapId, startedAt: snapshot.finishedAt - 5_000 })}\n`
    + `${JSON.stringify({ ...snapshot, id: otherWordsId, startedAt: snapshot.finishedAt, output: "Channel work could not start." })}\n`);
  await restart();
  const legacy = await runsFor("REFUSED_AT_DISPATCH");
  // The 1.0.25 shape is what the server loaded: completed, the Channel messages off line, a start time.
  expect(legacy.find(row => row.id === run.id)).toMatchObject({ status: "completed", startedAt: snapshot.finishedAt, output: PLAIN_OFF });
  expect(legacy.find(row => row.id === noLimitsId)).toMatchObject({ status: "completed", startedAt: snapshot.finishedAt, output: NO_LIMITS_OFF });
  expect(legacy.find(row => row.id === requeuedId)).toMatchObject({ status: "completed", startedAt: snapshot.finishedAt, slotAt: snapshot.finishedAt - 60_000 });
  expect(legacy.find(row => row.id === gapId)).toMatchObject({ status: "completed", startedAt: snapshot.finishedAt - 5_000, finishedAt: snapshot.finishedAt });
  const feed = ((await ok("GET", "/api/remote-control")).actions as { runId: string }[]).map(row => row.runId);
  expect(feed.length).toBeGreaterThan(0);
  expect(feed).not.toContain(run.id);
  expect(feed).not.toContain(noLimitsId);
  expect(feed).not.toContain(requeuedId);
  expect(feed).not.toContain(gapId);
  expect(legacy.find(row => row.id === otherWordsId)).toMatchObject({ status: "completed", startedAt: snapshot.finishedAt, output: "Channel work could not start." });
  expect(feed).not.toContain(otherWordsId);
}, 120_000);

// 1.0.26 H212 (MAIN-RULING 2026-12-11T15:41Z; Astra :21111/:25073): a DM run that started and answered with the very words of the
// Channel messages off line ran as the owner, so the feed lists it. On the base the feed drops any completed run with those words.
// The same run as older builds saved it (no slotAt, or no channelTurnId, with nullable cost) is listed too.
it("S-SAME-WORDS: a DM run that answered in the words of the Channel messages off line is in the feed", async () => {
  rmSync(pauseFile(), { force: true });
  await restart();
  expect(await dmStartsNothing("SAME_WORDS_MARKER what does the channel setting say")).toHaveLength(1);
  const ran = async () => (await runsFor("SAME_WORDS_MARKER"))[0];
  await until("the same-words DM run is settled", async () => !["queued", "running", "waiting"].includes((await ran())?.status));
  const run = await ran();
  // It ran: a start, its engine turn, and the refusal's exact words as its answer.
  expect(run).toMatchObject({ status: "completed", output: PLAIN_OFF, startedAt: expect.any(Number), slotAt: expect.any(Number), channelTurnId: expect.any(String) });
  const dir = join(fixture.info.dataDir, "events", "routine-runs");
  const file = readdirSync(dir).map(name => join(dir, name)).find(path => readFileSync(path, "utf8").includes(run.id));
  if (!file) throw new Error(`no journal file holds ${run.id}`);
  const saved = readFileSync(file, "utf8").split("\n").filter(Boolean).map(line => { try { return JSON.parse(line); } catch { return null; } })
    .filter(line => line?.id === run.id).at(-1);
  const { $c: _tag, slotAt: _slot, ...unslotted } = saved;
  const preSlotId = `${run.id}-preslot`;
  const { channelTurnId: _turn, ...unbound } = unslotted;
  const preTurnId = `${run.id}-preturn`;
  appendFileSync(file, `${JSON.stringify({ ...unslotted, id: preSlotId })}\n`
    + `${JSON.stringify({ ...unbound, id: preTurnId, cost: null })}\n`);
  await restart();
  const loaded = await runsFor("SAME_WORDS_MARKER");
  expect(loaded.find(row => row.id === preSlotId)).toMatchObject({ status: "completed", output: PLAIN_OFF, startedAt: run.startedAt, finishedAt: run.finishedAt, channelTurnId: run.channelTurnId });
  expect(loaded.find(row => row.id === preSlotId).slotAt).toBeUndefined();
  const preTurn = loaded.find(row => row.id === preTurnId);
  expect(preTurn).toMatchObject({ status: "completed", cost: null });
  expect(preTurn.channelTurnId).toBeUndefined();
  expect(preTurn.slotAt).toBeUndefined();
  const feed = ((await ok("GET", "/api/remote-control")).actions as { runId: string }[]).map(row => row.runId);
  // One assertion names every row the feed left out, so each row's failure shows on its own.
  expect(Object.entries({ ran: run.id, preSlot: preSlotId, preTurnId }).filter(([, id]) => !feed.includes(id)).map(([row]) => row)).toEqual([]);
}, 180_000);

// Legacy snapshots came from either a pre-work provider limit and then a dispatch refusal, or a retry that really completed.
it("S-LIMIT-RETRY: the old limit attempt is not activity, and the retry that worked is", async () => {
  const ran = (await runsFor("SAME_WORDS_MARKER")).find(row => row.channelTurnId && row.slotAt) as RoutineRun;
  const script = join(fixture.info.dataDir, "retry-script.json");
  writeFileSync(script, JSON.stringify([
    [["text", PLAIN_OFF]],
    [["tool", "the fixture tool completed"]],
    [["limit429", String(Math.floor(Date.now() / 1000) + 300)]],
    [],
  ]));
  await restart();
  // These historical retries kept transcript rows while memory capture was off.
  await ok("POST", "/api/memory/action", { action: "configure", mode: "off" });
  dm(nextUpdate++, "LEGACY_RETRY_REPLY report the setting");
  const replyRun = async () => (await runsFor("LEGACY_RETRY_REPLY"))[0] as RoutineRun;
  await until("the reply-only DM completed", async () => (await replyRun())?.status === "completed");
  dm(nextUpdate++, "LEGACY_RETRY_TOOL finish the export");
  const toolRun = async () => (await runsFor("LEGACY_RETRY_TOOL"))[0] as RoutineRun;
  await until("the tool-only DM completed", async () => (await toolRun())?.status === "completed");
  await ok("POST", "/api/memory/action", { action: "configure", mode: "capture" });
  dm(nextUpdate++, "LEGACY_LIMIT_ATTEMPT finish the summary");
  const limitRun = async () => (await runsFor("LEGACY_LIMIT_ATTEMPT"))[0] as RoutineRun;
  await until("the provider refused before work and the run was queued", async () => (await limitRun())?.limitWait !== undefined);
  const attempt = await limitRun();
  expect(attempt.cost).toBeUndefined();
  const replied = await replyRun();
  expect(replied.output).toBe(PLAIN_OFF);
  // Seed the older journal's cost from a completed turn.
  const waited = { ...attempt, cost: replied.cost };
  expect(waited).toMatchObject({ status: "queued", channelTurnId: expect.any(String) });
  expect(waited.startedAt).toBeUndefined();
  expect(waited.cost).not.toBeUndefined();

  // Released builds wrote this host retry chip with the same provider turn ID and ok:true.
  const chip = { id: "legacy-provider-retry", at: Date.now(), role: "bot", kind: "activity",
    turnId: waited.channelTurnId, murageLine: true, tool: { name: "Retrying the provider request", ok: true } };
  const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"));
  try {
    db.exec("PRAGMA busy_timeout = 5000");
    db.prepare(`INSERT INTO messages (thread_id, id, at, role, kind, text, json, seq)
      SELECT ?, ?, ?, 'bot', 'activity', '', ?, COALESCE(MAX(seq), 0) + 1 FROM messages WHERE thread_id = ?`)
      .run(waited.threadId!, chip.id, chip.at, JSON.stringify(chip), waited.threadId!);
  } finally { db.close(); }

  const dir = join(fixture.info.dataDir, "events", "routine-runs");
  const file = readdirSync(dir).map(name => join(dir, name)).find(path => readFileSync(path, "utf8").includes(waited.id));
  if (!file) throw new Error(`no journal file holds ${waited.id}`);
  const finishedAt = Date.now();
  const refused: RoutineRun = { ...waited, status: "completed", startedAt: finishedAt - 1, finishedAt, output: PLAIN_OFF };
  const retryReply = { ...replied, id: `${ran.id}-limit-retry-reply`, limitWait: waited.limitWait };
  const tool = await toolRun();
  const retryTool = { ...tool, id: `${ran.id}-limit-retry-tool`, limitWait: waited.limitWait };
  const changedWords = "Channel work could not start.";
  const legacy: RoutineRun[] = [
    refused,
    { ...refused, id: `${ran.id}-spend-cleared`, output: changedWords, attention: undefined, error: undefined },
    { ...refused, id: `${ran.id}-limit-other-words`, output: changedWords },
    retryReply,
    retryTool,
  ];
  const queued: RoutineRun = { ...waited, id: `${ran.id}-queued-retry`, prompt: "QUEUED_LIMIT_RETRY finish the summary",
    limitWait: { ...waited.limitWait!, until: finishedAt } };
  appendFileSync(file, [...legacy, queued].map(row => JSON.stringify(row) + "\n").join(""));
  rmSync(join(fixture.info.dataDir, "limit-state.json"), { force: true });
  await restart();
  const loaded = (await ok("GET", "/api/routines")).runs as RoutineRun[];
  for (const { id, status, channelTurnId, cost, output, attention, limitWait } of legacy) {
    const run = loaded.find(row => row.id === id);
    expect(run).toMatchObject({ status, channelTurnId, cost, limitWait });
    expect(run?.output).toBe(output);
    expect(run?.attention).toBe(attention);
  }
  const feed = ((await ok("GET", "/api/remote-control")).actions as { runId: string }[]).map(row => row.runId);
  const expected = new Set([retryReply.id, retryTool.id]);
  expect(legacy.filter(row => feed.includes(row.id) !== expected.has(row.id)).map(row => row.id === waited.id ? "stale-turn" : row.id.slice(ran.id.length))).toEqual([]);
}, 180_000);

it("S-RESOLVED-RETRY: the scheduler clears the old limit wait when a retry completes", async () => {
  const retried = async () => (await runsFor("QUEUED_LIMIT_RETRY"))[0];
  await until("the queued retry has settled", async () => {
    const run = await retried();
    return run && !["queued", "running", "waiting"].includes(run.status);
  });
  const run = await retried();
  expect(run).toMatchObject({ status: "completed", channelTurnId: expect.any(String) });
  const limited = (await runsFor("LEGACY_LIMIT_ATTEMPT")).find(row => row.output === PLAIN_OFF);
  expect(run.channelTurnId).not.toBe(limited.channelTurnId);
  const listed = ((await ok("GET", "/api/remote-control")).actions as { runId: string }[]).some(row => row.runId === run.id);
  expect({ limitWait: run.limitWait, listed }).toEqual({ limitWait: undefined, listed: true });
}, 120_000);

// The released writer kept limitWait after success. This retry wrote no new reply or tool,
// but the terminal fold recorded its exact outcome before the journal was reloaded.
it("S-LEGACY-EMPTY: a saved retry without transcript output stays visible", async () => {
  const run = (await runsFor("QUEUED_LIMIT_RETRY"))[0] as RoutineRun;
  const refused = (await runsFor("LEGACY_LIMIT_ATTEMPT")).find(row => row.output === PLAIN_OFF) as RoutineRun;
  expect(refused.limitWait).toBeDefined();
  const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true });
  try {
    const outcomes = db.prepare("SELECT outcome FROM memory_sources WHERE id=? AND kind='turn' AND state='active'");
    expect(outcomes.get(`turn:${run.threadId}:${run.channelTurnId}`)).toEqual({ outcome: "completed" });
    expect(outcomes.get(`turn:${refused.threadId}:${refused.channelTurnId}`)).toEqual({ outcome: "failed" });
    const output = db.prepare(`SELECT kind FROM messages WHERE thread_id=? AND role='bot'
      AND json_extract(json,'$.turnId')=?
      AND (json_extract(json,'$.turnTerminal')=1 OR json_extract(json,'$.tool.ok')=1)`);
    expect(output.all(run.threadId!, run.channelTurnId!)).toEqual([]);
  } finally { db.close(); }
  const dir = join(fixture.info.dataDir, "events", "routine-runs");
  const file = readdirSync(dir).map(name => join(dir, name)).find(path => readFileSync(path, "utf8").includes(run.id));
  if (!file) throw new Error(`no journal file holds ${run.id}`);
  const successful = { ...run, id: `${run.id}-legacy-empty`, limitWait: refused.limitWait };
  const sameWords = { ...successful, id: `${run.id}-legacy-same-words`, output: PLAIN_OFF };
  const failed = { ...refused, id: `${run.id}-legacy-failed`, prompt: run.prompt };
  const snapshots = { successful, sameWords, failed };
  await fixture.stop();
  appendFileSync(file, Object.values(snapshots).map(row => JSON.stringify(row) + "\n").join(""));
  await restart();
  const saved = await runsFor("QUEUED_LIMIT_RETRY");
  for (const row of Object.values(snapshots)) {
    expect(saved.find(item => item.id === row.id)).toMatchObject({
      status: "completed", channelTurnId: row.channelTurnId, limitWait: refused.limitWait,
    });
  }
  const feed = ((await ok("GET", "/api/remote-control")).actions as { runId: string }[]).map(row => row.runId);
  expect(Object.entries(snapshots).filter(([key, row]) => feed.includes(row.id) !== (key !== "failed")).map(([key]) => key)).toEqual([]);
}, 120_000);

it("S-LEGACY-NOCAPTURE: a journaled retry can prove completion with capture off", async () => {
  const refused = (await runsFor("LEGACY_LIMIT_ATTEMPT")).find(row => row.output === PLAIN_OFF) as RoutineRun;
  await ok("POST", "/api/memory/action", { action: "configure", mode: "off" });
  const dir = join(fixture.info.dataDir, "events", "routine-runs");
  const file = readdirSync(dir).map(name => join(dir, name)).find(path => readFileSync(path, "utf8").includes(refused.id));
  if (!file) throw new Error(`no journal file holds ${refused.id}`);
  const prompt = "NOCAPTURE_RETRY finish the summary";
  const queued: RoutineRun = { ...refused, id: `${refused.id}-nocapture`, prompt, status: "queued",
    startedAt: undefined, finishedAt: undefined, limitWait: { ...refused.limitWait!, until: Date.now() } };
  await fixture.stop();
  writeFileSync(join(fixture.info.dataDir, "retry-script.json"), JSON.stringify([[["wait", "", 4_000]]]));
  rmSync(join(fixture.info.dataDir, "retry-script-state"), { force: true });
  appendFileSync(file, JSON.stringify(queued) + "\n");
  await restart();
  const actual = async () => (await runsFor("NOCAPTURE_RETRY")).find(run => run.id === queued.id) as RoutineRun;
  await until("the capture-off retry is bound", async () => {
    const run = await actual();
    return run?.status === "running" && !!run.channelTurnId && run.channelTurnId !== refused.channelTurnId;
  });
  const running = await actual();
  await until("the capture-off retry completed", async () => (await actual())?.status === "completed");
  const completed = await actual();
  expect(completed.channelTurnId).toBe(running.channelTurnId);
  const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true });
  try {
    expect(db.prepare("SELECT 1 FROM memory_sources WHERE id=?").get(`turn:${completed.threadId}:${completed.channelTurnId}`)).toBeUndefined();
    expect(db.prepare(`SELECT kind FROM messages WHERE thread_id=? AND role='bot' AND json_extract(json,'$.turnId')=?
      AND (json_extract(json,'$.turnTerminal')=1 OR json_extract(json,'$.tool.ok')=1)`).all(completed.threadId!, completed.channelTurnId!)).toEqual([]);
  } finally { db.close(); }
  const success: RoutineRun = { ...completed, id: `${queued.id}-success`, output: PLAIN_OFF, limitWait: queued.limitWait };
  // Released compaction could leave just the terminal snapshot, with a stale wait on both outcomes.
  const compact = { ...success, id: `${queued.id}-compact` };
  const stale = { ...compact, id: `${queued.id}-stale`, channelTurnId: refused.channelTurnId, output: "No work started." };
  const after = { ...compact, id: `${queued.id}-after`, startedAt: completed.finishedAt };
  const before = { ...compact, id: `${queued.id}-before`, finishedAt: completed.startedAt };
  const stillWaiting = { ...compact, id: `${queued.id}-waiting`, limitWait: { ...queued.limitWait!, until: completed.finishedAt! } };
  const compacted = [compact, stale, after, before, stillWaiting];
  const fast: RoutineRun = { ...success, id: `${queued.id}-fast` };
  const failed: RoutineRun = { ...refused, id: `${queued.id}-failed`, prompt, output: "The channel did not start work." };
  const unrelated: RoutineRun = { ...failed, id: `${queued.id}-unrelated` };
  const otherStart: RoutineRun = { ...failed, id: `${queued.id}-other-start` };
  const nextWait: RoutineRun = { ...failed, id: `${queued.id}-next-wait`, limitWait: { ...queued.limitWait!, n: queued.limitWait!.n + 1 } };
  await fixture.stop();
  const { runsCommit } = JSON.parse(readFileSync(join(fixture.info.dataDir, "routines.json"), "utf8")) as { runsCommit: number };
  expect(Number.isSafeInteger(runsCommit)).toBe(true);
  const snapshots = [
    { ...queued, id: success.id },
    { ...running, id: success.id },
    success,
    success,
    { ...running, id: fast.id, channelTurnId: undefined },
    fast,
    { ...running, id: failed.id, channelTurnId: failed.channelTurnId },
    { ...queued, id: failed.id, channelTurnId: failed.channelTurnId },
    { ...running, id: failed.id, channelTurnId: failed.channelTurnId, $c: runsCommit + 1 },
    failed,
    { ...running, id: unrelated.id },
    unrelated,
    { ...running, id: otherStart.id, channelTurnId: undefined, startedAt: otherStart.startedAt! - 1 },
    otherStart,
    { ...running, id: nextWait.id, channelTurnId: nextWait.channelTurnId },
    nextWait,
    ...compacted,
  ];
  appendFileSync(file, snapshots.map(row => JSON.stringify(row) + "\n").join(""));
  await restart();
  const saved = await runsFor("NOCAPTURE_RETRY");
  const expected = [success, fast, failed, unrelated, otherStart, nextWait, ...compacted];
  for (const row of expected) {
    expect(saved.find(item => item.id === row.id)).toMatchObject({ status: "completed", channelTurnId: row.channelTurnId });
  }
  const mismatches = async () => {
    const feed = ((await ok("GET", "/api/remote-control")).actions as { runId: string }[]).map(row => row.runId);
    const mismatched = expected.filter(row => feed.includes(row.id) !== (row === success || row === fast || row === compact));
    // The journal must also preserve the recovered completion independently of transcript retention.
    const reloaded = await runsFor("NOCAPTURE_RETRY");
    for (const row of [success, fast]) if (reloaded.find(item => item.id === row.id)?.limitWait) mismatched.push(row);
    return mismatched.map(row => row.id.slice(queued.id.length));
  };
  const firstBoot = await mismatches();
  const onDisk = readFileSync(file, "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line) as RoutineRun);
  expect(onDisk.filter(row => row.id === success.id)).toHaveLength(1);
  await restart();
  expect({ firstBoot, restart: await mismatches() }).toEqual({ firstBoot: [], restart: [] });
}, 120_000);
