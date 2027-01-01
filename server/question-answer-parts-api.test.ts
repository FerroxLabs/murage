// SPDX-License-Identifier: AGPL-3.0-or-later
// MC63 H103, third version (MAIN ruling: what the bot gets IS the chat line). A question of several parts whose answer goes to the bot as the
// owner's message (answer-as-send: the agents server's ask_user), typed one part at a time: when the last part is answered, the owner's line
// that is stored and shown holds every part, in exactly the layout a card press stores and sends (answerSendText, server/question-normalize.ts).
// Queue, resend, Forget, edit and 1.0.25 then read that line like any other. A typed stop answering a part of such a question is an answer;
// a one-part question's typed stop ends the turn, and its words are sent as typed. A question closed half way behaves as in 1.0.25.
// Real server; the fakeAsk engine (server/testing/fake-ask-driver.ts) holds the turn live, as server/question-send-again-api.test.ts does.
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { once } from "node:events";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { raiseLevel } from "./testing/raise-level.ts";
import { QUESTION_LIMITS } from "../shared/questions.ts";
import { fixtureMessageEvidence } from "./testing/display-fixture.ts";
import { hash } from "./decision/bounds.ts";
import { sendFingerprint } from "./send-idempotency.ts";
import { stepBackToR25 } from "./testing/step-back-to-r25.ts";
import { installationRecoveryCommand } from "./installation-recovery-command.ts";
import { writeWhole } from "./testing/whole-file.ts";

const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
const posixOnly = describe.skipIf(process.platform === "win32");
function r25Root(): string {
  const root = process.env.MURAGE_R25_ROOT || join(SERVER_DIR, "..", ".r25");
  if (!existsSync(join(root, "server", "index.ts")) || !existsSync(join(root, "node_modules"))) {
    throw new Error(`setup: set MURAGE_R25_ROOT to a 1.0.25 (685e4130ed) tree with node_modules (looked at ${root})`);
  }
  return root;
}

async function expectUnpreparedR25Refusal(r25: VerificationServer) {
  const paths = [join(r25.info.dataDir, "ask", "dump.jsonl"), r25.fixtureDumpLogPath];
  const engineInputs = () => paths.map(path => existsSync(path) ? readFileSync(path, "utf8") : null);
  const before = engineInputs();
  await expect(r25.restart()).rejects.toThrow("verification server exited before it was ready");
  const log = readFileSync(r25.info.logPath, "utf8");
  expect(log).toContain("MEMORY_SCHEMA_NEWER");
  expect(log).not.toContain("murage server on ");
  expect(engineInputs(), "the refused start sent nothing to either fixture engine").toEqual(before);
}
let fixture: VerificationServer;
let headers: Record<string, string> = {};
const phone = { "x-murage-companion": "1", "x-murage-companion-token": process.env.MURAGE_TEST_DOOR_TOKEN!,
  "x-murage-door-token": process.env.MURAGE_TEST_DOOR_TOKEN!, "x-murage-paired-profile": process.env.MURAGE_TEST_DOOR_TOKEN! };

const SIGN = { questions: [
  { question: "Which word should the shop sign show?", options: [{ label: "Open" }, { label: "Closed" }], allowOther: false },
  { question: "Which colour should the sign be?", options: [{ label: "Red" }, { label: "Blue" }], allowOther: false },
  { question: "What should the small line under it say?", options: [{ label: "Opening hours" }], allowOther: true },
] };
const CALL = { questions: [
  { question: "Who should the shop call?", options: [{ label: "Nobody" }], allowOther: true },
  { question: "When should it call?", options: [{ label: "Today" }], allowOther: true },
] };
const ONE = { questions: [{ question: "Which colour should the sign be?", options: [{ label: "Red" }, { label: "Blue" }], allowOther: false }] };
const ONE_FREE = { questions: [{ question: "What should the small line under it say?", options: [{ label: "Opening hours" }], allowOther: true }] };
// the one owner's line layout (answerSendText, arb-answerparts4/LAYOUT.md): '"question": answer' per part, a choice by its label
const parts = (a: string, b: string, c: string) =>
  `"Which word should the shop sign show?": ${a}\n"Which colour should the sign be?": ${b}\n"What should the small line under it say?": ${c}`;
const callLine = (a: string, b: string) => `"Who should the shop call?": ${a}\n"When should it call?": ${b}`;
const askDir = () => join(fixture.info.dataDir, "ask");
const memorySearchReply = `if (input.environment.FAKE_LATE_MEMORY_MCP === "1") {
  void (async () => {
    const env = turn.integrations?.memory?.env;
    if (!env) throw Error("fixture memory mount missing");
    const results = [];
    for (const query of JSON.parse(searchRead(searchOutput + ".queries", "utf8"))) {
      const response = await fetch(new URL("/api/internal/memory/search", env.MURAGE_HARNESS_URL), {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer " + searchCredential("MURAGE_MEMORY_TOKEN", env) },
        body: JSON.stringify({ query }),
      });
      results.push({ status: response.status, body: await response.json() });
    }
    searchWrite(searchOutput, JSON.stringify(results));
  })().catch(error => searchWrite(searchOutput, JSON.stringify({ error: String(error) }))).finally(() => {
    active.delete(turn.threadId);
    emit({ type: "turn.completed", ok: true, threadId: turn.threadId, turnId });
  });
  return;
}`;
const instrumentation = (serverDir: string, search = false) => `
    const fs=await import('node:fs');const path=await import('node:path');
    const dataDir=process.env.MURAGE_DATA_DIR;const askDir=path.join(dataDir,'ask');fs.mkdirSync(askDir,{recursive:true});
    // the Forget row: the memory core (MURAGE_MEMCORE=1, as memcore-capture-1026-api.test.ts) rewrites a forgotten phrase in the chat
    if(fs.existsSync(path.join(dataDir,'memcore-on')))process.env.MURAGE_MEMCORE='1';
    if (${search}) {
      const { registerHooks } = await import('node:module');
      registerHooks({load(url, context, next) {
        if (!url.endsWith('/fake-late-terminal-driver.ts')) return next(url, context);
        const anchor = 'emit({ type: "item.completed", itemType: "assistant_text", origin: "engine", text: "Hello from late", threadId: turn.threadId, turnId });';
        const source = fs.readFileSync(new URL(url), 'utf8');
        if (!source.includes(anchor)) throw Error('fake engine reply anchor changed');
        const imports = 'import { readFileSync as searchRead, writeFileSync as searchWrite } from "node:fs"; import { turnSecret as searchCredential } from "../turn-credential.ts";';
        const output = 'const searchOutput = ' + JSON.stringify(path.join(askDir, 'old-line-search.json')) + ';';
        return {format:'module-typescript',shortCircuit:true,source:imports + output + source.replaceAll(anchor, ${JSON.stringify(memorySearchReply)} + anchor)};
      }});
    }
    const { BUILT_IN_DRIVERS } = await import(${JSON.stringify(pathToFileURL(join(serverDir, "drivers", "builtIn.ts")).href)});
    const { makeAskDriver } = await import(${JSON.stringify(pathToFileURL(join(serverDir, "testing", "fake-ask-driver.ts")).href)});
    BUILT_IN_DRIVERS.push(makeAskDriver());
    const file=path.join(dataDir,'config.json');const cfg=JSON.parse(fs.readFileSync(file,'utf8'));
    cfg.instances.steers={driver:'fakeAsk',displayName:'Steers',environment:{FAKE_ASK_DIR:askDir,FAKE_ASK_TOOLS:'1',FAKE_ASK_STEER:'1',FAKE_ASK_CLOSE:'1'}};
    cfg.instances.waits={driver:'fakeAsk',displayName:'Waits',environment:{FAKE_ASK_DIR:askDir,FAKE_ASK_TOOLS:'1'}};
    const { makeLateTerminalDriver } = await import(${JSON.stringify(pathToFileURL(join(serverDir, "testing", "fake-late-terminal-driver.ts")).href)});
    BUILT_IN_DRIVERS.push(makeLateTerminalDriver());
    cfg.instances.late={driver:'fakeLateTerminal',displayName:'Signs in',environment:{FAKE_LATE_SIGNED_OUT:path.join(askDir,'signedout-flag'),FAKE_LATE_DUMP:path.join(askDir,'late-dump.jsonl'),FAKE_LATE_DUMP_FRAME:'1'}};
    if (${search}) cfg.instances.memsearch={driver:'fakeLateTerminal',displayName:'Searches',environment:{FAKE_LATE_MEMORY_MCP:'1'}};
    fs.writeFileSync(file,JSON.stringify(cfg));
    // Call the tool's Forget operation directly so Stop cannot seal the transport before the fixture reads the commit error.
    const request=path.join(askDir,'forget-request.json'), result=path.join(askDir,'forget-result.json');
    setInterval(async ()=>{
      if(!fs.existsSync(request))return;
      const {word,reach}=JSON.parse(fs.readFileSync(request,'utf8'));
      fs.rmSync(request);
      const {forgetOne}=await import(${JSON.stringify(pathToFileURL(join(serverDir, "memory", "forget-one.ts")).href)});
      const {database}=await import(${JSON.stringify(pathToFileURL(join(serverDir, "database.ts")).href)});
      const db=database();
      // The write and its savepoint succeed. SQLite checks the deferred foreign key at the outer COMMIT. The trigger sits on the write a
      // Forget still makes in that commit, its recorded refs (forget-refs.ts recordForgetRefs); since ADDENDUM 2 item 1 it no longer
      // rewrites the question record's answer, the write this trigger was on before
      db.exec("CREATE TEMP TABLE forget_fixture_parent (id INTEGER PRIMARY KEY); "
        +"CREATE TEMP TABLE forget_fixture_child (id INTEGER REFERENCES forget_fixture_parent(id) DEFERRABLE INITIALLY DEFERRED); "
        +"CREATE TEMP TRIGGER forget_fixture_reject AFTER INSERT ON main.transcript_index_state WHEN substr(NEW.name,1,11)='forget_ref:' "
        +"BEGIN INSERT INTO forget_fixture_child VALUES(1); END;");
      let reply;
      try{await forgetOne([word],reach);reply={status:200};}
      catch(error){reply={status:error.status,message:error.message};}
      const childRows=db.prepare("SELECT count(*) AS n FROM forget_fixture_child").get().n;
      db.exec("DROP TRIGGER forget_fixture_reject; DROP TABLE forget_fixture_child; DROP TABLE forget_fixture_parent");
      fs.writeFileSync(result+'.part',JSON.stringify({...reply,childRows}));fs.renameSync(result+'.part',result);
    },20).unref();
    // rule 4 (MC63 H103 v4): with ask/busy-once present, the next send row meets a held lock once, so the server tries again by itself
    const { SendStore } = await import(${JSON.stringify(pathToFileURL(join(serverDir, "send-store.ts")).href)});
    const accept=SendStore.prototype.accept;
    SendStore.prototype.accept=function(...args){const flag=path.join(askDir,'busy-once');if(fs.existsSync(flag)){fs.rmSync(flag);throw Object.assign(new Error('database is locked'),{errcode:5});}
      // answerparts6 point 4: with ask/send-row-fails present, no send row can be written at all (the first request fails, the line stays kept)
      if(fs.existsSync(path.join(askDir,'send-row-fails')))throw new Error('the send row could not be written (fixture)');
      const crash=path.join(askDir,'exit-before-send');
      if(fs.existsSync(crash)){fs.rmSync(crash);process.kill(process.pid,'SIGKILL');}
      return accept.apply(this,args);};
  `;
const api = async (method: string, path: string, body?: unknown, extra?: Record<string, string>) => {
  const response = await fetch(`${fixture.info.url}${path}`, { method, headers: { "content-type": "application/json", ...(extra ?? headers) }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await response.text();
  return { status: response.status, body: (text ? JSON.parse(text) : {}) as any };
};
const messages = async (threadId: string) => (await api("GET", `/api/threads/${threadId}/messages?limit=200`)).body.messages as any[];
const ownerLines = async (threadId: string) => (await messages(threadId)).filter(message => message.role === "user").map(message => message.text);
const busy = async (id: string) => (await api("GET", "/api/bots?messages=0")).body.bots.find((bot: any) => bot.id === id)?.busy;
type DumpRow = { turnId: string; threadId: string; text: string; steer?: true };
const dump = (threadId: string): DumpRow[] => {
  const path = join(askDir(), "dump.jsonl");
  return existsSync(path) ? readFileSync(path, "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line) as DumpRow).filter(row => row.threadId === threadId) : [];
};
const steersOn = (threadId: string) => dump(threadId).filter(row => row.steer).map(row => row.text);
const turnsOn = (threadId: string) => dump(threadId).filter(row => !row.steer).map(row => row.text);
const questionRows = (threadId: string) => {
  const handle = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true });
  try { return (handle.prepare("SELECT state FROM approval_records WHERE thread_id=? AND why='question' ORDER BY created_at, rowid").all(threadId) as { state: string }[]).map(row => row.state); }
  finally { handle.close(); }
};
const recordAnswers = (threadId: string) => {
  const handle = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true });
  try { return (handle.prepare("SELECT answer FROM approval_records WHERE thread_id=? AND why='question' AND answer IS NOT NULL").all(threadId) as { answer: string }[]).map(row => row.answer); }
  finally { handle.close(); }
};
const questionStates = (threadId: string) => {
  const handle = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true });
  try { return (handle.prepare("SELECT state FROM approval_records WHERE thread_id=? AND why='question'").all(threadId) as { state: string }[]).map(row => row.state); }
  finally { handle.close(); }
};
/** The refs a Forget recorded for this chat (forget-refs.ts: rows of transcript_index_state named forget_ref:<thread>...), by kind. */
const forgetRefKinds = (threadId: string) => {
  const handle = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true });
  try { return (handle.prepare("SELECT name FROM transcript_index_state WHERE substr(name, 1, ?)=?").all(`forget_ref:${threadId}\u0001`.length, `forget_ref:${threadId}\u0001`) as { name: string }[]).map(row => row.name.split("\u0001")[1]).sort(); }
  finally { handle.close(); }
};
/** Files of the data folder (but the fixture engine's own) that hold `word` in any case, UTF-8 or UTF-16 (an index keeps its words lower case). */
const filesWith = (word: string) => {
  const needles = [word, word.toLowerCase()].flatMap(form => [Buffer.from(form), Buffer.from(form, "utf16le")]);
  const out: string[] = [];
  const walk = (at: string) => { for (const entry of readdirSync(at, { withFileTypes: true })) {
    const file = join(at, entry.name);
    if (entry.isDirectory()) { if (entry.name !== "ask") walk(file); }
    else if (entry.isFile()) {
      let bytes: Buffer; try { bytes = readFileSync(file); } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") continue; throw error; } // a live server's temp file gone
      if (needles.some(needle => bytes.includes(needle))) out.push(file.slice(fixture.info.dataDir.length + 1));
    }
  } };
  walk(fixture.info.dataDir); return out.sort();
};
/** The tables of messages.db (the server stopped) with a row that holds `word` in any case. A table it cannot read counts as holding it. */
const tablesWith = (word: string) => {
  const handle = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true });
  try {
    const names = (handle.prepare("SELECT name FROM sqlite_schema WHERE type='table'").all() as { name: string }[]).map(row => row.name);
    return names.filter(name => { try { return (handle.prepare(`SELECT * FROM "${name}"`).all() as unknown[]).some(row => JSON.stringify(row).toLowerCase().includes(word.toLowerCase())); } catch { return true; } });
  } finally { handle.close(); }
};
const chipsOf = async (threadId: string, word: string) => (((await api("GET", "/api/bots?messages=0")).body.pendingSends?.[threadId] ?? []) as { state: string; noticeDetail?: string; text: string }[])
  .map(chip => [chip.state, chip.noticeDetail ?? "none", chip.text.includes(word)]);
const liveTurnId = () => existsSync(join(askDir(), "live")) ? readFileSync(join(askDir(), "live"), "utf8") : null;
const authorize = async () => {
  const proof = await api("GET", "/api/desktop-secret");
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.body.secret };
};

beforeAll(async () => {
  fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: instrumentation(SERVER_DIR, true) });
  mkdirSync(join(fixture.info.dataDir, "ask"), { recursive: true });
  await authorize();
}, 120_000);
afterAll(async () => { await fixture?.close(); });

/** A No limits bot on a live (held) turn that asks `question` through ask_user. */
async function asking(name: string, question: typeof SIGN, instanceId = "steers") {
  const created = await api("POST", "/api/bots", { name, modelSelection: { instanceId, model: "ask-1" } });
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
  const env = JSON.parse(readFileSync(join(askDir(), "agents-env.json"), "utf8")) as Record<string, string>;
  expect(env.MURAGE_THREAD_ID).toBe(bot.threadId);
  const asked = await fetch(`${fixture.info.url}/api/internal/ask-user`, { method: "POST", headers: { authorization: `Bearer ${env.MURAGE_COMMS_TOKEN}`, "content-type": "application/json" }, body: JSON.stringify(question) });
  expect(asked.status).toBe(201);
  const card = (await messages(bot.threadId)).find(message => message.card?.answerAsSend && message.card?.questions?.length === question.questions.length);
  expect(card?.card).toMatchObject({ answerAsSend: true, turnId });
  return { ...bot, turnId };
}
/** The held turn ends (when it is still live) and the bot goes idle. */
async function settle(bot: { id: string; turnId: string }) {
  if (liveTurnId() === bot.turnId) writeFileSync(join(askDir(), "release"), bot.turnId);
  await expect.poll(() => busy(bot.id), { timeout: 20_000 }).toBe(false);
}
const say = (bot: { id: string; threadId: string }, text: string, sendId: string, extra?: Record<string, string>) =>
  api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text, sendId }, extra);
const reply = (r: { status: number; body: any }) => [r.status, r.body.questionAnswered ?? r.body.stopped ?? null];
/** The bot's engine moves to the signing-in fixture engine, signed out: its next turn fails and waits for a sign-in. */
const signedOut = async (bot: { id: string }) => {
  expect((await api("PATCH", `/api/bots/${bot.id}`, { modelSelection: { instanceId: "late", model: "late-1" } })).status).toBe(200);
  writeFileSync(join(askDir(), "signedout-flag"), "");
};
const lateFrames = (threadId: string) => {
  const path = join(askDir(), "late-dump.jsonl");
  return existsSync(path) ? readFileSync(path, "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line) as { prompt?: true; threadId: string; frame?: string }).filter(row => row.prompt && row.threadId === threadId) : [];
};
/** The sign-in comes back: Murage sends the stopped message again, and the engine's frame of it is answered. */
const signIn = async (bot: { id: string; threadId: string }) => {
  await expect.poll(async () => (await messages(bot.threadId)).some(message => String(message.tool?.name ?? "").startsWith("error:")), { timeout: 20_000 }).toBe(true);
  await expect.poll(() => busy(bot.id), { timeout: 20_000 }).toBe(false);
  rmSync(join(askDir(), "signedout-flag"), { force: true });
  const probe = (await api("POST", "/api/engine-signin-probe", { instanceId: "late", signedIn: true })).status;
  await expect.poll(() => lateFrames(bot.threadId).length, { timeout: 20_000 }).toBeGreaterThan(0);
  await expect.poll(() => busy(bot.id), { timeout: 20_000 }).toBe(false);
  return { probe, frame: lateFrames(bot.threadId).at(-1)!.frame! };
};

posixOnly("H103: every part of an answer-as-send question is in the owner's line, and the bot gets that line", () => {
  it.each([
    ["desktop", undefined, ["1", "blue", "stop"], parts("Open", "Blue", "stop")],
    ["phone", phone, ["Closed", "2", "Back at noon"], parts("Closed", "Blue", "Back at noon")],
  ] as const)("on %s, the busy bot gets every part as the owner's line, the line the chat shows; a typed stop stays an answer", async (surface, extra, typed, expected) => {
    const bot = await asking(`Sign parts ${surface}`, SIGN);
    const steps: Record<string, unknown> = {};
    steps.one = reply(await say(bot, typed[0], `parts-one-${surface}-fixture`, extra));
    steps.two = reply(await say(bot, typed[1], `parts-two-${surface}-fixture`, extra));
    const three = await say(bot, typed[2], `parts-three-${surface}-fixture`, extra);
    steps.three = three.status;
    await expect.poll(() => steersOn(bot.threadId).length, { timeout: 15_000 }).toBeGreaterThan(0);
    steps.receipt = three.body.message?.text ?? null;
    steps.rows = questionRows(bot.threadId);
    steps.live = liveTurnId() === bot.turnId;
    steps.busy = await busy(bot.id);
    steps.botReceived = steersOn(bot.threadId);
    steps.chat = (await ownerLines(bot.threadId)).slice(1);
    // the composer's own copy retries under the same send id with the words typed: the same send, one line, nothing sent again
    const retry = await say(bot, typed[2], `parts-three-${surface}-fixture`, extra);
    steps.retry = [retry.status, retry.body.message?.text ?? null];
    steps.chatAfterRetry = (await ownerLines(bot.threadId)).slice(1);
    steps.botAfterRetry = steersOn(bot.threadId).length;
    await settle(bot);
    console.info("ANSWER-PARTS-STEER", surface, JSON.stringify(steps));
    expect(steps).toEqual({ one: [202, true], two: [202, true], three: 202, receipt: expected, rows: ["answered"], live: true, busy: true,
      botReceived: [expected], chat: [expected], retry: [202, expected], chatAfterRetry: [expected], botAfterRetry: 1 });
  }, 90_000);

  it("an engine that cannot steer (Codex-like) gets the owner's line of every part as the next turn, queued until the asking turn ends", async () => {
    const bot = await asking("Sign parts waits", SIGN, "waits");
    const steps: Record<string, unknown> = {};
    steps.one = reply(await say(bot, "2", "parts-waits-one-fixture"));
    steps.two = reply(await say(bot, "Red", "parts-waits-two-fixture"));
    const three = await say(bot, "1", "parts-waits-three-fixture");
    steps.three = three.body.queued ?? null;
    writeFileSync(join(askDir(), "release"), bot.turnId);
    await expect.poll(() => turnsOn(bot.threadId).length, { timeout: 20_000 }).toBe(2);
    steps.steers = steersOn(bot.threadId);
    steps.nextTurnHasParts = turnsOn(bot.threadId)[1]!.includes(parts("Closed", "Red", "Opening hours"));
    await expect.poll(() => busy(bot.id), { timeout: 20_000 }).toBe(false);
    steps.chat = (await ownerLines(bot.threadId)).slice(1);
    console.info("ANSWER-PARTS-QUEUED", JSON.stringify({ ...steps, nextTurn: turnsOn(bot.threadId)[1]!.slice(-600) }));
    expect(steps).toEqual({ one: [202, true], two: [202, true], three: true, steers: [], nextTurnHasParts: true,
      chat: [parts("Closed", "Red", "Opening hours")] });
  }, 90_000);

  it.each([["same connection", undefined], ["connection switched", "waits"]] as const)("the last part answered when the asking turn is over (%s) starts a new turn with every part", async (label, switchTo) => {
    const bot = await asking(`Sign parts idle ${label}`, SIGN);
    const steps: Record<string, unknown> = {};
    steps.one = reply(await say(bot, "1", `parts-idle-one-${switchTo ?? "same"}-fixture`));
    steps.two = reply(await say(bot, "1", `parts-idle-two-${switchTo ?? "same"}-fixture`));
    await settle(bot);
    if (switchTo) expect((await api("PATCH", `/api/bots/${bot.id}`, { modelSelection: { instanceId: switchTo, model: "ask-1" } })).status).toBe(200);
    steps.three = (await say(bot, "Opening hours", `parts-idle-three-${switchTo ?? "same"}-fixture`)).status;
    await expect.poll(() => turnsOn(bot.threadId).length, { timeout: 20_000 }).toBe(2);
    steps.nextTurnHasParts = turnsOn(bot.threadId)[1]!.includes(parts("Open", "Red", "Opening hours"));
    await expect.poll(() => busy(bot.id), { timeout: 20_000 }).toBe(false);
    steps.chat = (await ownerLines(bot.threadId)).slice(1);
    console.info("ANSWER-PARTS-IDLE", label, JSON.stringify({ ...steps, nextTurn: turnsOn(bot.threadId)[1]!.slice(-600) }));
    expect(steps).toEqual({ one: [202, true], two: [202, true], three: 202, nextTurnHasParts: true, chat: [parts("Open", "Red", "Opening hours")] });
  }, 90_000);

  it("an answer that holds a line break: it keeps its real line break, every further line indented, so the words never read as another part", async () => {
    const bot = await asking("Sign parts break", SIGN);
    await say(bot, "1", "parts-break-one-fixture");
    await say(bot, "2", "parts-break-two-fixture");
    const typed = "Back at noon\nWhich colour should the sign be?: Red";
    const status = (await say(bot, typed, "parts-break-three-fixture")).status;
    await expect.poll(() => steersOn(bot.threadId).length, { timeout: 15_000 }).toBeGreaterThan(0);
    const expected = parts("Open", "Blue", "Back at noon\n  Which colour should the sign be?: Red");
    const observed = { status, botReceived: steersOn(bot.threadId), chat: (await ownerLines(bot.threadId)).slice(1) };
    await settle(bot);
    console.info("ANSWER-PARTS-BREAK", JSON.stringify(observed));
    expect(observed).toEqual({ status: 202, botReceived: [expected], chat: [expected] });
  }, 90_000);

  it("a one-part question is sent as before: the owner's words alone", async () => {
    const bot = await asking("Sign one part", ONE);
    const status = (await say(bot, "2", "parts-single-fixture")).status;
    await expect.poll(() => steersOn(bot.threadId).length, { timeout: 15_000 }).toBeGreaterThan(0);
    const observed = { status, botReceived: steersOn(bot.threadId), chat: (await ownerLines(bot.threadId)).slice(1) };
    await settle(bot);
    console.info("ANSWER-PARTS-ONE", JSON.stringify(observed));
    expect(observed).toEqual({ status: 202, botReceived: ["2"], chat: ["2"] });
  }, 90_000);

  it.each(["card", "typed", "stored card", "earlier typed"] as const)("H107: a failed Blue press stays unsent when Red wins via %s", async path => {
    const bot = await asking(`Sign colour replaced by ${path}`, ONE);
    await settle(bot);
    const sendId = `blue-before-${path.replace(" ", "-")}-fixture`;
    const redSendId = "red-answer-fixture";
    const failInsert = async (text: string, id: string) => {
      const flag = join(askDir(), "send-row-fails");
      writeFileSync(flag, "");
      const first = await say(bot, text, id).finally(() => rmSync(flag, { force: true }));
      expect(reply(first)).toEqual([503, null]);
    };
    if (path === "stored card") {
      // Reopen the durable input left by a failed claim, independent of how this build admits a typed answer.
      const fingerprint = hash(sendFingerprint("Blue"));
      const pending = { presses: [sendId], pressFingerprints: { [sendId]: fingerprint }, typedSend: { press: sendId, fingerprint, atomic: true } };
      const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { timeout: 5000 });
      try {
        expect(db.prepare("UPDATE approval_records SET answer=? WHERE thread_id=? AND why='question' AND state='open'")
          .run(JSON.stringify(pending), bot.threadId).changes).toBe(1);
      } finally { db.close(); }
    } else {
      if (path === "earlier typed") await failInsert("Red", redSendId);
      await failInsert("Blue", sendId);
    }
    if (path === "card" || path === "stored card") {
      const card = (await messages(bot.threadId)).find(message => message.card?.answerAsSend)!.card;
      const question = card.questions[0];
      expect((await api("POST", `/api/threads/${bot.threadId}/respond`, { requestHandle: card.requestHandle, action: "answer",
        answers: [{ questionHandle: question.handle, optionHandles: [question.options[0].handle] }] })).status).toBe(200);
    } else {
      expect((await say(bot, "Red", redSendId)).status).toBe(202);
    }
    await expect.poll(() => turnsOn(bot.threadId).length, { timeout: 20_000 }).toBe(2);
    await expect.poll(() => busy(bot.id), { timeout: 20_000 }).toBe(false);
    expect(turnsOn(bot.threadId).slice(1)).toEqual([expect.stringMatching(/\bRed$/)]);
    const retry = await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "Blue", sendId, resend: true,
      actionId: `retry-${sendId}` });
    expect({ reply: reply(retry), notice: retry.body.noticeCode }).toEqual({ reply: [409, null], notice: "notRecorded" });
    expect(await say(bot, "Blue", sendId)).toMatchObject({ status: 409, body: { noticeCode: "notRecorded" } });
    expect((await ownerLines(bot.threadId)).slice(1)).toEqual(["Red"]);
    const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true });
    try { expect(db.prepare("SELECT 1 FROM owner_sends WHERE thread_id=? AND send_id=?").get(bot.threadId, sendId)).toBeUndefined(); }
    finally { db.close(); }
  }, 90_000);

  // a typed stop is an answer only while a question of more than one part is open and it answers one of its parts; a one-part question's
  // typed stop ends the turn exactly as before (1.0.25 and the base alike)
  it.each([["desktop", undefined], ["phone", phone]] as const)("on %s, a typed stop answering a one-part question ends the turn as before", async (surface, extra) => {
    const bot = await asking(`Sign one part stop ${surface}`, ONE_FREE);
    const sent = await say(bot, "stop", `parts-single-stop-${surface}-fixture`, extra);
    await expect.poll(() => busy(bot.id), { timeout: 20_000 }).toBe(false);
    const observed = { status: sent.status, stopped: sent.body.stopped ?? null, steers: steersOn(bot.threadId), rows: questionRows(bot.threadId) };
    console.info("ANSWER-PARTS-ONE-STOP", surface, JSON.stringify({ ...observed, body: sent.body }));
    expect(observed).toEqual({ status: 202, stopped: true, steers: [], rows: ["answered"] });
  }, 90_000);

  it("a question cancelled half way (Stop) behaves as in 1.0.25: the owner's next message is its own words, nothing carried", async () => {
    const bot = await asking("Sign parts stopped", SIGN);
    const steps: Record<string, unknown> = {};
    steps.one = reply(await say(bot, "1", "parts-stop-one-fixture"));
    expect((await api("POST", `/api/bots/${bot.id}/interrupt`, {})).status).toBeLessThan(300);
    await expect.poll(() => busy(bot.id), { timeout: 20_000 }).toBe(false);
    steps.rows = questionRows(bot.threadId);
    steps.next = (await say(bot, "Go on with the sign", "parts-stop-next-fixture")).status;
    await expect.poll(() => turnsOn(bot.threadId).length, { timeout: 20_000 }).toBe(2);
    await expect.poll(() => busy(bot.id), { timeout: 20_000 }).toBe(false);
    const turn = turnsOn(bot.threadId)[1]!;
    // the history names the question (its part prompts); no answered part is carried in front of the message
    steps.nextTurn = [turn.includes("Go on with the sign"), turn.includes('show?": '), turn.includes("not answered")];
    steps.chat = (await ownerLines(bot.threadId)).slice(1);
    console.info("ANSWER-PARTS-CANCELLED", JSON.stringify({ ...steps, nextTurn: turn.slice(-700) }));
    expect(steps).toEqual({ one: [202, true], rows: ["cancelled"], next: 202, nextTurn: [true, false, false], chat: ["Go on with the sign"] });
  }, 90_000);

  // A room: typed words never answer a member's question there (they are room messages); its card's answer is ONE room message to the
  // member who asked, every part with its question (answerSendText): the layout the typed answer now takes too
  it("a room: a member's question of several parts answered on its card reaches that member as one room message with every part", async () => {
    const member = (await api("POST", "/api/bots", { name: "Sign room member", modelSelection: { instanceId: "steers", model: "ask-1" } })).body.bot as { id: string; threadId: string };
    const other = (await api("POST", "/api/bots", { name: "Sign room other", modelSelection: { instanceId: "steers", model: "ask-1" } })).body.bot as { id: string; threadId: string };
    for (const bot of [member, other]) expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false })).status).toBe(200);
    const room = (await api("POST", "/api/groups", { name: "Sign room", memberIds: [member.id, other.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: other.id } } })).body.group as { id: string; threadId: string };
    for (const file of ["hold", "live", "release", "agents-env.json"]) rmSync(join(askDir(), file), { force: true });
    writeFileSync(join(askDir(), "hold"), "");
    expect((await api("POST", `/api/groups/${room.id}/messages`, { text: "Make the shop sign (room)", responderId: member.id, sendId: "parts-room-hold-fixture" })).status).toBe(202);
    await expect.poll(liveTurnId, { timeout: 15_000 }).not.toBeNull();
    await expect.poll(() => existsSync(join(askDir(), "agents-env.json")), { timeout: 15_000 }).toBe(true);
    const env = JSON.parse(readFileSync(join(askDir(), "agents-env.json"), "utf8")) as Record<string, string>;
    expect(env).toMatchObject({ MURAGE_THREAD_ID: room.threadId, MURAGE_BOT_ID: member.id });
    const asked = await fetch(`${fixture.info.url}/api/internal/ask-user`, { method: "POST", headers: { authorization: `Bearer ${env.MURAGE_COMMS_TOKEN}`, "content-type": "application/json" }, body: JSON.stringify(SIGN) });
    expect(asked.status).toBe(201);
    // the card's request id as stored (the display rows leave it out)
    const card = (await fixtureMessageEvidence(join(fixture.info.dataDir, "messages.db"), await messages(room.threadId)) as any[]).find(message => message.card?.answerAsSend && message.card?.questions?.length === 3)!;
    const ids = (card.card.questions as { id: string }[]).map(question => question.id);
    const answered = await api("POST", `/api/threads/${room.threadId}/respond`, { requestId: card.card.requestId, behavior: "answer",
      answers: [{ id: ids[0], selected: ["Open"] }, { id: ids[1], selected: ["Blue"] }, { id: ids[2], selected: [], other: "Back at noon" }] });
    writeFileSync(join(askDir(), "release"), liveTurnId()!);
    const expected = parts("Open", "Blue", "Back at noon");
    await expect.poll(() => turnsOn(room.threadId).length, { timeout: 20_000 }).toBe(2);
    await expect.poll(() => busy(member.id), { timeout: 20_000 }).toBe(false);
    const observed = { status: answered.status, outcome: answered.body.outcome, text: answered.body.text, steers: steersOn(room.threadId), memberAnswered: JSON.parse(readFileSync(join(askDir(), "agents-env.json"), "utf8")).MURAGE_BOT_ID === member.id,
      nextTurnHasParts: turnsOn(room.threadId)[1]!.includes(expected) };
    console.info("ANSWER-PARTS-ROOM", JSON.stringify({ ...observed, nextTurn: turnsOn(room.threadId)[1]!.slice(-900) }));
    expect(observed).toEqual({ status: 200, outcome: "answered", text: expected, steers: [], memberAnswered: true, nextTurnHasParts: true });
  }, 90_000);

  it("answerparts7 R2: typed parts take the card limit and a refusal leaves the question open", async () => {
    const limit = QUESTION_LIMITS.otherChars;
    const edge = "@Atlas ".repeat(Math.floor(limit / 7)).padEnd(limit, "X");
    const over = edge + "X";
    const atlas = await api("POST", "/api/bots", { name: "Atlas", modelSelection: { instanceId: "steers", model: "ask-1" } });
    expect(atlas.status).toBe(201);
    const bot = await asking("Call with bounded answers", CALL);
    const steps: Record<string, unknown> = {};
    const refused = async (sendId: string) => {
      const result = await say(bot, over, sendId);
      return [result.status, result.body.error, questionRows(bot.threadId), steersOn(bot.threadId).length];
    };
    steps.firstRefusal = await refused("parts-over-first-fixture");
    steps.one = reply(await say(bot, edge, "parts-bound-first-fixture"));
    steps.lastRefusal = await refused("parts-over-last-fixture");
    steps.two = (await say(bot, edge, "parts-bound-last-fixture")).status;
    const line = callLine(edge.replaceAll("@Atlas ", "＠Atlas "), edge.replaceAll("@Atlas ", "＠Atlas "));
    steps.full = (await ownerLines(bot.threadId)).at(-1) === line;
    steps.engine = steersOn(bot.threadId).includes(line);
    await settle(bot);
    const refusal = [400, `An answer can have up to ${limit} characters.`, ["open"], 0];
    expect(steps).toEqual({ firstRefusal: refusal, one: [202, true], lastRefusal: refusal, two: 202, full: true, engine: true });
  }, 120_000);

  it("the message sent again after a sign-in is the owner's line: every part", async () => {
    const bot = await asking("Sign parts signin", SIGN);
    const steps: Record<string, unknown> = {};
    steps.one = reply(await say(bot, "1", "parts-signin-one-fixture"));
    steps.two = reply(await say(bot, "2", "parts-signin-two-fixture"));
    await settle(bot);
    await signedOut(bot);
    steps.three = (await say(bot, "Back at noon", "parts-signin-three-fixture")).status;
    const resent = await signIn(bot);
    steps.probe = resent.probe;
    steps.resentHasParts = resent.frame.includes(parts("Open", "Blue", "Back at noon"));
    console.info("ANSWER-PARTS-SIGNIN", JSON.stringify({ ...steps, frame: resent.frame.slice(-600) }));
    expect(steps).toEqual({ one: [202, true], two: [202, true], three: 202, probe: 200, resentHasParts: true });
  }, 90_000);

  // The same data folder opened by 1.0.25 (685e4130ed, its tree at MURAGE_R25_ROOT) and back: the owner's line of every part is a plain
  // line there (shown, sent with the next turn's history as any line), its question record is the base's shape, and back on this build
  // nothing of it is replayed or carried into the next message.
  it("the same data folder opened by 1.0.25 and back", async () => {
    const root = r25Root();
    const bot = await asking("Sign parts r25", SIGN);
    const steps: Record<string, unknown> = {};
    await say(bot, "Closed", "parts-r25-one-fixture");
    await say(bot, "Red", "parts-r25-two-fixture");
    await say(bot, "Back at noon", "parts-r25-three-fixture");
    await expect.poll(() => steersOn(bot.threadId).length, { timeout: 15_000 }).toBeGreaterThan(0);
    await settle(bot);
    const line = parts("Closed", "Red", "Back at noon");
    // every file of the data folder but the build's own (its config with this run's engine paths, its What's new and terms marks)
    // (top-level files, the chat database among them, and the fake engine's own folder; a bot's workspace folders stay each build's own)
    const own = new Set(["config.json", "whats-new.json"]);
    const carry = (from: string, to: string) => { for (const entry of readdirSync(from, { withFileTypes: true })) if ((entry.isFile() && !own.has(entry.name) && !entry.name.startsWith("terms")) || entry.name === "ask") cpSync(join(from, entry.name), join(to, entry.name), { recursive: true, force: true }); };
    const r25mod = await import(pathToFileURL(join(root, "scripts", "control-murage.ts")).href) as typeof import("../scripts/control-murage.ts");
    const r25 = await r25mod.launchVerificationServer(process.env, undefined, { dumpLog: true, instrumentationSource: instrumentation(join(root, "server")) });
    const tip = fixture;
    try {
      await tip.stop();
      await r25.stop();
      carry(tip.info.dataDir, r25.info.dataDir);
      for (const file of ["hold", "live", "release"]) rmSync(join(r25.info.dataDir, "ask", file), { force: true });
      await expectUnpreparedR25Refusal(r25);
      stepBackToR25(r25.info.dataDir);
      await expect(r25.restart()).resolves.toBeUndefined();
      fixture = r25; await authorize();
      steps.r25Chat = (await ownerLines(bot.threadId)).slice(1);
      // 1.0.25 runs the next turn on its own fixture engine (its fakeAsk connection reads as unavailable there)
      steps.r25Engine = (await api("PATCH", `/api/bots/${bot.id}`, { modelSelection: { instanceId: "verification", model: "claude-sonnet-5" } })).status;
      const r25Sent = await say(bot, "Thanks (1.0.25)", "parts-r25-next-fixture");
      steps.r25Sent = r25Sent.status;
      if (r25Sent.status !== 202) console.info("ANSWER-PARTS-R25-BODY", JSON.stringify(r25Sent.body));
      await expect.poll(() => busy(bot.id), { timeout: 20_000 }).toBe(false);
      steps.r25After = (await ownerLines(bot.threadId)).slice(1);
      await r25.stop();
      carry(r25.info.dataDir, tip.info.dataDir);
    } finally {
      fixture = tip;
      await r25.close();
      await fixture.restart(); await authorize();
    }
    steps.backEngine = (await api("PATCH", `/api/bots/${bot.id}`, { modelSelection: { instanceId: "steers", model: "ask-1" } })).status;
    steps.backChat = (await ownerLines(bot.threadId)).slice(1);
    steps.backSent = (await say(bot, "Back on this build", "parts-r25-back-fixture")).status;
    await expect.poll(() => busy(bot.id), { timeout: 20_000 }).toBe(false);
    const back = turnsOn(bot.threadId).at(-1) ?? "";
    steps.backTurn = back.includes("Back on this build");
    console.info("ANSWER-PARTS-R25", JSON.stringify(steps));
    expect(steps).toEqual({ r25Chat: [line], r25Engine: 200, r25Sent: 202, r25After: [line, "Thanks (1.0.25)"], backEngine: 200, backChat: [line, "Thanks (1.0.25)"], backSent: 202, backTurn: true });
  }, 240_000);

  // rule 4 (Fable answerparts3r note 2): the send row meets a held lock during settlement; the server tries the same send again by
  // itself (retryWhileBusy). The question is settled by then: the second try still sends the owner's line of every part, never the last words.
  it("the send row cannot be written at the first try: the server's own second try sends every part", async () => {
    const bot = await asking("Call parts busy", CALL);
    await say(bot, "Ashgrove", "parts-busy-one-fixture");
    writeFileSync(join(askDir(), "busy-once"), "");
    const two = await say(bot, "Friday", "parts-busy-two-fixture");
    await expect.poll(() => steersOn(bot.threadId).length, { timeout: 15_000 }).toBeGreaterThan(0);
    const observed = { status: two.status, firstTryRefused: !existsSync(join(askDir(), "busy-once")), receipt: two.body.message?.text ?? null,
      botReceived: steersOn(bot.threadId), chat: (await ownerLines(bot.threadId)).slice(1) };
    await settle(bot);
    console.info("ANSWER-PARTS-BUSY", JSON.stringify(observed));
    const line = callLine("Ashgrove", "Friday");
    expect(observed).toEqual({ status: 202, firstTryRefused: true, receipt: line, botReceived: [line], chat: [line] });
  }, 90_000);

  // OLD LINES (H100t): a line 1.0.25 wrote in its JSON layout (its own answersAsMessage, sent through its own server: what its card's "send as
  // message" posts), a word in its second line, then a control line without it. Upgrade, Forget. Re-pinned to DESIGN-FORGET-FENCE-1216.md
  // ADDENDUM 2 items 1 and 4 (MAIN-RULING :34511, :34525 (2)): the owner's chat line and its export are not changed. The word is gone from
  // memory: no messages.db table but the chat's own lines and no other file of the data folder holds it after the next start, and a copy
  // still left right after the Forget is said in its answer.
  // It runs before the rows that switch the memory core on: a folder that had the core on refuses to start with it off
  // (MEMORY_CORE_NEEDS_SWITCH, memory/routes.ts:141), and this row types its lesson with the core off.
  it("a line 1.0.25 wrote in its JSON layout: after the upgrade Forget finds a word in its second line", async () => {
    // the owner types the lesson below with the memory core off (with it on a typed lesson write is refused); the core is switched on after it
    if (existsSync(join(fixture.info.dataDir, "memcore-on"))) { rmSync(join(fixture.info.dataDir, "memcore-on"), { force: true }); await fixture.restart(); await authorize(); }
    const root = r25Root();
    const r25mod = await import(pathToFileURL(join(root, "scripts", "control-murage.ts")).href) as typeof import("../scripts/control-murage.ts");
    const r25questions = await import(pathToFileURL(join(root, "shared", "questions.ts")).href) as typeof import("../shared/questions.ts");
    const specs = CALL.questions.map((question, index) => ({ id: `q${index + 1}`, question: question.question, options: question.options, multiSelect: false, allowOther: true }));
    const old = r25questions.answersAsMessage(specs, [{ id: "q1", selected: ["Nobody"] }, { id: "q2", selected: [], other: "Call Friday\nWillowmere" }]);
    const steps: Record<string, unknown> = { oldLayout: old.startsWith("Answers (JSON):\n") && old.includes("\\nWillowmere") };
    const own = new Set(["config.json", "whats-new.json"]);
    // and skill-state: the pins of the bot's turns are app state (a real upgrade keeps them in the same folder); without it the next turn
    // back on this build is refused "pinned-procedures" for a pin 1.0.25 wrote (its record is in the store file, its bundle under skill-state)
    const carry = (from: string, to: string) => { for (const entry of readdirSync(from, { withFileTypes: true })) if ((entry.isFile() && !own.has(entry.name) && !entry.name.startsWith("terms")) || entry.name === "ask" || entry.name === "skill-state") cpSync(join(from, entry.name), join(to, entry.name), { recursive: true, force: true }); };
    // the bot is made here; its chat is then written by 1.0.25 on this same data folder (as the 1.0.25 row: tip -> 1.0.25 -> tip)
    const bot = (await api("POST", "/api/bots", { name: "Old line", modelSelection: { instanceId: "steers", model: "ask-1" } })).body.bot as { id: string; threadId: string };
    expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false })).status).toBe(200);
    expect((await raiseLevel((method, path, body) => api(method, path, body), bot.id, { fullAccess: true, acknowledgeFullAccess: true, noLimits: true, acknowledgeNoLimits: true })).status).toBe(200);
    // H100t (MAIN-RULING 00:08:34Z on :36785; lesson reach MAIN-RULING 23:36:01Z on :36719): the owner types a lesson holding the word on
    // this build; it goes through the step back, 1.0.25 and back with the rest of the folder, and the Forget must take it as well
    const lessonsOf = async () => (await api("GET", `/api/bots/${bot.id}/lessons`)).body as { revision?: number; lessons?: Array<{ text?: string }> };
    const lessonRows = () => { const handle = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true });
      try { return (handle.prepare("SELECT count(*) AS n FROM memory_lessons WHERE instr(text, ?) > 0").get("Willowmere") as { n: number }).n; } finally { handle.close(); } };
    // a reply without its lessons list counts -1, never as an empty list (Astra r38 NOTE)
    const lessonsListed = async () => { const listed = (await lessonsOf()).lessons; return Array.isArray(listed) ? listed.filter(lesson => JSON.stringify(lesson).includes("Willowmere")).length : -1; };
    const typeLesson = async () => { const made = await api("POST", `/api/bots/${bot.id}/lessons`, { expectedRevision: Number((await lessonsOf()).revision ?? 0), text: "Send the paint card to Willowmere.", idempotencyKey: `${Date.now()}-old-line-lesson` });
      if (made.status !== 201) console.info("ANSWER-PARTS-OLD-LINE-LESSON", made.status, JSON.stringify(made.body)); return made.status; };
    steps.lessonTyped = await typeLesson();
    writeFileSync(join(fixture.info.dataDir, "memcore-on"), ""); await fixture.restart(); await authorize();
    // These searchable notes go through the same step back as the lesson. The old chat rows themselves predate the chat-window index.
    for (const place of ["Willowmere", "Thornbury"]) {
      expect((await api("POST", "/api/memory/action", { action: "remember", text: `Send the paint card to ${place}.`, actionId: `parts-old-line-${place}` })).status).toBe(200);
    }
    await fixture.stop();
    const tip = fixture;
    const r25 = await r25mod.launchVerificationServer(process.env, undefined, { instrumentationSource: instrumentation(join(root, "server")) });
    try {
      await r25.stop();
      // the step back as 1.0.25 asks for it (MEMORY_SCHEMA_NEWER names this build's own command): memory-downgrade --to 15 on the stopped folder
      expect(await installationRecoveryCommand(["memory-downgrade", "--data-dir", tip.info.dataDir, "--to", "15"]), "STEP BACK COMMAND").toMatchObject({ ok: true });
      carry(tip.info.dataDir, r25.info.dataDir);
      for (const file of ["hold", "live", "release"]) rmSync(join(r25.info.dataDir, "ask", file), { force: true });
      await r25.restart();
      fixture = r25; await authorize();
      // 1.0.25 runs the bot on its own fixture engine (as the 1.0.25 row above)
      steps.r25Engine = (await api("PATCH", `/api/bots/${bot.id}`, { modelSelection: { instanceId: "verification", model: "claude-sonnet-5" } })).status;
      steps.r25Sent = (await say(bot, old, "parts-old-line-fixture")).status;
      await expect.poll(() => busy(bot.id), { timeout: 20_000 }).toBe(false);
      steps.r25Chat = (await ownerLines(bot.threadId)).at(-1) === old;
      steps.r25Control = (await say(bot, "Ask Thornbury about the paint", "parts-old-line-control-fixture")).status;
      await expect.poll(() => busy(bot.id), { timeout: 20_000 }).toBe(false);
      await r25.stop();
      carry(r25.info.dataDir, tip.info.dataDir);
    } finally { fixture = tip; await r25.close(); }
    // the 1.0.25 fixture engine's own record of the prompts it was sent there, as carried (no engine of this build writes it)
    const r25Dump = join(fixture.info.dataDir, "fake-claude-dump.json");
    const r25DumpBytes = existsSync(r25Dump) ? readFileSync(r25Dump) : null;
    await fixture.restart(); await authorize();
    // memory saved the 1.0.25 line before the Forget (setup: the memory checks below are not vacuous)
    const saved = () => { const handle = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true });
      try { return (handle.prepare("SELECT count(*) AS n FROM memory_source_versions WHERE instr(payload, ?) > 0").get("Willowmere") as { n: number }).n; } finally { handle.close(); } };
    steps.saved = await expect.poll(saved, { timeout: 20_000 }).toBeGreaterThan(0).then(() => true, () => false);
    // the typed lesson came back from 1.0.25 holding the word: in messages.db and in the bot's lessons list
    steps.lessonCarried = [lessonRows() > 0, (await lessonsListed()) > 0];
    const oldLineIndex = (await ownerLines(bot.threadId)).length - 2;
    writeFileSync(join(askDir(), "old-line-search.json.queries"), JSON.stringify(["Willowmere", "Thornbury"]));
    const search = async (stage: string) => {
      const output = join(askDir(), "old-line-search.json");
      rmSync(output, { force: true });
      expect((await say(bot, "Check the paint schedule.", `parts-old-line-search-${stage}`)).status).toBe(202);
      await expect.poll(() => existsSync(output), { timeout: 20_000 }).toBe(true);
      await expect.poll(() => busy(bot.id), { timeout: 20_000 }).toBe(false);
      const results = JSON.parse(readFileSync(output, "utf8")) as { status: number; body: { hits?: unknown[]; passages?: unknown[] } }[];
      expect(results, "the engine receives both successful memory_search results").toMatchObject([
        { status: 200, body: { hits: expect.any(Array) } }, { status: 200, body: { hits: expect.any(Array) } },
      ]);
      return {
        target: JSON.stringify(results).toLowerCase().includes("willowmere"),
        control: JSON.stringify(results[1]?.body).includes("Thornbury"),
      };
    };
    expect((await api("PATCH", `/api/bots/${bot.id}`, { modelSelection: { instanceId: "memsearch", model: "late-1" } })).status).toBe(200);
    expect(await search("before"), "setup: memory_search finds both notes carried through 1.0.25").toEqual({ target: true, control: true });
    const forgot = await api("POST", "/api/memory/action", { action: "notes-forget", phrase: "Willowmere", idempotencyKey: `${Date.now()}-old-line` });
    steps.forgot = forgot.status;
    steps.lessonAfter = { rows: lessonRows(), listed: await lessonsListed() };
    const line = (await ownerLines(bot.threadId))[oldLineIndex] ?? "";
    steps.chat = [line === old, JSON.parse(line.slice("Answers (JSON):\n".length))[1]?.[1]];
    const exported = await fetch(`${fixture.info.url}/api/threads/${bot.threadId}/export`, { headers });
    const exportText = await exported.text();
    steps.export = [exported.status, exportText.includes("Call Friday"), exportText.includes("Willowmere")];
    // memory: no table of messages.db but the chat's own lines, no file but messages.db and the 1.0.25 fixture engine's own record of the
    // prompts it was sent there (fake-claude-dump.json, the engine's side, written before the Forget)
    const carriedDump = (file: string) => file === "fake-claude-dump.json" && r25DumpBytes !== null && existsSync(r25Dump) && readFileSync(r25Dump).equals(r25DumpBytes);
    const memory = () => ({ tables: tablesWith("Willowmere").filter(name => name !== "messages"), files: filesWith("Willowmere").filter(file => !/^messages\.db(-wal|-shm)?$/.test(file) && !carriedDump(file)) });
    // right after the Forget, the copy 1.0.25's memory kept (memory_records and its memory-index.db entry, which can still be in that file's log) is the live-only place
    // `legacy-copy` (forget-words-places.ts), purged at the next start; while any copy is left the Forget's answer must say so
    const live = memory();
    // and only that place: every other memory place (a kept fact's source payload, memory_source_versions, among them) is clean already
    steps.saidIfLeft = (live.tables.length === 0 && live.files.length === 0)
      || (live.tables.every(name => name === "memory_records") && live.files.every(file => /^memory-index\.db(-wal)?$/.test(file)) && (forgot.body.pending ?? forgot.body.left ?? []).includes("legacy-copy"));
    const searchAfterForget = await search("after-forget");
    await fixture.stop();
    await fixture.restart(); await authorize();
    await fixture.stop();
    steps.memoryAfterStart = memory();
    await fixture.restart(); await authorize();
    const searchAfterStart = await search("after-start");
    // bot context (MAIN-RULING :34511 "every bot-visible context path"): the bot's next turn on this build, on a fresh engine session (the
    // history is replayed), never gets the word: not in its input, its instructions or its recall; the control line (Thornbury) is replayed
    steps.nextEngine = (await api("PATCH", `/api/bots/${bot.id}`, { modelSelection: { instanceId: "steers", model: "ask-1" } })).status;
    for (const file of ["hold", "live", "release"]) rmSync(join(askDir(), file), { force: true });
    const before = turnsOn(bot.threadId).length;
    steps.nextSent = (await say(bot, "When should the shop call about the paint?", "parts-old-line-next-fixture")).status;
    await expect.poll(() => busy(bot.id), { timeout: 20_000 }).toBe(false);
    const next = dump(bot.threadId).filter(row => !row.steer).slice(before);
    const input = next.map(row => JSON.stringify(row)).join("\n");
    steps.next = { turns: next.length, control: input.includes("Thornbury"), word: input.toLowerCase().includes("willowmere") };
    console.info("ANSWER-PARTS-OLD-LINE", JSON.stringify({ ...steps, live, answer: forgot.body, line, next }));
    expect({ oldLayout: steps.oldLayout, r25Engine: steps.r25Engine, r25Sent: steps.r25Sent, r25Chat: steps.r25Chat, r25Control: steps.r25Control, saved: steps.saved, forgot: steps.forgot },
      "setup: 1.0.25 wrote both lines, memory saved the word, the Forget was accepted")
      .toEqual({ oldLayout: true, r25Engine: 200, r25Sent: 202, r25Chat: true, r25Control: 202, saved: true, forgot: 200 });
    expect({ lessonTyped: steps.lessonTyped, lessonCarried: steps.lessonCarried }, "setup: the lesson typed before the step back came back holding the word")
      .toEqual({ lessonTyped: 201, lessonCarried: [true, true] });
    expect({ searchAfterForget, searchAfterStart }, "memory_search omits the forgotten answer and keeps the unrelated line").toEqual({
      searchAfterForget: { target: false, control: true }, searchAfterStart: { target: false, control: true },
    });
    // H100t typed lesson: right after the Forget no version of it in messages.db and no row of the bot's lessons list holds the word
    expect({ lessonAfter: steps.lessonAfter }, "the lesson typed before the step back loses the word in the Forget").toEqual({ lessonAfter: { rows: 0, listed: 0 } });
    // chat and export follow the chat (ADDENDUM 2 items 1 and 4): the owner's line is byte-identical and stays valid JSON
    expect({ chat: steps.chat, export: steps.export }).toEqual({ chat: [true, "Call Friday\nWillowmere"], export: [200, true, true] });
    // memory (MAIN-RULING :34511): a copy left right after the Forget is said, and after the next start no memory table or file holds the word
    expect({ saidIfLeft: steps.saidIfLeft, live }).toEqual({ saidIfLeft: true, live });
    expect({ memoryAfterStart: steps.memoryAfterStart }).toEqual({ memoryAfterStart: { tables: [], files: [] } });
    // bot context: the next turn ran (one engine input) with the replayed control line, and nothing it was sent holds the word
    expect({ nextEngine: steps.nextEngine, nextSent: steps.nextSent, next: steps.next }).toEqual({ nextEngine: 200, nextSent: 202, next: { turns: 1, control: true, word: false } });
  }, 240_000);

  // Forget (Settings, a phrase; this row runs last, the memory core it needs stays on): the owner forgets a word of part one before the
  // line is sent again. RE-PINNED (DESIGN-FORGET-FENCE-1216.md ADDENDUM 2 item 1 + ADDENDUM 3 item 4, MAIN-RULING :34511; was: the line
  // is rewritten to "[forgotten]" and that line is sent again): the owner's line stays as typed, and the waiting resend is HELD by the
  // Forget (the refused chip with noticeDetail forgotten, its send ref recorded); the sign-in sends nothing, so no frame after the Forget
  // carries the word. The one frame that holds it is the signed-out try from before the Forget.
  it("a word of part one forgotten before the resend after a sign-in never reaches the bot", async () => {
    writeFileSync(join(fixture.info.dataDir, "memcore-on"), "");
    await fixture.restart(); await authorize();
    const bot = await asking("Call parts forget", CALL);
    const steps: Record<string, unknown> = {};
    steps.one = reply(await say(bot, "Willowmere", "parts-forget-one-fixture"));
    await settle(bot);
    await signedOut(bot);
    steps.two = (await say(bot, "Friday", "parts-forget-two-fixture")).status;
    await expect.poll(async () => (await messages(bot.threadId)).some(message => String(message.tool?.name ?? "").startsWith("error:")), { timeout: 20_000 }).toBe(true);
    await expect.poll(() => busy(bot.id), { timeout: 20_000 }).toBe(false);
    const framesBefore = lateFrames(bot.threadId).map(row => row.frame ?? "");
    const forgot = await api("POST", "/api/memory/action", { action: "notes-forget", phrase: "Willowmere", idempotencyKey: `${Date.now()}-parts-forget` });
    steps.forgot = forgot.status;
    if (forgot.status !== 200) console.info("ANSWER-PARTS-FORGET-BODY", JSON.stringify(forgot.body));
    steps.chat = (await ownerLines(bot.threadId)).slice(1);
    steps.framesBefore = framesBefore.map(frame => frame.includes("Willowmere"));
    const resent = await signIn(bot);
    steps.probe = resent.probe;
    // the sign-in is answered and the bot is idle (signIn): a resend it made would be in the dump by now; give it 3 s more to be sure
    await new Promise(resolve => setTimeout(resolve, 3_000));
    const after = lateFrames(bot.threadId).slice(framesBefore.length).map(row => row.frame ?? "");
    steps.framesAfterForget = after.length;
    steps.anyFrameAfterForget = after.some(frame => frame.includes("Willowmere"));
    steps.chips = await chipsOf(bot.threadId, "Willowmere");
    steps.refs = forgetRefKinds(bot.threadId).filter(kind => kind === "send");
    console.info("ANSWER-PARTS-FORGET", JSON.stringify({ ...steps, frame: resent.frame.slice(-600) }));
    expect(steps).toEqual({ one: [202, true], two: 202, framesBefore: [true], forgot: 200, chat: [callLine("Willowmere", "Friday")], probe: 200,
      framesAfterForget: 0, anyFrameAfterForget: false, chips: [["refused", "forgotten", false]], refs: ["send"] });
  }, 90_000);
  // Forget records an open question's stored part. The owner keeps that part in the record and the assembled answer never starts.
  it.each([["the turn still running", false, "Thornbury"], ["the turn over", true, "Kestrelby"]] as const)("a word of part one forgotten between part one and part two (%s) never reaches the bot", async (label, over, word) => {
    const bot = await asking(`Call parts between ${over ? "over" : "live"}`, CALL);
    const steps: Record<string, unknown> = {};
    steps.one = reply(await say(bot, word, `parts-between-one-${over}-fixture`));
    if (over) await settle(bot);
    // TURNKEEP (:36240 item 3) lets a Forget succeed while the owner's turn keeps running.
    steps.forgot = (await api("POST", "/api/memory/action", { action: "notes-forget", phrase: word, idempotencyKey: `${Date.now()}-between-${over}` })).status;
    steps.liveAfterForget = await busy(bot.id);
    steps.record = recordAnswers(bot.threadId).some(answer => answer.includes(word));
    // the record's next prompt is engine input (forget-words-places.ts approval-answers): never the word
    steps.next = recordAnswers(bot.threadId).some(answer => String(JSON.parse(answer).nextPrompt ?? "").includes(word));
    steps.card = JSON.stringify((await messages(bot.threadId)).filter(message => message.card)).includes(word);
    const turnsBefore = turnsOn(bot.threadId).length, steersBefore = steersOn(bot.threadId).length;
    steps.two = (await say(bot, "Friday", `parts-between-two-${over}-fixture`)).status;
    await settle(bot);
    await new Promise(resolve => setTimeout(resolve, 2_000));
    await expect.poll(() => busy(bot.id), { timeout: 20_000 }).toBe(false);
    steps.started = turnsOn(bot.threadId).length + steersOn(bot.threadId).length > turnsBefore + steersBefore;
    steps.states = questionStates(bot.threadId);
    const got = [...turnsOn(bot.threadId).slice(turnsBefore), ...steersOn(bot.threadId).slice(steersBefore)].join("\n");
    steps.botGotWord = got.includes(word);
    steps.chatHoldsWord = (await ownerLines(bot.threadId)).some(line => line.includes(word));
    console.info("ANSWER-PARTS-BETWEEN", label, JSON.stringify({ ...steps, chat: (await ownerLines(bot.threadId)).slice(1), got: got.slice(-400) }));
    // ADDENDUM 2 item 1 (:34511) preserves the typed part; fence row 22 holds the assembled answer, including its clean suffix.
    expect(steps).toEqual({ one: [202, true], forgot: 200, liveAfterForget: !over, record: true, next: false, card: false,
      two: 409, started: false, states: ["expired"], botGotWord: false, chatHoldsWord: false });
  }, 120_000);

  it("a crash before the typed send insert leaves no Answered card or send", async () => {
    const bot = await asking("Crash before send", CALL);
    expect(reply(await say(bot, "First choice", "parts-crash-one-fixture"))).toEqual([202, true]);
    await settle(bot);
    const exited = once(fixture.child, "exit");
    writeFileSync(join(askDir(), "exit-before-send"), "");
    await expect(say(bot, "Friday", "parts-crash-two-fixture")).rejects.toThrow();
    expect((await exited)[1]).toBe("SIGKILL");
    const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true });
    try {
      expect(db.prepare("SELECT state FROM approval_records WHERE thread_id=? AND why='question'").get(bot.threadId)).toEqual({ state: "open" });
      expect(db.prepare("SELECT json_extract(json,'$.card.answered') AS answered FROM messages WHERE thread_id=? AND json_extract(json,'$.card.answerAsSend')=1").get(bot.threadId)).toEqual({ answered: null });
      expect(db.prepare("SELECT 1 FROM owner_sends WHERE thread_id=? AND send_id='parts-crash-two-fixture'").get(bot.threadId)).toBeUndefined();
    } finally {
      db.close();
      await fixture.restart();
      await authorize();
    }
  }, 90_000);

  // A failed send insert leaves the question open with its earlier parts. The same final press can later finish it.
  it.each([["an unrelated Forget", "Saltmarsh", "Ashgrove", "Saltmarsh"], ["a Forget of its own word", "Larkhaven", "Larkhaven", "[forgotten]"]] as const)("the line kept for a second try after %s: the retry sends every part", async (label, word, forgotten, shown) => {
    if (!existsSync(join(fixture.info.dataDir, "memcore-on"))) { writeFileSync(join(fixture.info.dataDir, "memcore-on"), ""); await fixture.restart(); await authorize(); }
    const bot = await asking(`Call parts kept ${word}`, CALL);
    const steps: Record<string, unknown> = {};
    steps.one = reply(await say(bot, word, `parts-kept-one-${word}-fixture`));
    await settle(bot);
    writeFileSync(join(askDir(), "send-row-fails"), "");
    const first = await say(bot, "Friday", `parts-kept-two-${word}-fixture`).finally(() => rmSync(join(askDir(), "send-row-fails"), { force: true }));
    const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true });
    try {
      const row = db.prepare("SELECT json_extract(json,'$.card.answered') AS answered FROM messages WHERE thread_id=? AND json_extract(json,'$.card.answerAsSend')=1").get(bot.threadId);
      expect(row?.answered, "the card stays open when the owner's send cannot commit").toBeNull();
      expect(db.prepare("SELECT 1 FROM owner_sends WHERE thread_id=? AND send_id=?").get(bot.threadId, `parts-kept-two-${word}-fixture`)).toBeUndefined();
    } finally { db.close(); }
    steps.firstAccepted = first.status === 202;
    steps.rows = questionRows(bot.threadId);
    steps.forgot = (await api("POST", "/api/memory/action", { action: "notes-forget", phrase: forgotten, idempotencyKey: `${Date.now()}-parts-kept-${word}` })).status;
    await expect.poll(() => busy(bot.id), { timeout: 20_000 }).toBe(false);
    const before = turnsOn(bot.threadId).length;
    steps.retry = (await say(bot, "Friday", `parts-kept-two-${word}-fixture`)).status;
    // a Forget of its own word recorded the question's line: the retry is refused (409) and starts nothing (G1, as the turn-over row above)
    if (steps.retry === 202) await expect.poll(() => turnsOn(bot.threadId).length, { timeout: 20_000 }).toBeGreaterThan(before);
    else await new Promise(resolve => setTimeout(resolve, 2_000));
    await expect.poll(() => busy(bot.id), { timeout: 20_000 }).toBe(false);
    steps.states = questionStates(bot.threadId);
    const got = turnsOn(bot.threadId).slice(before);
    steps.botReceived = got.some(text => text.includes(callLine(shown, "Friday")));
    steps.lastWordsOnly = got.some(text => text.trimEnd().endsWith("\nFriday") && !text.includes(callLine(shown, "Friday")));
    steps.wordAfterForget = shown === "[forgotten]" && got.some(text => text.includes(word));
    steps.started = got.length > 0;
    steps.chat = (await ownerLines(bot.threadId)).at(-1);
    console.info("ANSWER-PARTS-KEPT", label, JSON.stringify({ ...steps, got: got.map(text => text.slice(-300)) }));
    // RE-PINNED for a Forget of its own word (DESIGN-FORGET-FENCE-1216.md ADDENDUM 2 item 1 + MAIN-RULING 19:55Z fence row 22; was: the
    // retry sends '"...": [forgotten]\n"...": Friday'): the kept line is never rewritten, the question's line is recorded, so the retry is
    // refused (409), starts nothing and closes the question (expired); the bot never gets the word, and no line is added to the chat (its
    // last owner line is still the opening one, as typed)
    if (shown === "[forgotten]") expect(steps).toEqual({ one: [202, true], firstAccepted: false, rows: ["open"], forgot: 200, retry: 409, states: ["expired"], botReceived: false,
      lastWordsOnly: false, wordAfterForget: false, started: false, chat: `Make the shop sign (Call parts kept ${word})` });
    else expect(steps).toEqual({ one: [202, true], firstAccepted: false, rows: ["open"], forgot: 200, retry: 202, states: ["answered"], botReceived: true, lastWordsOnly: false,
      wordAfterForget: false, started: true, chat: callLine(shown, "Friday") });
  }, 90_000);
  it("answerparts7 R3: a tool Forget whose outer commit rolls back leaves the retry line intact", async () => {
    if (!existsSync(join(fixture.info.dataDir, "memcore-on"))) { writeFileSync(join(fixture.info.dataDir, "memcore-on"), ""); await fixture.restart(); await authorize(); }
    const word = "Fernwick", bot = await asking("Call after a rolled back Forget", CALL);
    expect(reply(await say(bot, word, "parts-rollback-one"))).toEqual([202, true]);
    await settle(bot);
    const flag = join(askDir(), "send-row-fails");
    writeFileSync(flag, "");
    try { expect((await say(bot, "Friday", "parts-rollback-two")).status).not.toBe(202); }
    finally { rmSync(flag, { force: true }); }
    expect(questionRows(bot.threadId)).toEqual(["open"]);
    const stored = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true });
    try {
      expect(stored.prepare("SELECT 1 FROM owner_sends WHERE thread_id=? AND send_id='parts-rollback-two'").get(bot.threadId)).toBeUndefined();
    } finally { stored.close(); }

    writeWhole(join(askDir(), "forget-request.json"), JSON.stringify({ word, reach: { botId: bot.id, threadId: bot.threadId } }));
    const result = join(askDir(), "forget-result.json");
    await expect.poll(() => existsSync(result), { timeout: 15_000 }).toBe(true);
    expect(JSON.parse(readFileSync(result, "utf8"))).toEqual({ status: 500, message: expect.stringContaining("FOREIGN KEY constraint failed"), childRows: 0 });
    // the whole Forget rolled back: no ref it would have recorded is left (a ref left behind refuses the retry, G1), the record as it was
    expect({ refs: forgetRefKinds(bot.threadId), record: recordAnswers(bot.threadId).some(answer => answer.includes(word)) }).toEqual({ refs: [], record: true });

    await expect.poll(() => busy(bot.id), { timeout: 20_000 }).toBe(false);
    const line = callLine(word, "Friday"), before = turnsOn(bot.threadId).length;
    expect((await say(bot, "Friday", "parts-rollback-two")).status).toBe(202);
    await expect.poll(() => turnsOn(bot.threadId).length, { timeout: 20_000 }).toBeGreaterThan(before);
    expect({ chat: (await ownerLines(bot.threadId)).at(-1), delivered: turnsOn(bot.threadId).slice(before).some(text => text.includes(line)) })
      .toEqual({ chat: line, delivered: true });
  }, 90_000);

});
