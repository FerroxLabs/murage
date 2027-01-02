// SPDX-License-Identifier: AGPL-3.0-or-later
// MC63 ownerwords2 item 2: one owner press answers one question once. A typed "1" with its send id answers the open question; when its
// acknowledgement is lost the app sends the same press again, and by then the next question is open. The replay answers nothing new.
// The owner's own next press, on desktop or on the paired phone, still answers. Real server, fake engine (AskUserQuestion, two parts).
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { once } from "node:events";
import { afterAll, beforeAll, expect, it } from "vitest";
import { fixtureDisplayApi } from "./testing/display-fixture.ts";
import { fixtureFileReceipt } from "./testing/fixture-file-receipt.ts";
import { noteForgottenPhrases } from "./memory/forgotten-phrases.ts";
import { raiseLevel } from "./testing/raise-level.ts";
import { openSse } from "./testing/sse.ts";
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
  fixture = await launchVerificationServer(process.env, undefined, { turnLog: { replies: [] }, instrumentationSource: `
    import { appendFileSync, existsSync, unlinkSync, writeFileSync } from 'node:fs';
    import { registerHooks } from 'node:module';
    import { join } from 'node:path';
    import { setTimeout as delay } from 'node:timers/promises';
    // The native question needs the actual approval connection before the prompt.
    process.env.FAKE_CLAUDE_MCP_CATALOG_ONLY = 'except-permission';
    const flag = name => join(process.env.MURAGE_DATA_DIR, name);
    const hold = flag('hold-question-answer');
    const attempts = flag('question-answer-attempts');
    globalThis.fixtureHoldQuestionAnswer = async behavior => {
      if (!existsSync(hold) || behavior !== (existsSync(flag('hold-question-skip')) ? 'deny' : 'answer')) return;
      appendFileSync(attempts, '.');
      while (existsSync(hold) && !existsSync(flag('release-question-answer'))) await delay(10);
    };
    globalThis.fixtureSawQuestionRetry = () => {
      if (existsSync(hold) && existsSync(attempts)) writeFileSync(flag('question-retry-seen'), '');
    };
    registerHooks({ load(url, context, next) {
      const loaded = next(url, context);
      let anchor, probe;
      if (url.endsWith('/server/drivers/claude.ts')) {
        anchor = 'if (!broker.answer(requestId, behavior, decision.message, decision.answers, updated))';
        probe = 'await globalThis.fixtureHoldQuestionAnswer(behavior); ';
      } else if (url.endsWith('/server/decision/records.ts')) {
        anchor = 'press:string):RecordRow|undefined{return db.prepare("SELECT * FROM approval_records';
        probe = 'globalThis.fixtureSawQuestionRetry();';
      } else return loaded;
      const source = String(loaded.source);
      if (!source.includes(anchor)) throw new Error('Question retry fixture anchor missing: ' + url);
      const replacement = url.endsWith('/records.ts') ? anchor.replace('{return', '{' + probe + 'return') : probe + anchor;
      return { ...loaded, source: source.replace(anchor, replacement) };
    } });
    globalThis[Symbol.for('murage.approvalAttention.testProbe')] = () => ({ deliveryRefused: () => {
      const crash = flag('crash-on-answer');
      if (existsSync(crash)) {
        unlinkSync(crash);
        writeFileSync(flag('answer-delivery-pending'), '');
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20_000);
      }
      return existsSync(flag('refuse-answer'));
    }});
  ` });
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
  const live = await openSse(fixture.info.url + "/api/events", headers);
  try {
    await live.until(frame => frame.kind === "caught-up");
    expect((await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "__fixture_ask_user_question__" })).status).toBe(202);
    const frame = await live.until(frame => {
      if (frame.kind === "runtime" && frame.event?.threadId === bot.threadId && frame.event.type === "turn.completed") return true;
      if (frame.threadId !== bot.threadId || !(frame.message?.card?.questions?.length > 0)) return false;
      return frame.kind === "message" || (frame.kind === "message.patch" && live.frames.slice(0, live.frames.indexOf(frame))
        .some(original => original.kind === "message" && original.threadId === bot.threadId && original.message?.id === frame.message.id));
    }, 15_000);
    expect(frame.message?.card?.questions?.length, "the question opens before the turn completes").toBeGreaterThan(0);
    expect((await questionCard(bot.threadId))?.id).toBe(frame.message.id);
  } finally { live.close(); }
  return bot;
}
const questionRows = (threadId: string) => {
  const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true });
  try { return (db.prepare("SELECT why, state FROM approval_records WHERE thread_id=? ORDER BY created_at, rowid").all(threadId) as { why: string; state: string }[]).map(row => `${row.why}:${row.state}`); }
  finally { db.close(); }
};
const press = (bot: { id: string; threadId: string }, text: string, sendId: string, extra?: Record<string, string>) =>
  api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text, sendId }, extra);

async function heldQuestionReceipt(path: string, pending: ReturnType<typeof press>, signal: AbortSignal) {
  signal.throwIfAborted();
  const listener = new AbortController();
  try {
    const observed = await Promise.race([
      fixtureFileReceipt(path).then(() => ({ reached: true })),
      pending.then(result => ({ reached: false, status: result.status, noticeCode: result.body.noticeCode })),
      once(signal, "abort", { signal: listener.signal }).then(() => { throw signal.reason; }),
    ]);
    expect(observed).toMatchObject({ reached: true });
  } finally { listener.abort(); }
}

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
  const exited = once(fixture.child, "exit");
  expect(fixture.child.kill("SIGKILL")).toBe(true);
  await exited;
  await fixture.restart();
  const proof = await api("GET", "/api/desktop-secret");
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.body.secret };
  const replay = await press(bot, "1", "press-restart-one-fixture");
  const observed = { first: [first.status, first.body.questionAnswered ?? null], replay: [replay.status, replay.body.questionAnswered ?? null],
    rows: questionRows(bot.threadId), chat: (await messages(bot.threadId)).filter(m => m.role === "user").map(m => m.text), downgrade: downgradeCheck(before) };
  console.info("QUESTION-PRESS-RESTART", JSON.stringify(observed));
  expect(observed).toEqual({ first: [202, true], replay: [409, null], rows: ["question:expired"], chat: ["__fixture_ask_user_question__"], downgrade: "ok" });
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
const questionReceipt = (threadId: string) => {
  const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true });
  try { return db.prepare("SELECT state, delivery FROM approval_records WHERE thread_id=? AND why='question'").get(threadId); }
  finally { db.close(); }
};

it.for(["during delivery", "after delivery"] as const)("N1B: native skip %s refuses the retry of part one", { timeout: 60_000 }, async (when, { signal }) => {
  const bot = await asked(`Native skip ${when}`);
  const firstPress = "native-skip-first-part-fixture";
  expect(reply(await press(bot, "1", firstPress))).toEqual([202, true]);
  const card = (await questionCard(bot.threadId))!.card;
  const flag = (name: string) => join(fixture.info.dataDir, name);
  const held = ["hold-question-answer", "hold-question-skip", "question-answer-attempts", "question-retry-seen"].map(flag);
  const [hold, skipMode, attempts, seen] = held;
  if (when === "during delivery") {
    writeFileSync(skipMode, "");
    writeFileSync(hold, "");
  }
  const skip = api("POST", `/api/bots/${bot.id}/respond`, { requestHandle: card.requestHandle, action: "skip" });
  let retry: typeof skip | undefined;
  try {
    if (when === "during delivery") {
      await heldQuestionReceipt(attempts, skip, signal);
      expect(questionReceipt(bot.threadId)).toEqual({ state: "answered", delivery: "pending" });
      retry = press(bot, "1", firstPress);
      await heldQuestionReceipt(seen, retry, signal);
      rmSync(hold);
    }
    expect(await skip).toMatchObject({ status: 200, body: { outcome: "rejected" } });
    expect(questionReceipt(bot.threadId)).toEqual({ state: "answered", delivery: "accepted" });
    const result = await (retry ?? press(bot, "1", firstPress));
    expect([result.status, result.body.noticeCode, result.body.questionAnswered]).toEqual([409, "notRecorded", undefined]);
  } finally {
    for (const file of held) rmSync(file, { force: true });
    await Promise.allSettled([skip, retry]);
  }
});

it.each(["answered", "superseded"] as const)("N1B: native retry of part one on an %s record", async state => {
  const bot = await asked(`Native retry ${state}`);
  const firstPress = "native-retry-first-part-fixture";
  expect(reply(await press(bot, "1", firstPress))).toEqual([202, true]);
  expect(reply(await press(bot, "2", "native-retry-final-part-fixture"))).toEqual([202, true]);
  if (state === "superseded") {
    const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { timeout: 5000 });
    try { db.prepare("UPDATE approval_records SET state='superseded' WHERE thread_id=? AND why='question'").run(bot.threadId); }
    finally { db.close(); }
  }
  expect(questionReceipt(bot.threadId)).toEqual({ state, delivery: "accepted" });
  const result = await press(bot, "1", firstPress);
  expect([result.status, result.body.noticeCode, result.body.questionAnswered]).toEqual(state === "answered"
    ? [202, undefined, true] : [409, "notRecorded", undefined]);
}, 60_000);

it("N1B: native retry rechecks its press after waiting for delivery", async ({ signal }) => {
  const bot = await asked("Native retry re-read");
  const firstPress = "native-reread-first-part-fixture";
  expect(reply(await press(bot, "1", firstPress))).toEqual([202, true]);
  const flag = (name: string) => join(fixture.info.dataDir, name);
  const [hold, attempts, seen] = ["hold-question-answer", "question-answer-attempts", "question-retry-seen"].map(flag);
  writeFileSync(hold, "");
  const final = press(bot, "2", "native-reread-final-part-fixture");
  let retry: typeof final | undefined;
  try {
    await heldQuestionReceipt(attempts, final, signal);
    retry = press(bot, "1", firstPress);
    await heldQuestionReceipt(seen, retry, signal);
    const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { timeout: 5000 });
    try { db.prepare("UPDATE approval_records SET evidence=json_remove(evidence,'$.presses[0]') WHERE thread_id=? AND why='question'").run(bot.threadId); }
    finally { db.close(); }
    rmSync(hold);
    expect(reply(await final)).toEqual([202, true]);
    const result = await retry;
    expect([result.status, result.body.noticeCode, result.body.questionAnswered]).toEqual([409, "notRecorded", undefined]);
  } finally {
    for (const file of [hold, attempts, seen]) rmSync(file, { force: true });
    await Promise.allSettled([final, retry]);
  }
}, 60_000);

it.for([
  ["joins the final question delivery in flight", false],
  ["times out while final question delivery is still pending", true],
] as const)("H107: a same-ID retry %s", { timeout: 60_000 }, async ([, timesOut], { signal }) => {
  const bot = await asked(timesOut ? "Question delivery past deadline" : "Question delivery in flight");
  expect(reply(await press(bot, "1", "held-first-part-fixture"))).toEqual([202, true]);
  const flag = (name: string) => join(fixture.info.dataDir, name);
  const hold = flag("hold-question-answer");
  const attempts = flag("question-answer-attempts");
  const release = flag("release-question-answer");
  const seen = flag("question-retry-seen");
  const finalPress = "held-final-part-fixture";
  writeFileSync(hold, "");
  const first = press(bot, "2", finalPress);
  let retry: typeof first | undefined;
  try {
    await heldQuestionReceipt(attempts, first, signal);
    const started = performance.now();
    const observed: { reply?: ReturnType<typeof reply>; elapsed?: number } = {};
    retry = press(bot, "2", finalPress).then(result => {
      observed.reply = reply(result);
      observed.elapsed = performance.now() - started;
      return result;
    });
    await heldQuestionReceipt(seen, retry, signal);
    if (timesOut) {
      await expect.poll(() => observed.reply, { timeout: 8_000 }).toEqual([503, null]);
      expect(observed.elapsed).toBeGreaterThanOrEqual(4_900);
      expect(questionReceipt(bot.threadId)).toEqual({ state: "answered", delivery: "pending" });
    }
    writeFileSync(release, "");
    const [original, replay] = await Promise.all([first, retry]);
    expect(await answered(bot)).toEqual({ format: "Summary", sections: "Findings" });
    expect(reply(original)).toEqual([202, true]);
    if (timesOut) expect(reply(await press(bot, "2", finalPress))).toEqual([202, true]);
    expect(readFileSync(attempts, "utf8")).toBe(".");
    expect(reply(replay)).toEqual(timesOut ? [503, null] : [202, true]);
  } finally {
    rmSync(hold, { force: true });
    await Promise.allSettled([first, retry]);
    for (const file of [attempts, release, seen]) rmSync(file, { force: true });
  }
});

it.each(["failed", "unconfirmed"] as const)("H107: Send again after final question delivery is %s", async delivery => {
  const bot = await asked(`Unsent final answer ${delivery}`);
  const finalPress = `final-press-${delivery}-fixture`;
  const receipt = () => questionReceipt(bot.threadId);
  expect(reply(await press(bot, "1", `first-part-${delivery}-fixture`))).toEqual([202, true]);
  if (delivery === "failed") {
    const flag = join(fixture.info.dataDir, "refuse-answer");
    writeFileSync(flag, "");
    try { expect(reply(await press(bot, "2", finalPress))).toEqual([503, null]); }
    finally { rmSync(flag, { force: true }); }
  } else {
    const exited = once(fixture.child, "exit");
    writeFileSync(join(fixture.info.dataDir, "crash-on-answer"), "");
    const lostReply = expect(press(bot, "2", finalPress)).rejects.toThrow();
    await expect.poll(() => existsSync(join(fixture.info.dataDir, "answer-delivery-pending")), { timeout: 15_000 }).toBe(true);
    expect(receipt()).toEqual({ state: "answered", delivery: "pending" });
    expect(fixture.child.kill("SIGKILL")).toBe(true);
    await lostReply;
    expect((await exited)[1]).toBe("SIGKILL");
    expect(receipt()).toEqual({ state: "answered", delivery: "pending" });
    await fixture.restart();
    const proof = await api("GET", "/api/desktop-secret");
    headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.body.secret };
  }
  expect(receipt()).toEqual({ state: "answered", delivery });
  const again = await sendAgain(bot, "2", finalPress, `retry-final-${delivery}-fixture`);
  expect(reply(again)).toEqual([503, null]);
  expect(receipt()).toEqual({ state: "answered", delivery });
  expect(await transcript(bot.threadId)).not.toContain("Your questions have been answered");
}, 120_000);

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
  const observed = { first: reply(first), again: reply(again), notice: again.body.noticeCode, chat: (await messages(bot.threadId)).filter(m => m.role === "user").map(m => m.text) };
  console.info("QUESTION-SEND-AGAIN-RESTART", JSON.stringify(observed));
  expect(observed).toEqual({ first: [202, true], again: [409, null], notice: "notRecorded", chat: ["__fixture_ask_user_question__"] });
}, 120_000);


it("a cancelled press says it was not sent, and a reused id with different words cannot answer", async () => {
  const bot = await asked("Cancelled question retry");
  const id = "press-stop-one-fixture";
  expect(reply(await press(bot, "1", id))).toEqual([202, true]);
  expect((await press(bot, "2", id)).status).toBe(409);
  expect((await api("POST", `/api/bots/${bot.id}/interrupt`, {})).status).toBe(200);
  await expect.poll(() => questionRows(bot.threadId)).toEqual(["question:cancelled"]);
  const again = await sendAgain(bot, "1", id, "press-stop-retry-fixture");
  expect(again).toMatchObject({ status: 409, body: { noticeCode: "notRecorded" } });
  expect(again.body.questionAnswered).toBeUndefined();
  expect((await messages(bot.threadId)).filter(message => message.role === "user").map(message => message.text)).toEqual(["__fixture_ask_user_question__"]);
  await expect.poll(async () => (await api("GET", `/api/bots/${bot.id}`)).body.bot.busy).toBe(false);
  expect((await api("DELETE", `/api/bots/${bot.id}`)).status).toBeLessThan(300);
  const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true });
  try {
    expect(db.prepare("SELECT 1 FROM approval_records WHERE thread_id=? AND json_type(answer,'$.nextPrompt') IS NOT NULL").get(bot.threadId)).toBeUndefined();
  } finally { db.close(); }
}, 60_000);


it.each(["H208: durable delivery", "H125: native late masking"])("%s on an expired native question", async scenario => {
  const masking = scenario.startsWith("H125");
  const bot = await asked(masking ? "Private native late answer" : "Queued native late answer");
  const current = async () => (await messages(bot.threadId)).find(message => message.card?.questions?.length);
  expect((await api("POST", `/api/bots/${bot.id}/interrupt`, {})).status).toBe(200);
  await expect.poll(async () => (await current())?.card?.expired, { timeout: 15_000 }).toBe(true);
  await expect.poll(async () => (await api("GET", `/api/bots/${bot.id}`)).body.bot.busy, { timeout: 15_000 }).toBe(false);
  const row = await current();
  const path = join(fixture.info.dataDir, "messages.db");
  const db = new DatabaseSync(path, { timeout: 5000 });
  try {
    const stored = db.prepare("SELECT json FROM messages WHERE thread_id=? AND id=?").get(bot.threadId, row.id);
    const card = JSON.parse(String(stored?.json)).card;
    expect(card).toMatchObject({ approvalId: expect.any(String) });
    expect(card.answerAsSend).toBeFalsy();
    const phrase = masking ? "Juniperfield" : card.questions[0].options[0].label as string;
    const post = () => api("POST", `/api/threads/${bot.threadId}/respond`, { requestHandle: row.card.requestHandle, action: "answer", sentAsMessage: true,
      answers: (card.questions as unknown[]).map((_, n) => ({ questionHandle: `q.${n}`,
        ...(masking && n === 0 ? { optionHandles: [], other: `First line\n${phrase}` } : { optionHandles: [`o.${n}.0`] }) })) });
    if (masking) noteForgottenPhrases(db, bot.id, [phrase]);
    const sendId = `ask-${row.id}`;
    if (!masking) {
      db.exec("CREATE TRIGGER reject_late_fixture BEFORE INSERT ON owner_sends WHEN NEW.send_id LIKE 'ask-%' BEGIN SELECT RAISE(ABORT, 'fixture send refused'); END");
      try {
        expect(await post()).toMatchObject({ status: 503, body: { noticeCode: "notRecorded" } });
        expect((await current())?.card?.sentAsMessage).toBeFalsy();
        expect(db.prepare("SELECT 1 FROM owner_sends WHERE send_id=?").get(sendId)).toBeUndefined();
      } finally { db.exec("DROP TRIGGER reject_late_fixture"); }
    }
    if (!masking) db.exec("CREATE TRIGGER reject_unqueued_late_fixture BEFORE INSERT ON owner_sends WHEN NEW.send_id LIKE 'ask-%' AND NEW.status<>'queued' BEGIN SELECT RAISE(ABORT, 'fixture send could not drain'); END");
    try {
      const turns = () => readFileSync(fixture.fixtureTurnLogPath, "utf8").trimEnd().split("\n");
      const before = turns().length;
      const late = await post();
      expect(late).toMatchObject({ status: 200, body: { outcome: "sent-as-message", text: expect.any(String) } });
      if (masking) {
        const saved = db.prepare("SELECT json_extract(json,'$.card.answers') AS answers FROM messages WHERE thread_id=? AND id=?").get(bot.threadId, row.id);
        expect(saved?.answers).toContain("[forgotten]");
        expect(saved?.answers).not.toContain(phrase);
      }
      const shown = masking ? "[forgotten]" : phrase;
      const delivery = () => {
        const prompts = turns().slice(before).map(entry => (JSON.parse(entry) as { prompt: string }).prompt);
        const stored = db.prepare("SELECT status FROM owner_sends WHERE send_id=?").get(sendId);
        return { status: stored?.status ?? null, turns: prompts.length, received: prompts.some(prompt => prompt.includes(late.body.text)) };
      };
      await expect.poll(() => delivery().received, { timeout: 15_000 }).toBe(true).catch(error => {
        throw new Error(`The fake engine did not get the late answer: ${JSON.stringify(delivery())}`, { cause: error });
      });
      const lines = (await messages(bot.threadId)).filter(item => item.role === "user" && item.text !== "__fixture_ask_user_question__");
      expect(lines).toHaveLength(1);
      expect(lines[0].text).toContain(shown);
      if (masking) expect(lines[0].text).not.toContain(phrase);
      expect((await post()).status).toBe(409);
    } finally { db.exec("DROP TRIGGER IF EXISTS reject_unqueued_late_fixture"); }
  } finally { db.close(); }
}, 90_000);
