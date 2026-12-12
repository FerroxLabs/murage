// SPDX-License-Identifier: AGPL-3.0-or-later
// MC63 pressonce4 GAP, three parts: a question whose answer goes to the bot as the owner's message (answer-as-send: the agents server's
// ask_user, asked from a live turn of a No limits bot). Each part's answer is stored, its answer to the app is lost and the owner presses
// the real Send again (resend with its own action id): it answers nothing new; the owner's next message answers the next part.
// Real server; the fakeAsk engine (server/testing/fake-ask-driver.ts) holds the turn live, as server/question-stop-answer-api.test.ts does.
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
const phone = { "x-test-bare-loopback": "1", "x-murage-companion": "1", "x-murage-companion-token": "c".repeat(64) };

const SIGN = { questions: [
  { question: "Which word should the shop sign show?", options: [{ label: "Open" }, { label: "Closed" }], allowOther: false },
  { question: "Which colour should the sign be?", options: [{ label: "Red" }, { label: "Blue" }], allowOther: false },
  { question: "Which size should the sign be?", options: [{ label: "Small" }, { label: "Large" }], allowOther: false },
] };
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
const liveTurnId = () => existsSync(join(askDir(), "live")) ? readFileSync(join(askDir(), "live"), "utf8") : null;

beforeAll(async () => {
  fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: `
    const fs=await import('node:fs');const path=await import('node:path');
    const dataDir=process.env.MURAGE_DATA_DIR;const askDir=path.join(dataDir,'ask');fs.mkdirSync(askDir,{recursive:true});
    const { BUILT_IN_DRIVERS } = await import(${JSON.stringify(pathToFileURL(join(SERVER_DIR, "drivers", "builtIn.ts")).href)});
    const { makeAskDriver } = await import(${JSON.stringify(pathToFileURL(join(SERVER_DIR, "testing", "fake-ask-driver.ts")).href)});
    BUILT_IN_DRIVERS.push(makeAskDriver());
    const file=path.join(dataDir,'config.json');const cfg=JSON.parse(fs.readFileSync(file,'utf8'));
    cfg.instances.steers={driver:'fakeAsk',displayName:'Steers',environment:{FAKE_ASK_DIR:askDir,FAKE_ASK_TOOLS:'1',FAKE_ASK_STEER:'1'}};
    fs.writeFileSync(file,JSON.stringify(cfg));
  ` });
  mkdirSync(join(fixture.info.dataDir, "ask"), { recursive: true });
  const proof = await api("GET", "/api/desktop-secret");
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.body.secret };
}, 120_000);
afterAll(async () => { await fixture?.close(); });

/** A No limits bot on a live (held) turn that asks the three-part sign question through ask_user. */
async function working(name: string) {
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
  {
    const env = JSON.parse(readFileSync(join(askDir(), "agents-env.json"), "utf8")) as Record<string, string>;
    expect(env.MURAGE_THREAD_ID).toBe(bot.threadId);
    const asked = await fetch(`${fixture.info.url}/api/internal/ask-user`, { method: "POST", headers: { authorization: `Bearer ${env.MURAGE_COMMS_TOKEN}`, "content-type": "application/json" }, body: JSON.stringify(SIGN) });
    expect(asked.status).toBe(201);
    const card = (await messages(bot.threadId)).find(message => message.card?.answerAsSend && message.card?.questions?.length === 3);
    expect(card?.card).toMatchObject({ answerAsSend: true, turnId });
  }
  return { ...bot, turnId };
}
/** The held turn ends (when it is still live) and the bot goes idle, so the next row starts from a quiet fixture. */
async function settle(bot: { id: string; turnId: string }) {
  if (liveTurnId() === bot.turnId) writeFileSync(join(askDir(), "release"), bot.turnId);
  await expect.poll(() => busy(bot.id), { timeout: 20_000 }).toBe(false);
}

const say = (bot: { id: string; threadId: string }, text: string, sendId: string, extra?: Record<string, string>, actionId?: string) =>
  api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text, sendId, ...(actionId ? { resend: true, actionId } : {}) }, extra);
const reply = (r: { status: number; body: any }) => [r.status, r.body.questionAnswered ?? null];

posixOnly("Send again on a three-part answer-as-send question (No limits)", () => {
  it.each([["desktop", undefined], ["phone", phone]] as const)("on %s, each part's Send again answers nothing new; the owner's next message answers the next part", async (surface, extra) => {
    const bot = await working(`Sign send again ${surface}`);
    const steps: Record<string, unknown> = {};
    steps.one = reply(await say(bot, "1", `sign-one-${surface}-fixture`, extra));
    steps.oneAgain = reply(await say(bot, "1", `sign-one-${surface}-fixture`, extra, `sign-one-${surface}-action-fixture`));
    steps.afterOne = recordedAnswers(bot.threadId);
    steps.two = reply(await say(bot, "2", `sign-two-${surface}-fixture`, extra));
    steps.twoAgain = reply(await say(bot, "2", `sign-two-${surface}-fixture`, extra, `sign-two-${surface}-action-fixture`));
    steps.afterTwo = recordedAnswers(bot.threadId);
    steps.open = questionRows(bot.threadId);
    steps.three = (await say(bot, "1", `sign-three-${surface}-fixture`, extra)).status;
    await expect.poll(() => questionRows(bot.threadId), { timeout: 15_000 }).toEqual(["answered"]);
    // MAIN's question, recorded and not changed here: what the bot itself receives of the answers (its steered words)
    await expect.poll(() => steersOn(bot.threadId).length, { timeout: 15_000 }).toBeGreaterThan(0);
    steps.recorded = recordedAnswers(bot.threadId);
    console.info("QUESTION-SEND-AGAIN-THREE", surface, JSON.stringify({ ...steps, botReceived: steersOn(bot.threadId).map(row => row.text) }));
    expect(steps).toEqual({ one: [202, true], oneAgain: [202, true], afterOne: [["Open"]], two: [202, true], twoAgain: [202, true], afterTwo: [["Open", "Blue"]],
      open: ["open"], three: 202, recorded: [["Open", "Blue", "Small"]] });
    await settle(bot);
  }, 90_000);
});
