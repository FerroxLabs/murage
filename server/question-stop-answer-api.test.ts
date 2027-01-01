// SPDX-License-Identifier: AGPL-3.0-or-later
// MC63 pressonce GAP: a two-part question whose answer goes to the bot as the owner's message (answer-as-send: the agents server's
// ask_user, asked from a live turn of a No limits bot). The owner types the word stop as the answer to part one: it is that part's
// answer, part two is asked, the turn keeps running and nothing is stopped. The other way round, as in 1.0.25: a typed stop that
// answers no open question, and the Stop button, stop the bot at once, also while a two-part question is open.
// Real server; the fakeAsk engine (server/testing/fake-ask-driver.ts) holds the turn live and its agents env carries the comms token
// the real ask_user tool posts with.
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { raiseLevel } from "./testing/raise-level.ts";

const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
const posixOnly = describe.skipIf(process.platform === "win32");
let fixture: VerificationServer;
let headers: Record<string, string> = {};
const phone = { "x-test-bare-loopback": "1", "x-murage-companion": "1", "x-murage-companion-token": "c".repeat(64),
  "x-murage-door-token": process.env.MURAGE_TEST_DOOR_TOKEN!, "x-murage-paired-profile": process.env.MURAGE_TEST_DOOR_TOKEN! };

// part one takes the owner's own words (the sign may say anything); part two only its options
const SIGN = (otherWords: boolean) => ({ questions: [
  { question: "Which word should the shop sign show?", options: [{ label: "Open" }, { label: "Closed" }], ...(otherWords ? {} : { allowOther: false }) },
  { question: "Which colour should the sign be?", options: [{ label: "Red" }, { label: "Blue" }], allowOther: false },
] });

const askDir = () => join(fixture.info.dataDir, "ask");
const api = async (method: string, path: string, body?: unknown, extra?: Record<string, string>) => {
  const response = await fetch(`${fixture.info.url}${path}`, { method, headers: { "content-type": "application/json", ...(extra ?? headers) }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await response.text();
  return { status: response.status, body: (text ? JSON.parse(text) : {}) as any };
};
const messages = async (threadId: string) => (await api("GET", `/api/threads/${threadId}/messages?limit=200`)).body.messages as any[];
const busy = async (id: string) => (await api("GET", "/api/bots?messages=0")).body.bots.find((bot: any) => bot.id === id)?.busy;
type DumpRow = { turnId: string; threadId: string; text: string; steer?: true };
const steersOn = (threadId: string): DumpRow[] => {
  const path = join(askDir(), "dump.jsonl");
  return existsSync(path) ? readFileSync(path, "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line) as DumpRow).filter(row => row.steer && row.threadId === threadId) : [];
};
const db = <R>(read: (db: DatabaseSync) => R) => {
  const handle = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true });
  try { return read(handle); } finally { handle.close(); }
};
// the answers the question record keeps, part by part (the owner's words for a part, else the option picked)
const recordedAnswers = (threadId: string) => db(h => (h.prepare("SELECT answer FROM approval_records WHERE thread_id=? AND why='question' ORDER BY created_at, rowid").all(threadId) as { answer: string | null }[])
  .map(row => ((row.answer ? JSON.parse(row.answer).answers : null) ?? []).map((part: { other?: string; selected: string[] }) => part.other ?? part.selected.join(","))));
const questionRows = (threadId: string) => db(h => (h.prepare("SELECT state FROM approval_records WHERE thread_id=? AND why='question' ORDER BY created_at, rowid").all(threadId) as { state: string }[]).map(row => row.state));
const stoppedSends = (threadId: string) => db(h => (h.prepare("SELECT count(*) AS n FROM owner_sends WHERE thread_id=? AND (stopped=1 OR status='cancelled')").get(threadId) as { n: number }).n);
const liveTurnId = () => existsSync(join(askDir(), "live")) ? readFileSync(join(askDir(), "live"), "utf8") : null;

beforeAll(async () => {
  fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: `
    const fs=await import('node:fs');const path=await import('node:path');
    const dataDir=process.env.MURAGE_DATA_DIR;const askDir=path.join(dataDir,'ask');fs.mkdirSync(askDir,{recursive:true});
    const { BUILT_IN_DRIVERS } = await import(${JSON.stringify(pathToFileURL(join(SERVER_DIR, "drivers", "builtIn.ts")).href)});
    const { makeAskDriver } = await import(${JSON.stringify(pathToFileURL(join(SERVER_DIR, "testing", "fake-ask-driver.ts")).href)});
    BUILT_IN_DRIVERS.push(makeAskDriver());
    const file=path.join(dataDir,'config.json');const cfg=JSON.parse(fs.readFileSync(file,'utf8'));
    cfg.instances.steers={driver:'fakeAsk',displayName:'Steers',environment:{FAKE_ASK_DIR:askDir,FAKE_ASK_TOOLS:'1',FAKE_ASK_STEER:'1',FAKE_ASK_CLOSE:'1'}};
    fs.writeFileSync(file,JSON.stringify(cfg));
  ` });
  mkdirSync(join(fixture.info.dataDir, "ask"), { recursive: true });
  const proof = await api("GET", "/api/desktop-secret");
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.body.secret };
}, 120_000);
afterAll(async () => { await fixture?.close(); });

/** A No limits bot on a live (held) turn; with `ask`, that turn asks the two-part sign question through ask_user. */
async function working(name: string, ask?: { otherWords: boolean }) {
  const created = await api("POST", "/api/bots", { name, modelSelection: { instanceId: "steers", model: "ask-1" } });
  expect(created.status).toBe(201);
  const bot = created.body.bot as { id: string; threadId: string };
  expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false })).status).toBe(200);
  expect((await raiseLevel((method, path, body) => api(method, path, body), bot.id, { fullAccess: true, acknowledgeFullAccess: true, noLimits: true, acknowledgeNoLimits: true })).status).toBe(200);
  for (const file of ["hold", "live", "release", "agents-env.json"]) rmSync(join(askDir(), file), { force: true });
  writeFileSync(join(askDir(), "hold"), "");
  expect((await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: `Make the shop sign (${name})` })).status).toBe(202);
  await expect.poll(liveTurnId, { timeout: 15_000 }).not.toBeNull();
  await expect.poll(() => existsSync(join(askDir(), "agents-env.json")), { timeout: 15_000 }).toBe(true);
  const turnId = liveTurnId()!;
  if (ask) {
    const env = JSON.parse(readFileSync(join(askDir(), "agents-env.json"), "utf8")) as Record<string, string>;
    expect(env.MURAGE_THREAD_ID).toBe(bot.threadId);
    const asked = await fetch(`${fixture.info.url}/api/internal/ask-user`, { method: "POST", headers: { authorization: `Bearer ${env.MURAGE_COMMS_TOKEN}`, "content-type": "application/json" }, body: JSON.stringify(SIGN(ask.otherWords)) });
    expect(asked.status).toBe(201);
    const card = (await messages(bot.threadId)).find(message => message.card?.answerAsSend && message.card?.questions?.length === 2);
    expect(card?.card).toMatchObject({ answerAsSend: true, turnId });
  }
  return { ...bot, turnId };
}
/** The held turn ends (when it is still live) and the bot goes idle, so the next row starts from a quiet fixture. */
async function settle(bot: { id: string; turnId: string }) {
  if (liveTurnId() === bot.turnId) writeFileSync(join(askDir(), "release"), bot.turnId);
  await expect.poll(() => busy(bot.id), { timeout: 20_000 }).toBe(false);
}

posixOnly("the word stop in a two-part answer-as-send question (No limits)", () => {
  it.each([["desktop", undefined], ["phone", phone]] as const)("typed on %s as the answer to part one, stop is that answer: part two is asked, the turn keeps running, nothing is stopped", async (surface, extra) => {
    const bot = await working(`Sign stop answer ${surface}`, { otherWords: true });
    const answered = await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "stop", sendId: `sign-stop-${surface}-fixture` }, extra);
    // part two asked, the turn still live and the bot still busy a moment later (a stop would have ended it at once)
    await expect.poll(async () => (await messages(bot.threadId)).some(m => m.role === "bot" && m.kind === "text" && m.text?.startsWith("Question 2 of 2")), { timeout: 15_000 }).toBe(true);
    await new Promise(resolve => setTimeout(resolve, 500));
    const during = { status: answered.status, questionAnswered: answered.body.questionAnswered ?? null, stopped: answered.body.stopped ?? null,
      live: liveTurnId() === bot.turnId, busy: await busy(bot.id), rows: questionRows(bot.threadId), stoppedSends: stoppedSends(bot.threadId) };
    const recordedDuring = recordedAnswers(bot.threadId);
    console.info("QUESTION-STOP-ANSWER-PART-ONE", surface, JSON.stringify({ ...during, recordedDuring }));
    // part two answered: the answer goes to the asking turn as the owner's message (steered into it); the record keeps both parts
    const second = await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "2", sendId: `sign-colour-${surface}-fixture` }, extra);
    await expect.poll(() => steersOn(bot.threadId).length, { timeout: 15_000 }).toBe(1);
    const steer = steersOn(bot.threadId)[0]!;
    const observed = { during, second: second.status, recordedDuring, steerTurn: steer.turnId === bot.turnId, recorded: recordedAnswers(bot.threadId),
      after: { live: liveTurnId() === bot.turnId, rows: questionRows(bot.threadId), stoppedSends: stoppedSends(bot.threadId) } };
    console.info("QUESTION-STOP-ANSWER", surface, JSON.stringify(observed));
    await settle(bot);
    expect(observed).toEqual({ during: { status: 202, questionAnswered: true, stopped: null, live: true, busy: true, rows: ["open"], stoppedSends: 0 },
      recordedDuring: [["stop"]], second: 202, steerTurn: true, recorded: [["stop", "Blue"]], after: { live: true, rows: ["answered"], stoppedSends: 0 } });
  }, 90_000);

  // part one takes only its options: the typed stop answers nothing, so it is the owner's Stop (1.0.25 behaviour)
  it("a typed stop that answers no open question stops the bot at once while the two-part question is open", async () => {
    const bot = await working("Sign typed stop", { otherWords: false });
    const stopped = await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "stop", sendId: "sign-typed-stop-fixture" });
    await expect.poll(() => busy(bot.id), { timeout: 15_000 }).toBe(false);
    const observed = { status: stopped.status, stopped: stopped.body.stopped ?? null, questionAnswered: stopped.body.questionAnswered ?? null,
      live: liveTurnId() === bot.turnId, rows: questionRows(bot.threadId), steers: steersOn(bot.threadId).length };
    console.info("QUESTION-STOP-TYPED", JSON.stringify(observed));
    await settle(bot);
    expect(observed).toEqual({ status: observed.status, stopped: true, questionAnswered: null, live: false, rows: [expect.not.stringMatching(/^(open|answered)$/)], steers: 0 });
    expect([200, 202]).toContain(observed.status);
  }, 90_000);

  it("the Stop button stops the bot at once while the two-part question is open", async () => {
    const bot = await working("Sign Stop button", { otherWords: true });
    const stopped = await api("POST", `/api/bots/${bot.id}/interrupt`, { threadId: bot.threadId });
    await expect.poll(() => busy(bot.id), { timeout: 15_000 }).toBe(false);
    const observed = { status: stopped.status, live: liveTurnId() === bot.turnId, rows: questionRows(bot.threadId), steers: steersOn(bot.threadId).length };
    console.info("QUESTION-STOP-BUTTON", JSON.stringify(observed));
    await settle(bot);
    expect(observed).toEqual({ status: 200, live: false, rows: [expect.not.stringMatching(/^(open|answered)$/)], steers: 0 });
  }, 90_000);

  it("a typed stop with no question open stops the bot at once", async () => {
    const bot = await working("Sign no question");
    const stopped = await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "stop", sendId: "sign-plain-stop-fixture" });
    await expect.poll(() => busy(bot.id), { timeout: 15_000 }).toBe(false);
    const observed = { stopped: stopped.body.stopped ?? null, live: liveTurnId() === bot.turnId, rows: questionRows(bot.threadId) };
    console.info("QUESTION-STOP-PLAIN", JSON.stringify(observed));
    await settle(bot);
    expect(observed).toEqual({ stopped: true, live: false, rows: [] });
  }, 90_000);
});
