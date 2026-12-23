// SPDX-License-Identifier: AGPL-3.0-or-later
// H210 (MAIN-RULING ANSWERS AND FORGET, q1026-asksettle): an answer belongs to exactly one question, also after a reconnect. The owner's
// typed press settles a question; its acknowledgement is lost and the app sends the same press again once it is back, and by then the
// bot asked its NEXT question. The replay answers nothing new: the next question stays unanswered until the owner's own next press.
// Both presses of the settled question are replayed: the one that settled it and the one that answered its first part.
// Real server, fake engine (AskUserQuestion, two parts), the owner send route.
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { fixtureDisplayApi } from "./testing/display-fixture.ts";
import { raiseLevel } from "./testing/raise-level.ts";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";

let fixture: VerificationServer;
let model: string;
let headers: Record<string, string> = {};

const api = fixtureDisplayApi(() => join(fixture.info.dataDir, "messages.db"), async (method: string, path: string, body?: unknown) => {
  const response = await fetch(fixture.info.url + path, { method, headers: { ...headers, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await response.text();
  return { status: response.status, body: (text ? JSON.parse(text) : {}) as any };
});
const messages = async (threadId: string) => (await api("GET", `/api/threads/${threadId}/messages?limit=200`)).body.messages as any[];
const questionCards = async (threadId: string) => (await messages(threadId)).filter(message => message.card?.questions?.length);

beforeAll(async () => {
  fixture = await launchVerificationServer(process.env, undefined);
  const proof = await api("GET", "/api/desktop-secret");
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.body.secret };
  model = (await api("GET", "/api/instances")).body.instances.find((instance: any) => instance.instanceId === "verification").models.options[0].id;
}, 120_000);
afterAll(async () => { await fixture?.close(); });

type FixtureBot = { id: string; threadId: string };
const press = (bot: FixtureBot, text: string, sendId: string) => api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text, sendId });
/** The bot asks (again): the n-th question card of the conversation is on screen. */
async function ask(bot: FixtureBot, n: number) {
  await expect.poll(async () => (await api("GET", `/api/bots/${bot.id}`)).body.bot?.busy, { timeout: 15_000 }).toBe(false);
  expect((await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "__fixture_ask_user_question__" })).status).toBe(202);
  await expect.poll(async () => (await questionCards(bot.threadId)).length, { timeout: 15_000 }).toBe(n);
}
/** Each question record of the conversation, oldest first: its state and the parts answered so far (a settled one: its answer). */
const questionRows = (threadId: string) => {
  const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true });
  try {
    return (db.prepare("SELECT state, answer FROM approval_records WHERE thread_id=? AND why='question' ORDER BY created_at, rowid").all(threadId) as { state: string; answer: string | null }[])
      .map(row => `${row.state}:${row.answer ? (JSON.parse(row.answer).answers ?? []).length : 0}`);
  } finally { db.close(); }
};

it.each([["the press that settled it", "settled"], ["the press that answered its first part", "part-one"]] as const)(
  "WITNESS: %s, sent again once the next question is open, answers nothing new; the owner's next presses answer the next question", async (_name, which) => {
  const created = await api("POST", "/api/bots", { name: `Question settled ${which}`, modelSelection: { instanceId: "verification", model } });
  expect(created.status).toBe(201);
  const bot = created.body.bot as FixtureBot;
  expect((await raiseLevel((method, path, body) => api(method, path, body), bot.id, { fullAccess: true, acknowledgeFullAccess: true, noLimits: true, acknowledgeNoLimits: true })).status).toBe(200);
  await ask(bot, 1);
  const one = await press(bot, "1", `settled-${which}-one-fixture`);
  const two = await press(bot, "2", `settled-${which}-two-fixture`);
  await expect.poll(() => questionRows(bot.threadId), { timeout: 15_000 }).toEqual(["answered:2"]);
  await ask(bot, 2);
  // the connection was lost before the acknowledgement: back again, the app sends the same press once more
  const replay = which === "settled" ? await press(bot, "2", `settled-${which}-two-fixture`) : await press(bot, "1", `settled-${which}-one-fixture`);
  const afterReplay = questionRows(bot.threadId);
  const next = await press(bot, "1", `settled-${which}-three-fixture`);
  const observed = { one: one.status, two: two.status, replay: [replay.status, replay.body.questionAnswered ?? null], afterReplay,
    next: [next.status, next.body.questionAnswered ?? null], afterNext: questionRows(bot.threadId) };
  console.info("QUESTION-PRESS-SETTLED", which, JSON.stringify(observed));
  expect(observed.afterReplay).toEqual(["answered:2", "open:0"]);
  expect(observed).toEqual({ one: 202, two: 202, replay: [202, true], afterReplay: ["answered:2", "open:0"], next: [202, true], afterNext: ["answered:2", "open:1"] });
}, 90_000);
