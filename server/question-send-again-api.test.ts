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
const phone = { "x-test-bare-loopback": "1", "x-murage-companion": "1", "x-murage-companion-token": "c".repeat(64),
  "x-murage-door-token": process.env.MURAGE_TEST_DOOR_TOKEN!, "x-murage-paired-profile": process.env.MURAGE_TEST_DOOR_TOKEN! };

const SIGN = { questions: [
  { question: "Which word should the shop sign show?", options: [{ label: "Open" }, { label: "Closed" }], allowOther: false },
  { question: "Which colour should the sign be?", options: [{ label: "Red" }, { label: "Blue" }], allowOther: false },
  { question: "Which size should the sign be?", options: [{ label: "Small" }, { label: "Large" }], allowOther: false },
] };
const SIGN_ANSWER = '"Which word should the shop sign show?": Open\n"Which colour should the sign be?": Blue\n"Which size should the sign be?": Small';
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
    const dataDir=process.env.MURAGE_DATA_DIR;const askDir=path.join(dataDir,'ask');fs.mkdirSync(askDir,{recursive:true}); ${legacyQuestionWriterSource()}
    const {registerHooks}=await import('node:module');
    const {setTimeout:delay}=await import('node:timers/promises');
    const holdSkip=path.join(askDir,'hold-question-skip');
    globalThis.fixtureHoldQuestionSkip=async()=>{
      fs.writeFileSync(path.join(askDir,'question-skip-pending'),'');
      while(fs.existsSync(holdSkip))await delay(10);
    };
    registerHooks({load(url,context,next){
      const loaded=next(url,context);
      if(!url.endsWith('/server/decision/implementation.ts'))return loaded;
      const anchor='let accepted=false,deliveryFailed=false';
      const source=String(loaded.source);
      if(!source.includes(anchor))throw new Error('Question skip fixture anchor missing');
      return {...loaded,source:source.replace(anchor,"if(row?.why==='question'&&row.queue_kind==='peer'&&prior.behavior==='deny')await globalThis.fixtureHoldQuestionSkip(); "+anchor)};
    }});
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
async function working(name: string, existing?: { id: string; threadId: string }) {
  const bot = existing ?? await createBot(name);
  for (const file of ["hold", "live", "release", "agents-env.json"]) rmSync(join(askDir(), file), { force: true });
  writeFileSync(join(askDir(), "hold"), "");
  expect((await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: `Make the shop sign (${name})` })).status).toBe(202);
  await expect.poll(liveTurnId, { timeout: 15_000 }).not.toBeNull();
  await expect.poll(() => existsSync(join(askDir(), "agents-env.json")), { timeout: 15_000 }).toBe(true);
  const turnId = liveTurnId()!;
  const env = JSON.parse(readFileSync(join(askDir(), "agents-env.json"), "utf8")) as Record<string, string>;
  expect(env.MURAGE_THREAD_ID).toBe(bot.threadId);
  const asked = await fetch(`${fixture.info.url}/api/internal/ask-user`, { method: "POST", headers: { authorization: `Bearer ${env.MURAGE_COMMS_TOKEN}`, "content-type": "application/json" }, body: JSON.stringify(SIGN) });
  expect(asked.status).toBe(201);
  const card = (await messages(bot.threadId)).find(message => message.card?.answerAsSend && message.card?.turnId === turnId && message.card?.questions?.length === 3)?.card;
  expect(card).toMatchObject({ answerAsSend: true, turnId });
  return { ...bot, turnId, card };
}

async function createBot(name: string) {
  const created = await api("POST", "/api/bots", { name, modelSelection: { instanceId: "steers", model: "ask-1" } });
  expect(created.status).toBe(201);
  const bot = created.body.bot as { id: string; threadId: string };
  expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false })).status).toBe(200);
  expect((await raiseLevel((method, path, body) => api(method, path, body), bot.id, { fullAccess: true, acknowledgeFullAccess: true, noLimits: true, acknowledgeNoLimits: true })).status).toBe(200);
  return bot;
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
  it.each(["during delivery", "after delivery", "superseded"] as const)("N1B: answer-as-send retry of part one (%s)", async when => {
    const bot = await working(`Answer as send ${when}`);
    const sendId = "answer-send-closed-first-part-fixture";
    expect(reply(await say(bot, "1", sendId))).toEqual([202, true]);
    const hold = join(askDir(), "hold-question-skip");
    const pending = join(askDir(), "question-skip-pending");
    let skip: ReturnType<typeof api> | undefined;
    const receipt = () => db(h => h.prepare("SELECT state, delivery, json_extract(answer,'$.behavior') AS behavior FROM approval_records WHERE thread_id=? AND why='question'").get(bot.threadId));
    try {
      if (when === "superseded") {
        const handle = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { timeout: 5000 });
        try { handle.prepare("UPDATE approval_records SET state='superseded' WHERE thread_id=? AND why='question'").run(bot.threadId); }
        finally { handle.close(); }
        expect(questionRows(bot.threadId)).toEqual(["superseded"]);
      } else {
        if (when === "during delivery") writeFileSync(hold, "");
        skip = api("POST", `/api/threads/${bot.threadId}/respond`, { requestHandle: bot.card.requestHandle, action: "skip" });
        if (when === "during delivery") {
          await expect.poll(() => existsSync(pending)).toBe(true);
          expect(receipt()).toEqual({ state: "answered", delivery: "pending", behavior: "deny" });
        } else {
          expect(await skip).toMatchObject({ status: 200, body: { outcome: "rejected" } });
          expect(receipt()).toEqual({ state: "answered", delivery: "accepted", behavior: "deny" });
        }
      }
      const result = await say(bot, "1", sendId);
      expect([result.status, result.body.noticeCode, result.body.questionAnswered]).toEqual([409, "notRecorded", undefined]);
    } finally {
      rmSync(hold, { force: true });
      try {
        if (skip) expect(await skip).toMatchObject({ status: 200, body: { outcome: "rejected" } });
      } finally {
        rmSync(pending, { force: true });
        await settle(bot);
      }
    }
  }, 90_000);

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

  it.each(["bot", "thread"] as const)("H210 %s card response keeps a typed part bound to the first question after reconnect", async (route) => {
    const first = await working(`Card settlement ${route}`);
    const sendId = "sign-card-part-one-fixture";
    await say(first, "1", sendId);
    expect(recordedAnswers(first.threadId)).toEqual([["Open"]]);
    const [sign, colour, size] = first.card.questions;
    const selected = [sign.options[0], colour.options[1], size.options[0]];
    const cardReply = await api("POST", route === "bot" ? `/api/bots/${first.id}/respond` : `/api/threads/${first.threadId}/respond`, {
      ...(route === "bot" ? { threadId: first.threadId } : {}),
      requestHandle: first.card.requestHandle, action: "answer",
      answers: first.card.questions.map((question: { questionHandle: string }, index: number) =>
        ({ questionHandle: question.questionHandle, optionHandles: [selected[index].handle] })),
    });
    expect([cardReply.status, cardReply.body.outcome], JSON.stringify(cardReply.body)).toEqual([200, "answered"]);
    expect(questionRows(first.threadId)).toEqual(["answered"]);
    await settle(first);

    const next = await working("After card settlement", first);
    const replay = reply(await say(next, "1", sendId));
    const afterReplay = recordedAnswers(next.threadId);
    const fresh = reply(await say(next, "2", "sign-card-fresh-fixture"));
    const observed = { replay, afterReplay, fresh, afterFresh: recordedAnswers(next.threadId) };
    console.info("H210 CARD REPLAY", route, JSON.stringify(observed));
    await settle(next);
    expect(observed).toEqual({ replay: [202, true], afterReplay: [["Open", "Blue", "Small"], []],
      fresh: [202, true], afterFresh: [["Open", "Blue", "Small"], ["Closed"]] });
  }, 90_000);

  it("H210 a rejected settlement leaves the final press available for retry on the same question", async () => {
    const bot = await working("Settlement retry");
    await say(bot, "1", "sign-retry-one-fixture");
    await say(bot, "2", "sign-retry-two-fixture");
    expect(recordedAnswers(bot.threadId)).toEqual([["Open", "Blue"]]);
    const finalPress = "sign-retry-three-fixture";
    const handle = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { timeout: 5000 });
    let failed: number;
    try {
      // Reject only the settlement write. Partial writes and the real HTTP handler still run.
      handle.exec(`CREATE TRIGGER reject_question_settlement BEFORE UPDATE OF state ON approval_records
        WHEN OLD.why = 'question' AND OLD.state = 'open' AND NEW.state = 'answered'
        BEGIN SELECT RAISE(ABORT, 'fixture settlement write rejected'); END;`);
      failed = (await say(bot, "1", finalPress)).status;
    } finally {
      handle.exec("DROP TRIGGER IF EXISTS reject_question_settlement");
      handle.close();
    }
    const afterFailure = { status: failed, rows: questionRows(bot.threadId), answers: recordedAnswers(bot.threadId) };
    expect(afterFailure).toEqual({ status: 500, rows: ["open"], answers: [["Open", "Blue"]] });

    const retried = await say(bot, "1", finalPress);
    const afterRetry = questionRows(bot.threadId);
    const retryAnswers = recordedAnswers(bot.threadId);
    await settle(bot);
    let afterReplay;
    if (afterRetry[0] === "answered") {
      const next = await working("After settlement retry", bot);
      const replay = reply(await say(next, "1", finalPress));
      afterReplay = { replay, answers: recordedAnswers(next.threadId) };
      await settle(next);
    }
    const observed = { retryStatus: retried.status, afterRetry, retryAnswers, afterReplay };
    console.info("H210 SETTLEMENT RETRY", JSON.stringify({ afterFailure, ...observed }));
    expect(observed).toEqual({ retryStatus: 202, afterRetry: ["answered"], retryAnswers: [["Open", "Blue", "Small"]],
      afterReplay: { replay: [202, true], answers: [["Open", "Blue", "Small"], []] } });
  }, 90_000);

  it("H210 retries a typed press whose owner message failed to record", async () => {
    const first = await working("Owner message write retry");
    const firstPress = "sign-owed-one-fixture";
    await say(first, "1", firstPress);
    await say(first, "2", "sign-owed-two-fixture");
    const sendId = "sign-owed-final-fixture";
    const sends = () => db(h => h.prepare("SELECT 1 FROM owner_sends WHERE thread_id=? AND send_id=?").all(first.threadId, sendId).length);
    const handle = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { timeout: 5000 });
    let failed;
    try {
      handle.exec(`CREATE TRIGGER reject_owner_message BEFORE INSERT ON owner_sends
        WHEN NEW.send_id = '${sendId}' BEGIN SELECT RAISE(ABORT, 'fixture message write rejected'); END;`);
      failed = await say(first, "1", sendId);
    } finally {
      handle.exec("DROP TRIGGER IF EXISTS reject_owner_message");
      handle.close();
    }
    expect([failed.status, failed.body.noticeCode]).toEqual([503, "notRecorded"]);
    expect(questionRows(first.threadId)).toEqual(["open"]);
    expect(recordedAnswers(first.threadId)).toEqual([["Open", "Blue"]]);
    expect({ recorded: sends(), delivered: steersOn(first.threadId) }).toEqual({ recorded: 0, delivered: [] });
    await settle(first);

    const next = await working("After rejected owner message", first);
    const earlier = await say(next, "1", firstPress);
    const changed = await say(next, "2", sendId);
    const retries = await Promise.all([say(next, "1", sendId), say(next, "1", sendId)]);
    const replay = await say(next, "1", sendId, undefined, "sign-owed-replay-fixture");
    const observed = {
      earlier: reply(earlier),
      changed: changed.status,
      retries: retries.map(result => result.status),
      replay: reply(replay),
      answers: recordedAnswers(next.threadId),
      states: questionRows(next.threadId),
      recorded: sends(),
      delivered: steersOn(next.threadId).map(({ turnId, text }) => [turnId, text]),
      fresh: reply(await say(next, "2", "sign-owed-fresh-fixture")),
      afterFresh: recordedAnswers(next.threadId),
    };
    console.info("H210 OWNER MESSAGE RETRY", JSON.stringify(observed));
    await settle(next);
    // ARBITER :43716 (3): a Send again of an answer typed in parts is refused before acceptance, delivered or not (its parts' devices may not be provable)
    expect(observed).toEqual({ earlier: [202, true], changed: 409, retries: [202, 202], replay: [409, null],
      answers: [["Open", "Blue", "Small"], []], states: ["answered", "open"],
      recorded: 1, delivered: [[next.turnId, SIGN_ANSWER]],
      fresh: [202, true], afterFresh: [["Open", "Blue", "Small"], ["Closed"]] });
  }, 90_000);

  it("H210 a recorded typed answer refused before dispatch stays unsent: Send again is refused, a new message gets through", async () => {
    const first = await working("Owner message dispatch retry");
    await say(first, "1", "sign-refused-one-fixture");
    await say(first, "2", "sign-refused-two-fixture");
    const sendId = "sign-refused-final-fixture";
    const actionId = "sign-refused-replay-fixture";
    const sendStatus = (id: string) => db(h => h.prepare("SELECT status FROM owner_sends WHERE thread_id=? AND send_id=?").get(first.threadId, id)?.status ?? null);
    const handle = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { timeout: 5000 });
    let failed;
    try {
      handle.exec(`CREATE TRIGGER reject_owner_queue BEFORE UPDATE OF status ON owner_sends
        WHEN OLD.send_id = '${sendId}' AND NEW.status = 'queued'
        BEGIN SELECT RAISE(ABORT, 'fixture queue write rejected'); END;`);
      writeFileSync(join(askDir(), "refuse-steer"), "");
      failed = await say(first, "1", sendId);
    } finally {
      handle.exec("DROP TRIGGER IF EXISTS reject_owner_queue");
      handle.close();
    }
    expect([failed.status, failed.body.noticeCode]).toEqual([503, "notRecorded"]);
    expect(questionRows(first.threadId)).toEqual(["answered"]);
    expect(recordedAnswers(first.threadId)).toEqual([["Open", "Blue", "Small"]]);
    expect(sendStatus(sendId)).toBe("refused");
    expect(existsSync(join(askDir(), "refuse-steer"))).toBe(false);
    expect(steersOn(first.threadId)).toEqual([]);
    await settle(first);

    const next = await working("After refused owner message", first);
    const automatic = reply(await say(next, "1", sendId));
    const beforeExplicit = steersOn(next.threadId);
    const resend = () => say(next, "1", sendId, undefined, actionId);
    const explicit = await resend();
    const repeat = await resend();
    const observed = {
      automatic, beforeExplicit,
      explicit: reply(explicit), repeat: reply(repeat), code: explicit.body.code,
      original: sendStatus(sendId), replacement: sendStatus(`r-${actionId}`),
      answers: recordedAnswers(next.threadId), states: questionRows(next.threadId),
      delivered: steersOn(next.threadId).map(({ turnId, text }) => [turnId, text]),
      fresh: reply(await say(next, "2", "sign-refused-fresh-fixture")),
      afterFresh: recordedAnswers(next.threadId),
    };
    console.info("H210 OWNER DISPATCH RETRY", JSON.stringify(observed));
    await settle(next);
    expect(observed).toEqual({ automatic: [202, true], beforeExplicit: [],
      // ARBITER :43716 (3) (index.ts sourceNamesNoAsker): an answer typed in parts proves no asker, so its Send again copies nothing
      explicit: [409, null], repeat: [409, null], code: "resend_unavailable", original: "refused", replacement: null,
      answers: [["Open", "Blue", "Small"], []], states: ["answered", "open"],
      delivered: [], fresh: [202, true], afterFresh: [["Open", "Blue", "Small"], ["Closed"]] });
  }, 90_000);

  it("H210 recovers a legacy final press after upgrading the same profile", async () => {
    const legacy = join(fixture.info.dataDir, "legacy-question-writer");
    const restart = async () => {
      await fixture.restart();
      const proof = await api("GET", "/api/desktop-secret");
      headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.body.secret };
    };
    writeFileSync(legacy, "");
    await restart();
    if (process.env.MURAGE_TEST_QUESTION_UPGRADE_BASE) {
      const modules = readFileSync(join(fixture.info.dataDir, "legacy-question-modules"), "utf8").trim().split("\n").sort();
      expect(modules.map(line => line.split("  ")[1]).sort()).toEqual(["server/decision/api.ts", "server/decision/implementation.ts", "server/decision/records.ts", "server/index.ts"]);
      console.info("H210 LEGACY WRITER MODULES", JSON.stringify(modules));
    }

    const accepted = await working("Legacy accepted message");
    await say(accepted, "1", "legacy-accepted-one-fixture");
    await say(accepted, "2", "legacy-accepted-two-fixture");
    const acceptedId = "legacy-accepted-final-fixture";
    expect((await say(accepted, "1", acceptedId)).status).toBe(202);
    expect(steersOn(accepted.threadId).map(row => row.text)).toEqual(["1"]);
    await settle(accepted);

    const first = await working("Legacy rejected message");
    const earlierId = "legacy-rejected-one-fixture";
    await say(first, "1", earlierId);
    await say(first, "2", "legacy-rejected-two-fixture");
    const sendId = "legacy-rejected-final-fixture";
    const sends = () => db(h => h.prepare("SELECT 1 FROM owner_sends WHERE thread_id=? AND send_id=?").all(first.threadId, sendId).length);
    const handle = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { timeout: 5000 });
    let failed;
    try {
      handle.exec(`CREATE TRIGGER reject_legacy_message BEFORE INSERT ON owner_sends
        WHEN NEW.send_id = '${sendId}' BEGIN SELECT RAISE(ABORT, 'fixture legacy message write rejected'); END;`);
      failed = await say(first, "1", sendId);
    } finally {
      handle.exec("DROP TRIGGER IF EXISTS reject_legacy_message");
      handle.close();
    }
    expect([failed.status, failed.body.noticeCode]).toEqual([503, "notRecorded"]);
    expect(questionRows(first.threadId)).toEqual(["answered"]);
    expect(recordedAnswers(first.threadId)).toEqual([["Open", "Blue", "Small"]]);
    const legacyEvidence = db(h => h.prepare("SELECT evidence FROM approval_records WHERE thread_id=? AND why='question'").get(first.threadId)?.evidence);
    expect(JSON.parse(String(legacyEvidence))).toMatchObject({ presses: [earlierId, "legacy-rejected-two-fixture", sendId] });
    expect(JSON.parse(String(legacyEvidence))).not.toHaveProperty("typedSend");
    expect({ recorded: sends(), delivered: steersOn(first.threadId) }).toEqual({ recorded: 0, delivered: [] });
    await settle(first);
    rmSync(legacy, { force: true });
    await restart();

    const acceptedNext = await working("After upgrade of accepted message", accepted);
    const acceptedReplay = reply(await say(acceptedNext, "1", acceptedId));
    const acceptedAfter = recordedAnswers(acceptedNext.threadId);
    const acceptedDelivery = steersOn(acceptedNext.threadId).map(row => row.text);
    await settle(acceptedNext);

    const next = await working("After upgrade of rejected message", first);
    const earlier = reply(await say(next, "1", earlierId));
    const changed = await say(next, "2", sendId);
    const retry = await say(next, "1", sendId);
    const replay = reply(await say(next, "1", sendId));
    const observed = {
      acceptedReplay, acceptedAfter, acceptedDelivery,
      earlier, changed: changed.status, retry: retry.status, replay,
      rows: questionRows(next.threadId), answers: recordedAnswers(next.threadId), recorded: sends(),
      delivered: steersOn(next.threadId).map(({ turnId, text }) => [turnId, text]),
    };
    console.info("H210 LEGACY OWNER MESSAGE RETRY", JSON.stringify(observed));
    await settle(next);
    expect(observed).toEqual({ acceptedReplay: [202, true], acceptedAfter: [["Open", "Blue", "Small"], []], acceptedDelivery: ["1"],
      earlier: [202, true], changed: 409, retry: 202, replay: [202, true], rows: ["answered", "open"],
      answers: [["Open", "Blue", "Small"], []], recorded: 1, delivered: [[next.turnId, SIGN_ANSWER]] });
  }, 120_000);
});

function legacyQuestionWriterSource() {
  return `
    if(fs.existsSync(path.join(dataDir,'legacy-question-writer'))){
      const base=${JSON.stringify(process.env.MURAGE_TEST_QUESTION_UPGRADE_BASE ?? "")};
      const {fileURLToPath}=await import('node:url');
      const {createHash}=await import('node:crypto');
      const {registerHooks}=await import('node:module');
      registerHooks({load(url,context,next){
        const loaded=next(url,context);
        if(!url.startsWith('file:'))return loaded;
        const relative=path.relative(process.cwd(),fileURLToPath(url));
        if(base&&['server/index.ts','server/decision/api.ts','server/decision/implementation.ts','server/decision/records.ts'].includes(relative)){
          const source=fs.readFileSync(path.join(base,relative),'utf8');
          fs.appendFileSync(path.join(dataDir,'legacy-question-modules'),createHash('sha256').update(source).digest('hex')+'  '+relative+'\\n');
          return {...loaded,source};
        }
        if(!base&&relative==='server/decision/implementation.ts'){
          // A legacy writer saves the same presses with no send fingerprint.
          return {...loaded,source:String(loaded.source)
            .replace(/const typedSend=.+?;/,'const typedSend=undefined;')
            .replace(/const line=mask\\?[\\s\\S]+?\\n const answer=/,'const line=message;\\n const answer=')};
        }
        return loaded;
      }});
    }
  `;
}
