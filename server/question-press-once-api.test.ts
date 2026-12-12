// SPDX-License-Identifier: AGPL-3.0-or-later
// MC63 ownerwords2 item 2: one owner press answers one question once. A typed "1" with its send id answers the open question; when its
// acknowledgement is lost the app sends the same press again, and by then the next question is open. The replay answers nothing new.
// The owner's own next press, on desktop or on the paired phone, still answers. Real server, fake engine (AskUserQuestion, two parts).
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { fixtureDisplayApi } from "./testing/display-fixture.ts";
import { raiseLevel } from "./testing/raise-level.ts";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { assertNoDecisionContinuations } from "./installation-decision-downgrade.ts";

let fixture: VerificationServer;
let model: string;
let headers: Record<string, string> = {};
const phone = { "x-test-bare-loopback": "1", "x-murage-companion": "1", "x-murage-companion-token": "c".repeat(64) };

const api = fixtureDisplayApi(() => join(fixture.info.dataDir, "messages.db"), async (method: string, path: string, body?: unknown, extra?: Record<string, string>) => {
  const response = await fetch(fixture.info.url + path, { method, headers: { ...(extra ?? headers), "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await response.text();
  return { status: response.status, body: (text ? JSON.parse(text) : {}) as any };
});
const messages = async (threadId: string) => (await api("GET", `/api/threads/${threadId}/messages?limit=200`)).body.messages as any[];
const transcript = async (threadId: string) => JSON.stringify(await messages(threadId));
const questionCard = async (threadId: string) => (await messages(threadId)).filter(message => message.card?.questions?.length).at(-1);

beforeAll(async () => {
  fixture = await launchVerificationServer(process.env, undefined);
  const proof = await api("GET", "/api/desktop-secret");
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.body.secret };
  model = (await api("GET", "/api/instances")).body.instances.find((instance: any) => instance.instanceId === "verification").models.options[0].id;
}, 120_000);
afterAll(async () => { await fixture?.close(); });

async function asked(name: string) {
  const created = await api("POST", "/api/bots", { name, modelSelection: { instanceId: "verification", model } });
  expect(created.status).toBe(201);
  const bot = created.body.bot as { id: string; threadId: string };
  // No limits, as an owner who lets the bot work runs it: the engine's question is the owner's question, answered by a typed reply
  expect((await raiseLevel((method, path, body) => api(method, path, body), bot.id, { fullAccess: true, acknowledgeFullAccess: true, noLimits: true, acknowledgeNoLimits: true })).status).toBe(200);
  expect((await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "__fixture_ask_user_question__" })).status).toBe(202);
  await expect.poll(async () => Boolean(await questionCard(bot.threadId)), { timeout: 15_000 }).toBe(true);
  return bot;
}
const questionRows = (threadId: string) => {
  const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true });
  try { return (db.prepare("SELECT why, state FROM approval_records WHERE thread_id=? ORDER BY created_at, rowid").all(threadId) as { why: string; state: string }[]).map(row => `${row.why}:${row.state}`); }
  finally { db.close(); }
};
const press = (bot: { id: string; threadId: string }, text: string, sendId: string, extra?: Record<string, string>) =>
  api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text, sendId }, extra);

it.each([["desktop", undefined], ["phone", phone]] as const)("a replayed %s press answers nothing new; the owner's next press answers", async (surface, extra) => {
  const bot = await asked(`Question press ${surface}`);
  const first = await press(bot, "1", `press-${surface}-one-fixture`, extra);
  // the acknowledgement is lost: the same press comes again, now that the second part is open
  const replay = await press(bot, "1", `press-${surface}-one-fixture`, extra);
  // the owner's own next press picks the second part's second option
  const next = await press(bot, "2", `press-${surface}-two-fixture`, extra);
  await expect.poll(() => transcript(bot.threadId), { timeout: 15_000 }).toContain("Your questions have been answered");
  const said = await transcript(bot.threadId);
  const observed = { first: [first.status, first.body.questionAnswered ?? null], replay: [replay.status, replay.body.questionAnswered ?? null],
    next: [next.status, next.body.questionAnswered ?? null], format: /use\?\\"=\\"(\w+)/.exec(said)?.[1] ?? null, sections: /include\?\\"=\\"(\w+)/.exec(said)?.[1] ?? null,
    rows: questionRows(bot.threadId), chat: (await messages(bot.threadId)).filter(m => m.role === "user").map(m => m.text) };
  console.info("QUESTION-PRESS-OBSERVED", surface, JSON.stringify(observed));
  expect(observed).toEqual({ first: [202, true], replay: [202, true], next: [202, true], format: "Summary", sections: "Findings",
    rows: ["question:answered"], chat: ["__fixture_ask_user_question__"] });
}, 60_000);

// Going back to 1.0.25 refuses on any decision_continuations row (assertNoDecisionContinuations, installation-memory-downgrade). The
// fixture's own run leaves rows there already, so the check runs on a copy holding only the rows the press and its answers added.
const continuationKeys = () => {
  const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true });
  try { return (db.prepare("SELECT key FROM decision_continuations ORDER BY key").all() as { key: string }[]).map(row => row.key); } finally { db.close(); }
};
const downgradeCheck = (before: string[]) => {
  const added = continuationKeys().filter(key => !before.includes(key));
  const db = new DatabaseSync(":memory:");
  try {
    db.exec("CREATE TABLE decision_continuations(key TEXT PRIMARY KEY, value TEXT NOT NULL)");
    for (const key of added) db.prepare("INSERT INTO decision_continuations VALUES(?, '1')").run(key);
    assertNoDecisionContinuations(db); return "ok";
  } catch (error) { return (error as { code?: string }).code ?? String(error); } finally { db.close(); }
};
const pressesKept = (threadId: string) => {
  const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true });
  try { return (db.prepare("SELECT count(*) AS n FROM approval_records WHERE thread_id=? AND answer LIKE '%presses%'").get(threadId) as { n: number }).n; }
  finally { db.close(); }
};

it("going back stays open right after an answered part and after the question settles; deleting the bot leaves nothing", async () => {
  const bot = await asked("Question press downgrade");
  const before = continuationKeys();
  const first = await press(bot, "1", "press-downgrade-one-fixture");
  const afterPart = [downgradeCheck(before), pressesKept(bot.threadId)];
  const next = await press(bot, "2", "press-downgrade-two-fixture");
  await expect.poll(() => transcript(bot.threadId), { timeout: 15_000 }).toContain("Your questions have been answered");
  const afterSettled = [downgradeCheck(before), pressesKept(bot.threadId)];
  // a bot whose turn is still ending refuses deletion (409): the owner deletes it once it is idle
  await expect.poll(async () => (await api("GET", `/api/bots/${bot.id}`)).body.bot?.busy, { timeout: 15_000 }).toBe(false);
  expect((await api("DELETE", `/api/bots/${bot.id}`)).status).toBeLessThan(300);
  const observed = { first: first.status, next: next.status, afterPart, afterSettled, afterDelete: [downgradeCheck(before), pressesKept(bot.threadId)] };
  console.info("QUESTION-PRESS-DOWNGRADE", JSON.stringify(observed));
  expect(observed).toEqual({ first: 202, next: 202, afterPart: ["ok", 1], afterSettled: ["ok", 0], afterDelete: ["ok", 0] });
}, 60_000);

// MAIN's row: the first press was lost before anything was recorded (it never reached the server); Send again answers part one, once
it("a press lost before it was recorded answers part one on Send again, once", async () => {
  const bot = await asked("Question press lost");
  const again = await press(bot, "1", "press-lost-one-fixture");
  const replay = await press(bot, "1", "press-lost-one-fixture");
  const next = await press(bot, "2", "press-lost-two-fixture");
  await expect.poll(() => transcript(bot.threadId), { timeout: 15_000 }).toContain("Your questions have been answered");
  const said = await transcript(bot.threadId);
  const observed = { again: [again.status, again.body.questionAnswered ?? null], replay: [replay.status, replay.body.questionAnswered ?? null],
    next: [next.status, next.body.questionAnswered ?? null], format: /use\?\\"=\\"(\w+)/.exec(said)?.[1] ?? null, sections: /include\?\\"=\\"(\w+)/.exec(said)?.[1] ?? null,
    chat: (await messages(bot.threadId)).filter(m => m.role === "user").map(m => m.text) };
  console.info("QUESTION-PRESS-LOST", JSON.stringify(observed));
  expect(observed).toEqual({ again: [202, true], replay: [202, true], next: [202, true], format: "Summary", sections: "Findings", chat: ["__fixture_ask_user_question__"] });
}, 60_000);

// A restart between the press and Send again: the part stays stored with its press; the replay is never the owner's new words
it("after a restart between the press and Send again, the replay answers nothing new", async () => {
  const bot = await asked("Question press restart");
  const before = continuationKeys();
  const first = await press(bot, "1", "press-restart-one-fixture");
  await fixture.restart();
  const proof = await api("GET", "/api/desktop-secret");
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.body.secret };
  const replay = await press(bot, "1", "press-restart-one-fixture");
  const observed = { first: [first.status, first.body.questionAnswered ?? null], replay: [replay.status, replay.body.questionAnswered ?? null],
    rows: questionRows(bot.threadId), chat: (await messages(bot.threadId)).filter(m => m.role === "user").map(m => m.text), downgrade: downgradeCheck(before) };
  console.info("QUESTION-PRESS-RESTART", JSON.stringify(observed));
  expect(observed).toEqual({ first: [202, true], replay: [202, true], rows: observed.rows, chat: ["__fixture_ask_user_question__"], downgrade: "ok" });
}, 120_000);

// MC63 pressonce4 GAP: the answer to the app is lost, the message shows as failed and the owner presses the real Send again. That
// press is the same message (its send id) with its own action id (resend: true, actionId). It answers nothing new: the rule is about
// the same message of the owner, whatever button sent it. A genuinely new message with the same words is a new answer.
const sendAgain = (bot: { id: string; threadId: string }, text: string, sendId: string, actionId: string, extra?: Record<string, string>) =>
  api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text, sendId, resend: true, actionId }, extra);
const answered = async (bot: { id: string; threadId: string }) => {
  await expect.poll(() => transcript(bot.threadId), { timeout: 15_000 }).toContain("Your questions have been answered");
  const said = await transcript(bot.threadId);
  return { format: /use\?\\"=\\"(\w+)/.exec(said)?.[1] ?? null, sections: /include\?\\"=\\"(\w+)/.exec(said)?.[1] ?? null };
};
const reply = (r: { status: number; body: any }) => [r.status, r.body.questionAnswered ?? null];

it.each([["desktop", undefined], ["phone", phone]] as const)("the owner's Send again on %s after part one was stored and its answer lost answers nothing new; the next press answers part two", async (surface, extra) => {
  const bot = await asked(`Question send again ${surface}`);
  const first = await press(bot, "1", `again-${surface}-one-fixture`, extra);
  const again = await sendAgain(bot, "1", `again-${surface}-one-fixture`, `again-${surface}-action-fixture`, extra);
  const during = questionRows(bot.threadId);
  const next = await press(bot, "2", `again-${surface}-two-fixture`, extra);
  const observed = { first: reply(first), again: reply(again), during, next: reply(next), ...(await answered(bot)), rows: questionRows(bot.threadId),
    chat: (await messages(bot.threadId)).filter(m => m.role === "user").map(m => m.text) };
  console.info("QUESTION-SEND-AGAIN", surface, JSON.stringify(observed));
  expect(observed).toEqual({ first: [202, true], again: [202, true], during: ["question:open"], next: [202, true], format: "Summary", sections: "Findings",
    rows: ["question:answered"], chat: ["__fixture_ask_user_question__"] });
}, 60_000);

it("a genuinely new message with the same words is a new answer", async () => {
  const bot = await asked("Question same words");
  const first = await press(bot, "1", "words-one-fixture");
  const second = await press(bot, "1", "words-two-fixture");
  const observed = { first: reply(first), second: reply(second), ...(await answered(bot)), chat: (await messages(bot.threadId)).filter(m => m.role === "user").map(m => m.text) };
  console.info("QUESTION-SAME-WORDS", JSON.stringify(observed));
  expect(observed).toEqual({ first: [202, true], second: [202, true], format: "Summary", sections: "Intro", chat: ["__fixture_ask_user_question__"] });
}, 60_000);

it("Send again pressed on desktop and on the phone at the same moment answers nothing new; the next press answers part two", async () => {
  const bot = await asked("Question send again two devices");
  const first = await press(bot, "1", "again-both-one-fixture");
  const [desk, tel] = await Promise.all([sendAgain(bot, "1", "again-both-one-fixture", "again-both-desk-fixture"),
    sendAgain(bot, "1", "again-both-one-fixture", "again-both-tel-fixture", phone)]);
  const during = questionRows(bot.threadId);
  const next = await press(bot, "2", "again-both-two-fixture", phone);
  const observed = { first: reply(first), desk: reply(desk), tel: reply(tel), during, next: reply(next), ...(await answered(bot)),
    chat: (await messages(bot.threadId)).filter(m => m.role === "user").map(m => m.text) };
  console.info("QUESTION-SEND-AGAIN-BOTH", JSON.stringify(observed));
  expect(observed).toEqual({ first: [202, true], desk: [202, true], tel: [202, true], during: ["question:open"], next: [202, true], format: "Summary", sections: "Findings",
    chat: ["__fixture_ask_user_question__"] });
}, 60_000);

it("after a restart between the press and the owner's Send again, the Send again answers nothing new", async () => {
  const bot = await asked("Question send again restart");
  const first = await press(bot, "1", "again-restart-one-fixture");
  await fixture.restart();
  const proof = await api("GET", "/api/desktop-secret");
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.body.secret };
  const again = await sendAgain(bot, "1", "again-restart-one-fixture", "again-restart-action-fixture");
  const observed = { first: reply(first), again: reply(again), chat: (await messages(bot.threadId)).filter(m => m.role === "user").map(m => m.text) };
  console.info("QUESTION-SEND-AGAIN-RESTART", JSON.stringify(observed));
  expect(observed).toEqual({ first: [202, true], again: [202, true], chat: ["__fixture_ask_user_question__"] });
}, 120_000);
