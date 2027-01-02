// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The bubble's, dock's and menu bar panel's own send (electron/main.mjs sendDirectToBot, the real function text), against a booted server.
import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { afterEach, beforeAll, expect, it } from "vitest";
import { BASE, DESKTOP_HEADERS, desktopApi, fakeClaudeDump, home } from "./testing/index-harness.ts";

beforeAll(async () => {
  expect((await desktopApi("POST", "/api/memory/action", { action: "configure", mode: "off" })).status).toBe(200);
});

const dbPath = () => join(home, ".murage", "messages.db");
function holdLock() {
  const holder = new DatabaseSync(dbPath());
  holder.exec("PRAGMA busy_timeout=5000");
  holder.exec("BEGIN IMMEDIATE");
  return () => { holder.exec("COMMIT"); holder.close(); };
}
function lines(threadId: string) {
  const reader = new DatabaseSync(dbPath(), { readOnly: true });
  try { return reader.prepare("SELECT text FROM messages WHERE thread_id=? AND role='user' ORDER BY at").all(threadId).map(row => String(row.text)); }
  finally { reader.close(); }
}
/** Accepted sends, whether their line is written already or they wait behind a running turn. */
function accepted(threadId: string) {
  const reader = new DatabaseSync(dbPath(), { readOnly: true });
  try { return Number((reader.prepare("SELECT COUNT(*) AS n FROM owner_sends WHERE thread_id=?").get(threadId) as { n: number }).n); }
  finally { reader.close(); }
}
const sendRow = (threadId: string, sendId: string) => {
  const reader = new DatabaseSync(dbPath(), { readOnly: true });
  try { return reader.prepare("SELECT queue_id, status FROM owner_sends WHERE thread_id=? AND send_id=?").get(threadId, sendId) as { queue_id: string; status: string }; }
  finally { reader.close(); }
};
const queueIdOf = (threadId: string, sendId: string) => sendRow(threadId, sendId).queue_id;
const statusOf = (threadId: string, sendId: string) => sendRow(threadId, sendId).status;
const main = readFileSync(new URL("../electron/main.mjs", import.meta.url), "utf8");
const start = main.indexOf(`/** The tray panel's and the pinned bubble's "send"`);
const end = main.indexOf("/** One message to the window that owns a home", start);
if (start < 0 || end < start) throw new Error("sendDirectToBot moved");
function desktop(pinned: string | (() => string), fetchImpl: typeof fetch = fetch) {
  const scope = {
    serverReady: true, desktopSurfaceSecret: DESKTOP_HEADERS["x-murage-surface-secret"], desktopShutdownStarted: false, desktopRecoveryMode: false,
    desktopDataOwner: {}, serverProc: {}, SERVER_PORT: Number(new URL(BASE).port), notifySurfaces: { get: () => ({ pinnedBotId: typeof pinned === "string" ? pinned : pinned() }) },
    harnessJson: async (route: string) => (await fetch(`${BASE}${route}`, { headers: DESKTOP_HEADERS })).json(), randomUUID, fetch: fetchImpl,
  };
  return new Function(...Object.keys(scope), `${main.slice(start, end)}; return sendDirectToBot;`)(...Object.values(scope)) as (who: unknown, text: string, sendId: string) => Promise<{ ok: boolean; reason?: string }>;
}
const bots: string[] = [];
const newBot = async () => {
  const bot = (await desktopApi("POST", "/api/bots")).body.bot as { id: string; threadId: string };
  bots.push(bot.id);
  return bot;
};
// The stand-in engine never ends a turn by itself. Each case stops its own turns, so the next case's engine starts on a quiet server.
afterEach(async () => {
  for (const id of bots.splice(0)) await expect.poll(async () => {
    const answer = await desktopApi("GET", `/api/bots/${id}`);
    if (answer.status === 404) return [];
    const working = (answer.body.bot.tasks as { threadId: string; busy?: boolean }[]).filter(task => task.busy).map(task => task.threadId);
    for (const threadId of working) await desktopApi("POST", `/api/bots/${id}/interrupt`, { threadId });
    return working;
  }, { timeout: 25_000, message: "this case's turns stop" }).toEqual([]);
}, 60_000);

const UNKNOWN = { ok: false, reason: "delivery-unknown" }, ARRIVED = { ok: false, reason: "arrived" }, GONE = { ok: false, reason: "gone" };
/** The words arrive; the answer to the first press never does. */
function losing(first: () => Promise<unknown> = async () => {}) {
  let lose = true;
  return (async (input, init) => {
    const answer = await fetch(input, init);
    if (lose && init?.method === "POST") { lose = false; await first(); throw new Error("connection closed"); }
    return answer;
  }) as typeof fetch;
}

it("a draft pressed again after a slow answer is one message, and a new draft with the same words is a new message", async () => {
  const bot = await newBot(), send = desktop(bot.id), draft = randomUUID();
  const release = holdLock();
  let first: unknown;
  try { first = await send("pinned", "fixture quick words", draft); } finally { release(); }
  expect(first).toEqual(UNKNOWN); // the desktop stopped waiting; the server still holds the message
  expect(await send("pinned", "fixture quick words", draft)).toEqual({ ok: true });
  expect(accepted(bot.threadId)).toBe(1);
  expect(await send({ botId: bot.id }, "fixture quick words", randomUUID())).toEqual({ ok: true });
  expect(accepted(bot.threadId)).toBe(2);
}, 60_000);

it("a meant second yes after an unanswered one is its own message", async () => {
  const bot = await newBot(), send = desktop(bot.id, losing());
  expect((await send("pinned", "yes", randomUUID())).ok).toBe(false);
  // the owner cleared the box and typed the same word again: a new draft
  expect(await send("pinned", "yes", randomUUID())).toEqual({ ok: true });
  expect(accepted(bot.threadId)).toBe(2);
}, 60_000);

it("a lost answer: the same draft stays with the bot and chat it was sent to, another draft is its own message", async () => {
  const bot = await newBot(), other = await newBot(), draft = randomUUID();
  let pinned = bot.id;
  const send = desktop(() => pinned, losing());
  expect(await send("pinned", "fixture first", draft)).toEqual(UNKNOWN);
  // before pressing again the owner opens a new chat with the bot and pins another bot
  const task = await desktopApi("POST", `/api/bots/${bot.id}/tasks`, { title: "Another chat" });
  expect(task.status).toBe(201);
  pinned = other.id;
  expect(await send("pinned", "fixture first", draft)).toEqual({ ok: true });
  expect([accepted(bot.threadId), accepted(task.body.task.threadId), accepted(other.threadId)]).toEqual([1, 0, 0]);
  pinned = bot.id;
  expect(await send("pinned", "fixture second", randomUUID())).toEqual({ ok: true });
  expect([accepted(bot.threadId), accepted(task.body.task.threadId)]).toEqual([1, 1]);
  expect(lines(bot.threadId)).toEqual(["fixture first"]);
}, 60_000);

it("a refused quick message is not tied to its old chat", async () => {
  const bot = await newBot(), draft = randomUUID();
  let refuse = true;
  const send = desktop(bot.id, async (input, init) => {
    if (refuse && init?.method === "POST") return new Response("{}", { status: 409 });
    return fetch(input, init);
  });
  expect(await send("pinned", "fixture refused", draft)).toEqual({ ok: false });
  refuse = false;
  const task = await desktopApi("POST", `/api/bots/${bot.id}/tasks`, { title: "Next chat" });
  expect(await send("pinned", "fixture refused", draft)).toEqual({ ok: true });
  expect(lines(bot.threadId)).toEqual([]);
  expect(lines(task.body.task.threadId)).toEqual(["fixture refused"]);
}, 60_000);

it("a quick message the owner took back in the chat is said to be taken back; an edit sends it", async () => {
  const bot = await newBot(), draft = randomUUID();
  const send = desktop(bot.id, losing(() => desktopApi("DELETE", `/api/bots/${bot.id}/queue/${queueIdOf(bot.threadId, draft)}`)));
  // a running turn, so the quick message waits its turn
  expect((await desktopApi("POST", `/api/bots/${bot.id}/messages`, { text: "__fixture_hold_authority__", threadId: bot.threadId })).status).toBe(202);
  expect(await send("pinned", "fixture taken back", draft)).toEqual(UNKNOWN);
  expect(statusOf(bot.threadId, draft)).toBe("cancelled");
  expect(await send("pinned", "fixture taken back", draft)).toEqual({ ok: false, reason: "taken-back" });
  expect(accepted(bot.threadId)).toBe(2);
  expect(await send("pinned", "fixture taken back", randomUUID())).toEqual({ ok: true });
  expect(accepted(bot.threadId)).toBe(3);
}, 60_000);

for (const [how, fixtureMarker] of [["failed", "__fixture_fail_turn__"], ["was stopped", "__fixture_hold_authority__"]] as const) it(`a draft whose turn ${how} is never run a second time by pressing Send again`, async () => {
  const bot = await newBot(), draft = randomUUID();
  const words = `${fixtureMarker} fixture work ${draft}`;
  const settled = () => {
    const reader = new DatabaseSync(dbPath(), { readOnly: true });
    try { return reader.prepare("SELECT phase, delivery, terminal_outcome AS outcome FROM send_attempts WHERE thread_id=? AND send_id=?").get(bot.threadId, draft) as { phase: string; delivery: string; outcome: string | null } | undefined; }
    finally { reader.close(); }
  };
  const send = desktop(bot.id, losing());
  expect(await send("pinned", words, draft)).toEqual(UNKNOWN);
  // Other turns can replace the last-prompt dump before this draft's receipt is read.
  await expect.poll(() => readFileSync(fakeClaudeDump + ".jsonl", "utf8").includes(words) || JSON.stringify(settled() ?? "no attempt yet"), {
    timeout: 60_000, message: "the engine received this draft",
  }).toBe(true);
  if (how === "was stopped") {
    await expect.poll(() => settled()?.phase, { timeout: 30_000 }).toBe("running");
    expect((await desktopApi("POST", `/api/bots/${bot.id}/interrupt`, { threadId: bot.threadId })).status).toBe(200);
  }
  await expect.poll(settled, { timeout: 30_000 }).toEqual({ phase: "terminal", delivery: "submitted", outcome: how === "failed" ? "failed" : "stopped" });
  const answers = [await send("pinned", words, draft), await send("pinned", words, draft)];
  expect(accepted(bot.threadId)).toBe(1);
  expect(answers).toEqual([ARRIVED, ARRIVED]);
}, 90_000);

it("a draft whose bot was deleted says so, on the repeat and on a first press", async () => {
  const bot = await newBot(), other = await newBot(), draft = randomUUID();
  let pinned = bot.id;
  const send = desktop(() => pinned, losing());
  expect(await send("pinned", "fixture words", draft)).toEqual(UNKNOWN);
  // its turn is stopped first: a bot that is working is not deleted
  expect((await desktopApi("POST", `/api/bots/${bot.id}/interrupt`, { threadId: bot.threadId })).status).toBe(200);
  await expect.poll(async () => (await desktopApi("DELETE", `/api/bots/${bot.id}`)).status, { timeout: 30_000 }).toBe(200);
  expect(await send("pinned", "fixture words", draft)).toEqual(GONE);
  expect(await send("pinned", "fixture words", draft)).toEqual(GONE);
  expect(await send({ botId: bot.id }, "fixture other words", randomUUID())).toEqual(GONE);
  // another bot is pinned meanwhile: the draft may have run already, so however often it is pressed it goes to nobody
  pinned = other.id;
  expect(await send("pinned", "fixture words", draft)).toEqual(GONE);
  expect(await send("pinned", "fixture words", draft)).toEqual(GONE);
  expect(accepted(other.threadId)).toBe(0);
  // a new draft is the owner's own new message, sent once
  expect(await send("pinned", "fixture words", randomUUID())).toEqual({ ok: true });
  expect(accepted(other.threadId)).toBe(1);
}, 60_000);

it("a draft whose chat was deleted never goes to the bot's next chat", async () => {
  const bot = await newBot(), draft = randomUUID();
  const chat = (await desktopApi("POST", `/api/bots/${bot.id}/tasks`, { title: "Short chat" })).body.task.threadId as string;
  const send = desktop(bot.id, losing());
  expect(await send("pinned", "fixture words", draft)).toEqual(UNKNOWN);
  expect(accepted(chat)).toBe(1);
  expect((await desktopApi("POST", `/api/bots/${bot.id}/interrupt`, { threadId: chat })).status).toBe(200);
  await expect.poll(async () => (await desktopApi("DELETE", `/api/bots/${bot.id}/tasks/${chat}`)).status, { timeout: 30_000 }).toBe(200);
  for (let press = 0; press < 3; press++) expect(await send("pinned", "fixture words", draft)).toEqual(GONE);
  expect(accepted(bot.threadId)).toBe(0);
}, 60_000);

it("a receipt the server cannot tell the end of is not Sent", async () => {
  const bot = await newBot(), draft = randomUUID(), send = desktop(bot.id, losing());
  expect((await send("pinned", "__fixture_fail_turn__ unsure", draft)).ok).toBe(false);
  const db = new DatabaseSync(dbPath());
  try {
    db.exec("PRAGMA busy_timeout=5000");
    await expect.poll(() => (db.prepare("SELECT phase FROM send_attempts WHERE thread_id=?").get(bot.threadId) as { phase: string } | undefined)?.phase, { timeout: 30_000 }).toBe("terminal");
    db.prepare("UPDATE send_attempts SET delivery='uncertain', terminal_outcome='abandoned_uncertain' WHERE thread_id=?").run(bot.threadId);
  } finally { db.close(); }
  expect((await send("pinned", "__fixture_fail_turn__ unsure", draft)).ok).toBe(false);
  expect(await send("pinned", "__fixture_fail_turn__ unsure", draft)).toEqual(UNKNOWN);
  expect(accepted(bot.threadId)).toBe(1);
}, 60_000);
