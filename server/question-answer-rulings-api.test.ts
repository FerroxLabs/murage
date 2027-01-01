// SPDX-License-Identifier: AGPL-3.0-or-later
// MC63 H103 v5, the rulings of MurageMain (arb-answerparts5/LAYOUT.md), on a real server with the fakeAsk engine:
// 1 a card of ONE question sends the plain answer ("Red"); the full line only when it would start with "/" or "@".
// 3/7 an answer is never an engine command: the fake engine as the codex driver kind (its /compact and /review, read by the queue drain,
//     tr-forgetcard1 fact 3), card press and typed, one question and several: the bot gets the answer as a turn.
// 4 "@" full-width only where the mention reader reads a bot that exists; an address or a handle of no bot arrives byte for byte.
// 5 Forget finds the words in the JSON lines the released 1.0.25 wrote (its data folder, tr-forgetcard1 fixture-1025).
// 6 Forget cleans the card's own copy of its answers (card.answers) and the question record (approval_records.answer), in the same
//   step: after Forget and a stop the word is in none of chat, card, record, export, search, resend, raw bytes.
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { execFileSync, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { raiseLevel } from "./testing/raise-level.ts";
import { fixtureMessageEvidence } from "./testing/display-fixture.ts";
import { ANSWERS_JSON_PREFIX } from "../shared/questions.ts";
import { CODEX_BUILTIN_COMMANDS } from "./engine-commands.ts";
import { mentionedPeers, mentionsEveryone } from "../shared/mention-boundary.ts";
import { SendStore, forgetHeld } from "./send-store.ts";

const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
const posixOnly = describe.skipIf(process.platform === "win32");
// the data folder the released 1.0.25 wrote (tr-forgetcard1 fixture-1025: data-folder-1025.tgz): MURAGE_FIXTURE_1025, or .fixture-1025 beside this tree
const FIXTURE_1025 = process.env.MURAGE_FIXTURE_1025 || (existsSync(join(SERVER_DIR, "..", ".fixture-1025", "data-folder-1025.tgz")) ? join(SERVER_DIR, "..", ".fixture-1025", "data-folder-1025.tgz") : undefined);
let fixture: VerificationServer;
let headers: Record<string, string> = {};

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
const askDir = () => join(fixture.info.dataDir, "ask");
const instrumentation = (serverDir: string) => `
    const fs=await import('node:fs');const path=await import('node:path');
    const dataDir=process.env.MURAGE_DATA_DIR;const askDir=path.join(dataDir,'ask');fs.mkdirSync(askDir,{recursive:true});
    // the Forget row: the memory core (MURAGE_MEMCORE=1, as memcore-capture-1026-api.test.ts) rewrites a forgotten phrase in the chat
    process.env.MURAGE_MEMCORE='1';
    const { BUILT_IN_DRIVERS } = await import(${JSON.stringify(pathToFileURL(join(serverDir, "drivers", "builtIn.ts")).href)});
    const { makeAskDriver } = await import(${JSON.stringify(pathToFileURL(join(serverDir, "testing", "fake-ask-driver.ts")).href)});
    BUILT_IN_DRIVERS.push(makeAskDriver());
    const file=path.join(dataDir,'config.json');const cfg=JSON.parse(fs.readFileSync(file,'utf8'));
    cfg.instances.steers={driver:'fakeAsk',displayName:'Steers',environment:{FAKE_ASK_DIR:askDir,FAKE_ASK_TOOLS:'1',FAKE_ASK_STEER:'1'}};
    cfg.instances.waits={driver:'fakeAsk',displayName:'Waits',environment:{FAKE_ASK_DIR:askDir,FAKE_ASK_TOOLS:'1'}};
    // ruling 7: the fake ask engine as the codex driver kind, whose engine commands (/compact, /review) the queue drain reads
    { const i=BUILT_IN_DRIVERS.findIndex(d=>d.driverKind==='codex'); BUILT_IN_DRIVERS.splice(i,1,makeAskDriver('codex')); }
    cfg.instances.cmd={driver:'codex',displayName:'Codex fixture',environment:{FAKE_ASK_DIR:askDir,FAKE_ASK_TOOLS:'1'}};
    const { makeLateTerminalDriver } = await import(${JSON.stringify(pathToFileURL(join(serverDir, "testing", "fake-late-terminal-driver.ts")).href)});
    BUILT_IN_DRIVERS.push(makeLateTerminalDriver());
    cfg.instances.late={driver:'fakeLateTerminal',displayName:'Signs in',environment:{FAKE_LATE_SIGNED_OUT:path.join(askDir,'signedout-flag'),FAKE_LATE_DUMP:path.join(askDir,'late-dump.jsonl'),FAKE_LATE_DUMP_FRAME:'1'}};
    fs.writeFileSync(file,JSON.stringify(cfg));
  `;
const api = async (method: string, path: string, body?: unknown, extra?: Record<string, string>) => {
  const response = await fetch(`${fixture.info.url}${path}`, { method, headers: { "content-type": "application/json", ...(extra ?? headers) }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await response.text();
  return { status: response.status, body: (text ? JSON.parse(text) : {}) as any };
};
const messages = async (threadId: string) => (await api("GET", `/api/threads/${threadId}/messages?limit=200`)).body.messages as any[];
const ownerLines = async (threadId: string) => (await messages(threadId)).filter(message => message.role === "user").map(message => message.text);
const busy = async (id: string) => (await api("GET", "/api/bots?messages=0")).body.bots.find((bot: any) => bot.id === id)?.busy;
type DumpRow = { turnId: string; threadId: string; text: string; system?: string; steer?: true };
const dump = (threadId: string): DumpRow[] => {
  const path = join(askDir(), "dump.jsonl");
  return existsSync(path) ? readFileSync(path, "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line) as DumpRow).filter(row => row.threadId === threadId) : [];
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
const liveTurnId = () => existsSync(join(askDir(), "live")) ? readFileSync(join(askDir(), "live"), "utf8") : null;
const authorize = async () => {
  const proof = await api("GET", "/api/desktop-secret");
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.body.secret };
};

beforeAll(async () => {
  fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: instrumentation(SERVER_DIR) });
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


const rawCount = (dir: string, word: string) => {
  const out: Record<string, number> = {};
  const walk = (at: string) => { for (const entry of readdirSync(at, { withFileTypes: true })) {
    const file = join(at, entry.name);
    if (entry.isDirectory()) { if (entry.name !== "ask") walk(file); }
    else if (entry.isFile() && statSync(file).size < 200_000_000) {
      const bytes = readFileSync(file); let n = 0;
      for (const needle of [Buffer.from(word), Buffer.from(word, "utf16le")]) for (let i = bytes.indexOf(needle); i >= 0; i = bytes.indexOf(needle, i + 1)) n++;
      if (n) out[file.slice(dir.length + 1)] = n;
    }
  } };
  walk(dir); return out;
};
/** The tables of messages.db (the server stopped) with a row that holds `word`. */
const tablesWith = (word: string) => {
  const handle = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true });
  try {
    const names = (handle.prepare("SELECT name FROM sqlite_schema WHERE type='table'").all() as { name: string }[]).map(row => row.name);
    return names.filter(name => { try { return (handle.prepare(`SELECT * FROM "${name}"`).all() as unknown[]).some(row => JSON.stringify(row).includes(word)); } catch { return false; } });
  } finally { handle.close(); }
};
const forget = (phrase: string) => api("POST", "/api/memory/action", { action: "notes-forget", phrase, idempotencyKey: `${Date.now()}-${randomUUID()}` });
const cardOf = async (threadId: string, parts: number) => {
  const card = (await fixtureMessageEvidence(join(fixture.info.dataDir, "messages.db"), await messages(threadId)) as any[]).find(m => m.card?.answerAsSend && m.card?.questions?.length === parts)!;
  return { requestId: card.card.requestId as string, ids: (card.card.questions as { id: string }[]).map(q => q.id), card: card.card };
};
const press = async (threadId: string, parts: number, answers: (ids: string[]) => unknown[]) => {
  const { requestId, ids } = await cardOf(threadId, parts);
  return api("POST", `/api/threads/${threadId}/respond`, { requestId, behavior: "answer", answers: answers(ids) });
};
const plainBot = async (name: string, instanceId = "steers") => {
  const created = await api("POST", "/api/bots", { name, modelSelection: { instanceId, model: "ask-1" } });
  expect(created.status).toBe(201);
  return created.body.bot as { id: string; threadId: string };
};
/** The next turn the engine gets on `threadId` after `before` turns (or steers). */
const nextTurn = async (bot: { id: string; threadId: string }, before: number) => {
  await expect.poll(() => dump(bot.threadId).length, { timeout: 20_000 }).toBeGreaterThan(before);
  await expect.poll(() => busy(bot.id), { timeout: 20_000 }).toBe(false);
  return dump(bot.threadId).slice(before).map(row => row.text);
};
const ask = (question: string, labels: string[]) => ({ question, options: labels.map(label => ({ label })), allowOther: true });

/** The signed parts of a question, and the fields where this word still occurs. */
const storedWith = (threadId: string, word: string) => {
  const handle = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true });
  try {
    const cards = (handle.prepare("SELECT json FROM messages WHERE thread_id=? AND json_valid(json) AND json_type(json,'$.card.questions')='array'").all(threadId) as { json: string }[]).map(row => JSON.parse(row.json).card);
    const records = handle.prepare("SELECT id, evidence, presented_action, answer, action_hash FROM approval_records WHERE thread_id=? AND why='question'").all(threadId) as Record<string, string | null>[];
    const places = [...cards.filter(card => JSON.stringify(card).includes(word)).map(() => "card"),
      ...records.flatMap(row => (["evidence", "presented_action", "answer"] as const).filter(column => (row[column] ?? "").includes(word)))];
    const actions = { cards: cards.map(({ actionHash, questions, title, subtitle, detail, options }) => ({ actionHash, questions, title, subtitle, detail, options })),
      records: records.map(({ evidence, presented_action, action_hash }) => ({ evidence, presented_action, action_hash })) };
    return { places, actions, signed: cards.every(card => records.some(row => row.id === card.approvalId && row.action_hash === card.actionHash)) };
  } finally { handle.close(); }
};

posixOnly("H103 v5: the rulings, on a real server", () => {
  it("ruling 1: a card of one question, pressed: the bot gets the plain answer and the chat shows it", async () => {
    const bot = await asking("One plain", ONE);
    await settle(bot);
    const before = dump(bot.threadId).length;
    const pressed = await press(bot.threadId, 1, ids => [{ id: ids[0], selected: ["Red"] }]);
    const got = await nextTurn(bot, before);
    console.info("RULINGS-ONE", JSON.stringify({ status: pressed.status, got, chat: await ownerLines(bot.threadId) }));
    expect([pressed.status, got.some(text => text.endsWith("Red") && !text.includes("Which colour")), (await ownerLines(bot.threadId)).at(-1)]).toEqual([200, true, "Red"]);
  }, 60_000);

  // tr-forgetcard1 fact 3 (real in 1.0.25): a card answer whose line starts with an engine command word was run as that command, the card
  // shown answered and the bot never got the answer. Every command of the codex list, a card of two questions and of one, pressed and typed.
  it.each(CODEX_BUILTIN_COMMANDS.map(command => command.name))("ruling 3/7: /%s is never run as a command: the bot gets the answer as a turn", async name => {
    const rows: Record<string, unknown> = {};
    const cases = [
      ["two pressed", { questions: [ask(`/${name} the draft?`, ["Yes"]), ask("When should it call?", ["Today"])] }, async (bot: { threadId: string }) => press(bot.threadId, 2, ids => [{ id: ids[0], selected: ["Yes"] }, { id: ids[1], selected: [], other: "Friday" }]), `"/${name} the draft?": Yes\n"When should it call?": Friday`],
      ["one pressed", { questions: [ask("Which step first?", [`/${name}`, "Nothing"])] }, async (bot: { threadId: string }) => press(bot.threadId, 1, ids => [{ id: ids[0], selected: [`/${name}`] }]), `"Which step first?": /${name}`],
      ["one typed", { questions: [ask("Which step first?", ["Nothing"])] }, async (bot: { id: string; threadId: string }) => say(bot, `/${name}`, `rulings-typed-${name}-fixture`), `"Which step first?": /${name}`],
      ["two typed", { questions: [ask("Which step first?", ["Nothing"]), ask("When should it call?", ["Today"])] }, async (bot: { id: string; threadId: string }) => { await say(bot, `/${name}`, `rulings-typed2a-${name}-fixture`); return say(bot, "Friday", `rulings-typed2b-${name}-fixture`); }, `"Which step first?": /${name}\n"When should it call?": Friday`],
    ] as const;
    for (const [label, question, answer, line] of cases) {
      const bot = await asking(`Cmd ${name} ${label}`, question as never, "cmd");
      // pressed after the asking turn ended (the queued answer is drained); typed while it is still running (queued behind it)
      if (label.endsWith("pressed")) await settle(bot);
      const before = dump(bot.threadId).filter(row => row.turnId !== bot.turnId).length;
      const status = (await answer(bot as never)).status;
      if (label.endsWith("typed")) await settle(bot);
      await expect.poll(() => dump(bot.threadId).filter(row => row.turnId !== bot.turnId).length, { timeout: 20_000 }).toBeGreaterThan(before);
      await expect.poll(() => busy(bot.id), { timeout: 20_000 }).toBe(false);
      const got = dump(bot.threadId).filter(row => row.turnId !== bot.turnId).map(row => row.text);
      rows[label] = { status, gotLine: got.some(text => text.includes(line)), command: got.some(text => text.startsWith("/")), chat: (await ownerLines(bot.threadId)).at(-1) === line };
    }
    console.info("RULINGS-COMMAND", name, JSON.stringify(rows));
    const ok = { gotLine: true, command: false, chat: true };
    expect(rows).toEqual({ "two pressed": { status: 200, ...ok }, "one pressed": { status: 200, ...ok }, "one typed": { status: 202, ...ok }, "two typed": { status: 202, ...ok } });
  }, 180_000);

  it("ruling 4: a bot's @name in the line is full-width; an address and a handle of no bot reach the bot byte for byte", async () => {
    await plainBot("Helper");
    const rows: Record<string, unknown> = {};
    const cases = [
      ["bot named in the question", { questions: [ask("@Helper should check it?", ["Yes"]), ask("When should it call?", ["Today"])] }, ["Yes", "Today"], '"\uFF20Helper should check it?": Yes\n"When should it call?": Today'],
      ["address choice, one question", { questions: [ask("Which address?", ["anna@example.com", "Nobody"])] }, ["anna@example.com"], "anna@example.com"],
      ["address in the question and quoted", { questions: [ask('Send "anna@example.com" to:anna@example.com?', ["Yes"]), ask("anna@example.com first?", ["No"])] }, ["Yes", "No"], '"Send \"anna@example.com\" to:anna@example.com?": Yes\n"anna@example.com first?": No'],
      ["handle of no bot, one question", { questions: [ask("Who should we ask?", ["@anna_shop", "Nobody"])] }, ["@anna_shop"], '"Who should we ask?": @anna_shop'],
    ] as const;
    for (const [label, question, labels, line] of cases) {
      const bot = await asking(`Mention ${label}`, question as never);
      await settle(bot);
      const before = dump(bot.threadId).length;
      const status = (await press(bot.threadId, question.questions.length, ids => ids.map((id, i) => ({ id, selected: [labels[i]] })))).status;
      const got = await nextTurn(bot, before);
      rows[label] = { status, gotLine: got.some(text => text.endsWith(line)), chat: (await ownerLines(bot.threadId)).at(-1) === line };
    }
    console.info("RULINGS-MENTION", JSON.stringify(rows));
    const ok = { status: 200, gotLine: true, chat: true };
    expect(rows).toEqual(Object.fromEntries(cases.map(([label]) => [label, ok])));
  }, 180_000);

  // tr-forgetcard1 REPORT rows 1 and 2 (dev): Forget rewrote only the text of a message; card.answers and approval_records.answer kept the
  // word, open and closed, also in the export and the raw file. The control (the same words as an ordinary message) is the bar.
  it("ruling 6: Forget cleans the card's answers and the question record too; after a stop the word is only where an ordinary message leaves it", async () => {
    const card = await asking("Forget card", CALL);
    await settle(card);
    const before = dump(card.threadId).length;
    const pressed = await press(card.threadId, 2, ids => [{ id: ids[0], selected: [], other: "Friday, call Wrenmoor" }, { id: ids[1], selected: [], other: "Call Friday\nHollinby first" }]);
    await nextTurn(card, before);
    const open = await asking("Forget open", CALL);
    const one = reply(await say(open, "Ask Fennick", "rulings-forget-open-fixture"));
    await settle(open);
    const control = await plainBot("Forget control");
    const sent = (await say(control, "Friday, call Wrenford\nCall Friday\nHollinford first\nAsk Fennford", "rulings-forget-control-fixture")).status;
    await expect.poll(() => dump(control.threadId).length, { timeout: 20_000 }).toBeGreaterThan(0);
    await expect.poll(() => busy(control.id), { timeout: 20_000 }).toBe(false);
    const words = ["Wrenmoor", "Hollinby", "Fennick"], controls = ["Wrenford", "Hollinford", "Fennford"];
    const forgot = [];
    for (const word of [...words, ...controls]) forgot.push((await forget(word)).status);
    const seen = async (word: string, bot: { threadId: string }) => {
      const exported = await fetch(`${fixture.info.url}/api/threads/${bot.threadId}/export?format=json`, { headers });
      const search = await api("GET", `/api/search?q=${encodeURIComponent(word)}`);
      return { chat: (await ownerLines(bot.threadId)).some(line => line.includes(word)), card: JSON.stringify((await messages(bot.threadId)).filter(m => m.card)).includes(word),
        record: recordAnswers(bot.threadId).some(answer => answer.includes(word)), export: [exported.status, (await exported.text()).includes(word)], search: [search.status, JSON.stringify(search.body).includes(word)],
        // the record's next prompt is engine input (forget-words-places.ts approval-answers): never the word
        next: recordAnswers(bot.threadId).some(answer => String(JSON.parse(answer).nextPrompt ?? "").includes(word)) };
    };
    const where: Record<string, unknown> = {};
    for (const [word, bot] of [["Wrenmoor", card], ["Hollinby", card], ["Fennick", open]] as const) where[word] = await seen(word, bot);
    // the control is the bar, logged: what an ordinary message leaves
    const controlSeen = await seen("Wrenford", control);
    const controlExport = [controlSeen, (await (await fetch(`${fixture.info.url}/api/threads/${control.threadId}/export?format=json`, { headers })).text()).split("\n").filter(line => line.includes("Wrenford")).map(line => line.slice(0, 300))];
    // the record stays readable: the card still shows answered, with the rewritten answers
    const after = await cardOf(card.threadId, 2);
    const readable = [after.card.answered, JSON.stringify(after.card.answers).includes("[forgotten]")];
    await fixture.stop();
    const raw: Record<string, unknown> = Object.fromEntries([...words, ...controls].map(word => [word, rawCount(fixture.info.dataDir, word)]));
    const tables = Object.fromEntries([...words, ...controls].map(word => [word, tablesWith(word)]));
    await fixture.restart(); await authorize();
    await expect.poll(async () => (await api("GET", "/api/bots?messages=0")).status, { timeout: 20_000 }).toBe(200);
    await fixture.stop();
    const rawRestart: Record<string, unknown> = Object.fromEntries([...words, ...controls].map(word => [word, rawCount(fixture.info.dataDir, word)]));
    const tablesRestart = Object.fromEntries(words.map(word => [word, tablesWith(word)]));
    await fixture.restart(); await authorize();
    console.info("RULINGS-FORGET", JSON.stringify({ pressed: pressed.status, one, sent, forgot, where, readable, raw, tables, rawRestart, controlExport }));
    // re-pinned (DESIGN-FORGET-FENCE-1216.md ADDENDUM 2 items 1 and 4, MAIN-RULING :34511): the owner's chat, card record, export and search are not rewritten, so a card
    // word is where the ordinary message's word is (the control: chat, export, search) plus the card's own record; the open question's typed
    // part is in its record only. No record's next prompt (engine input) holds it
    const kept = { chat: true, card: false, record: true, export: [200, true], search: [200, true], next: false };
    expect([controlSeen.chat, controlSeen.export, controlSeen.search]).toEqual([kept.chat, kept.export, kept.search]);
    expect({ pressed: pressed.status, one, sent, forgot, where, readable }).toEqual({ pressed: 200, one: [202, true], sent: 202, forgot: [200, 200, 200, 200, 200, 200],
      where: { Wrenmoor: kept, Hollinby: kept, Fennick: { chat: false, card: false, record: true, export: [200, false], search: [200, false], next: false } }, readable: ["answer", false] });
    // at the stop a card word is only in the chat's own tables and the Forget job's 1.0.24 copy (memory_source_versions); after a restart it is
    // in no file but the chat database (no memory file, no other copy)
    for (const word of words) expect([word, tables[word]]).toEqual([word, (tables[word] as string[]).filter(table => ["messages", "approval_records", "memory_source_versions"].includes(table))]);
    for (const word of words) expect([word, Object.keys(rawRestart[word] as object).filter(file => !/^messages\.db(-wal)?$/.test(file))]).toEqual([word, []]);
    // and after the restart's purge of the 1.0.24 copy, inside the chat database only the chat lines and the card's record hold it
    for (const word of words) expect([word, (tablesRestart[word] as string[]).filter(table => !["messages", "approval_records"].includes(table))]).toEqual([word, []]);
  }, 240_000);

  // ruling 5: the data folder the released 1.0.25 wrote (card press queued while signed out, sent again after the sign-in: the JSON layout
  // with escaped line breaks and tabs), opened by this build. ADDENDUM 2 items 1 and 4 (:34511, :36155): the owner's chat, export and stored
  // answer survive verbatim. The engine-bound next prompt, exposed card and every other memory copy lose the word.
  it.skipIf(!FIXTURE_1025)("ruling 5: Forget finds the words of the JSON lines the released 1.0.25 wrote (fixture-1025)", async () => {
    const own = new Set(["config.json"]);
    const unpacked = mkdtempSync(join(tmpdir(), "fixture-1025-"));
    execFileSync("tar", ["-xzf", FIXTURE_1025!, "-C", unpacked]);
    const folder = join(unpacked, readdirSync(unpacked).find(name => name.startsWith("murage-verify-data-"))!);
    await fixture.stop();
    // this server's own files stay (its config and the verification harness's dot files); the rest is the 1.0.25 folder's
    const kept = (entry: string) => own.has(entry) || entry.startsWith(".") || entry === "ask";
    for (const entry of readdirSync(fixture.info.dataDir)) if (!kept(entry)) rmSync(join(fixture.info.dataDir, entry), { recursive: true, force: true });
    for (const entry of readdirSync(folder)) if (!kept(entry)) cpSync(join(folder, entry), join(fixture.info.dataDir, entry), { recursive: true, force: true });
    rmSync(unpacked, { recursive: true, force: true });
    try { await fixture.restart(); } catch (error) {
      const log = /see (\S+\.log)/.exec(String(error))?.[1];
      console.info("RULINGS-1025-BOOT", log && existsSync(log) ? readFileSync(log, "utf8").split("\n").slice(-60).join("\n") : String(error));
      throw error;
    }
    await authorize();
    const bots = (await api("GET", "/api/bots?messages=0")).body.bots as Array<{ id: string; name: string; threadId: string }>;
    const names = { start: "Willowmere", middle: "Brackenhal", tab: "Thistlecombe", quote: "Quillanby" } as const;
    const steps: Record<string, unknown> = { bots: bots.filter(bot => bot.name.startsWith("Card ")).length };
    // the chat of each card press (each bot was then given a new chat, its current one): found by its old line
    const chatOf: Record<string, string> = {}, idOf: Record<string, string> = {};
    const handle = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true });
    try {
      for (const [label, word] of Object.entries(names)) {
        const row = handle.prepare("SELECT id, thread_id FROM messages WHERE text LIKE 'Answers (JSON):%' AND text LIKE ? LIMIT 1").get(`%${word}%`) as { id: string; thread_id: string } | undefined;
        if (row) { chatOf[label] = row.thread_id; idOf[label] = row.id; }
      }
    }
    finally { handle.close(); }
    const oldLines: Record<string, string | undefined> = {};
    for (const [label, word] of Object.entries(names)) oldLines[label] = (await ownerLines(chatOf[label]!)).find(line => line.startsWith("Answers (JSON):\n") && line.includes(word));
    const savedAnswers = (threadId: string) => recordAnswers(threadId).map(raw => {
      const { nextPrompt, ...ownerAnswer } = JSON.parse(raw) as Record<string, unknown>;
      return { nextPrompt, ownerAnswer };
    });
    const before = Object.fromEntries(Object.keys(names).map(label => [label, savedAnswers(chatOf[label]!).map(answer => answer.ownerAnswer)]));
    steps.oldLines = Object.fromEntries(Object.entries(oldLines).map(([label, line]) => [label, Boolean(line)]));
    steps.forgot = [];
    // the same words as ordinary messages, each with its own name (the fixture's control bots): the bar for what Forget leaves
    const controls = { start: "Willford", middle: "Bracford", tab: "Thisford", quote: "Quilford" } as const;
    for (const word of [...Object.values(names), ...Object.values(controls)]) (steps.forgot as number[]).push((await forget(word)).status);
    const where: Record<string, unknown> = {};
    for (const [label, word] of Object.entries(names)) {
      const bot = { threadId: chatOf[label]! };
      const exported = await fetch(`${fixture.info.url}/api/threads/${bot.threadId}/export?format=json`, { headers });
      const lines = await ownerLines(bot.threadId);
      const answers = savedAnswers(bot.threadId);
      where[label] = {
        chat: lines.includes(oldLines[label]!),
        json: lines.filter(line => line.startsWith("Answers (JSON):\n")).every(line => { try { JSON.parse(line.slice(16)); return true; } catch { return false; } }),
        card: JSON.stringify((await messages(bot.threadId)).filter(m => m.card)).includes(word),
        record: JSON.stringify(answers.map(answer => answer.ownerAnswer)) === JSON.stringify(before[label]) && JSON.stringify(before[label]).includes(word),
        next: answers.some(answer => String(answer.nextPrompt ?? "").includes(word)), export: [exported.status, (await exported.text()).includes(word)],
      };
    }
    steps.where = where;
    await fixture.stop();
    const recorded = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true });
    try {
      const read = recorded.prepare("SELECT 1 FROM transcript_index_state WHERE name=?");
      expect(Object.keys(names).filter(label => !read.get(`forget_ref:${chatOf[label]}\u0001message\u0001${idOf[label]}`)),
        "every old answer is fenced by its stored line id").toEqual([]);
    } finally { recorded.close(); }
    // At the stop the legacy store may still hold its copy. The restart must leave only the two chat tables.
    const stopTables = Object.fromEntries(Object.entries(names).map(([label, word]) => [label, { card: tablesWith(word), control: tablesWith(controls[label as keyof typeof controls]) }]));
    steps.tables = Object.fromEntries(Object.entries(stopTables).map(([label, { card, control }]) => [label, card.filter(table => !control.includes(table))]));
    console.info("RULINGS-1025-STOP", JSON.stringify(stopTables));
    await fixture.restart(); await authorize();
    await fixture.stop();
    steps.reopened = Object.fromEntries(Object.entries(names).map(([label, word]) => [label, tablesWith(word).sort()]));
    steps.raw = Object.fromEntries(Object.entries(names).map(([label, word]) => [label, Object.keys(rawCount(fixture.info.dataDir, word))]));
    await fixture.restart(); await authorize();
    console.info("RULINGS-1025", JSON.stringify(steps));
    const clean = { chat: true, json: true, card: false, record: true, next: false, export: [200, true] };
    const allowed = (places: string[]) => Object.fromEntries(Object.keys(names).map(label => [label, places]));
    expect(steps).toEqual({ bots: 4, oldLines: { start: true, middle: true, tab: true, quote: true }, forgot: [200, 200, 200, 200, 200, 200, 200, 200],
      where: { start: clean, middle: clean, tab: clean, quote: clean }, tables: allowed(["approval_records"]),
      reopened: allowed(["approval_records", "messages"]), raw: allowed(["messages.db"]) });
  }, 240_000);

  it("answerparts7 R1: Forget between typed parts masks the line and preserves the signed action", async () => {
    const word = "Brackenmoor";
    const bot = await asking("Forget the question", { questions: [
      { question: `Who handles ${word}?`, header: word, options: [{ label: word, description: `the ${word} office` }, { label: "Nobody" }], allowOther: true },
      ask("When should it call?", ["Today"])] } as never);
    const steps: Record<string, unknown> = {};
    steps.one = reply(await say(bot, word, "rulings-qforget-one-fixture"));
    await settle(bot);
    const beforeForget = storedWith(bot.threadId, word);
    steps.storedBefore = beforeForget.places;
    steps.forgot = (await forget(word)).status;
    const afterForget = storedWith(bot.threadId, word);
    steps.stored = afterForget.places;
    steps.sameAction = afterForget.signed && JSON.stringify(afterForget.actions) === JSON.stringify(beforeForget.actions);
    const before = dump(bot.threadId).length;
    // the refused answer is a word no engine header holds (the clock line names the weekday, bot-shapes.ts:411; MAIN-RULING :36155 (5))
    steps.two = (await say(bot, "Marrowdale", "rulings-qforget-two-fixture")).status;
    await settle(bot);
    await new Promise(resolve => setTimeout(resolve, 2_000));
    const got = dump(bot.threadId).slice(before).map(row => `${row.text}\n${row.system ?? ""}`);
    // CORRECTED (MAIN-RULING 19:55Z, joint fence table row 22, Astra High "question answers bypass the permanent hold"; was: the answer runs
    // as '"Who handles [forgotten]?": [forgotten]\n"When should it call?": Friday'): the answer the Forget rewrote is a rewritten instruction,
    // so it never starts: no engine turn carries it, masked or not, nor its clean suffix; the signed card and action stay as they were
    steps.started = got.some(text => text.includes("[forgotten]") || text.includes("Marrowdale"));
    steps.word = got.some(text => text.includes(word));
    steps.storedAfter = storedWith(bot.threadId, word).places;
    steps.rows = recordAnswers(bot.threadId).length;
    console.info("RULINGS-QFORGET", JSON.stringify({ ...steps, got: got.map(text => text.slice(-300)) }));
    // CORRECTED (fenceg2): the stored "answer" place keeps the owner's given parts after the Forget, as the card's answers do: the Forget
    // records the question's line and scrubs only the next prompt (message-db.ts forgetSpansInMessages, "never rewrite owner rows" since
    // 9b79240d3f2). The earlier expectation (no "answer" right after the Forget) fails the same way on base 9ff438e691; it went away on base
    // only once the rewritten answer ran and replaced the record, which this row forbids. The parts never start (started: false)
    expect(steps).toEqual({ one: [202, true], storedBefore: ["card", "evidence", "presented_action", "answer"], forgot: 200,
      stored: ["card", "evidence", "presented_action", "answer"], sameAction: true, two: 409, started: false, word: false,
      storedAfter: ["card", "evidence", "presented_action", "answer"], rows: 1 });
  }, 120_000);

  // fenceg2 row 22: the refused answer tells the owner "Write a new message if you still want it"; that new message is an ordinary send.
  // The question whose stored parts the Forget rewrote is closed with the refusal (expired, its card and parts as they were), so the owner's
  // next line is not read as its answer and refused again; it runs once, clean, and no turn ever carries the stored parts or their suffix.
  it("answerparts7 R1-NEXT: after the refused answer the owner's new message runs as an ordinary send", async () => {
    const word = "Quillmarsh";
    const bot = await asking("Forget the question next", { questions: [
      { question: `Who handles ${word}?`, header: word, options: [{ label: word, description: `the ${word} office` }, { label: "Nobody" }], allowOther: true },
      ask("When should it call?", ["Today"])] } as never);
    const steps: Record<string, unknown> = {};
    steps.one = reply(await say(bot, word, "rulings-qnext-one-fixture"));
    await settle(bot);
    steps.forgot = (await forget(word)).status;
    const before = dump(bot.threadId).length;
    // the refused answer is a word no engine header holds: "Friday" matched the clock line "It is now Friday, ..." (bot-shapes.ts:411)
    // on every Friday, so the row was red on Fridays only (q1026-t23triage-r4 REPORT row 2, MAIN-RULING :36155 (5)); the checks are unchanged
    steps.two = (await say(bot, "Marrowdale", "rulings-qnext-two-fixture")).status;
    steps.states = questionStates(bot.threadId);
    steps.three = (await say(bot, "Please call the Tuesday office", "rulings-qnext-three-fixture")).status;
    const got = await nextTurn(bot, before);
    steps.ran = got.filter(text => text.includes("Please call the Tuesday office")).length;
    steps.answerRan = got.some(text => text.includes("[forgotten]") || text.includes("Marrowdale") || text.includes("When should it call?\": "));
    steps.word = got.some(text => text.includes(word));
    steps.rows = recordAnswers(bot.threadId).length;
    console.info("RULINGS-QNEXT", JSON.stringify({ ...steps, got: got.map(text => text.slice(-300)) }));
    expect(steps).toEqual({ one: [202, true], forgot: 200, two: 409, states: ["expired"], three: 202, ran: 1, answerRan: false, word: false, rows: 1 });
  }, 120_000);

  it("answerparts8 W1: retry after Forget uses the stored next prompt", async () => {
    const word = "Alderwick";
    const bot = await asking("Retry the first part", { questions: [
      ask("Which office?", [word]), ask("Which branch?", [word, "Elsewhere"])] });
    expect(reply(await say(bot, "1", "first-part-retry"))).toEqual([202, true]);
    await settle(bot);
    expect((await forget(word)).status).toBe(200);
    const before = dump(bot.threadId).length;
    expect(reply(await say(bot, "1", "first-part-retry"))).toEqual([202, true]);
    // re-pinned (DESIGN-FORGET-FENCE-1216.md ADDENDUM 2 items 1 and 4, MAIN-RULING :34511; the same flow as answerparts7 R1 above): the Forget expired the question, so the next
    // part is refused and never runs; the owner's next line runs as an ordinary send and no engine input carries the word or the answer
    const steps = { two: (await say(bot, "Elsewhere", "after-first-part-retry")).status, states: questionStates(bot.threadId),
      three: (await say(bot, "Please carry on with the offices", "after-first-part-next")).status };
    const got = await nextTurn(bot, before);
    expect({ ...steps, word: got.join("\n").includes(word), answerRan: got.some(text => text.includes('"Which office?": ')) })
      .toEqual({ two: 409, states: ["expired"], three: 202, word: false, answerRan: false });
    expect(JSON.stringify({ got, next: recordAnswers(bot.threadId).map(answer => JSON.parse(answer).nextPrompt ?? null) })).not.toContain(word);
  }, 120_000);

  it("answerparts8 W2: delayed retry after another device settled and Forget consumes the original press", async () => {
    const word = "Birchwick";
    const bot = await asking("Retry after settlement", { questions: [
      ask("Which office?", [word]), ask("Which branch?", ["Elsewhere"])] });
    expect(reply(await say(bot, word, "delayed-first-part"))).toEqual([202, true]);
    await settle(bot);
    const phone = { "x-test-bare-loopback": "1", "x-murage-companion": "1", "x-murage-companion-token": "c".repeat(64) };
    const beforeFinal = dump(bot.threadId).length;
    expect((await say(bot, "Elsewhere", "second-device-part", phone)).status).toBe(202);
    await nextTurn(bot, beforeFinal);
    expect(questionStates(bot.threadId)).toEqual(["answered"]);
    expect((await forget(word)).status).toBe(200);
    const before = dump(bot.threadId).length;
    const replay = await say(bot, word, "delayed-first-part");
    const got = replay.body.questionAnswered === true ? dump(bot.threadId).slice(before) : await nextTurn(bot, before);
    // re-pinned (DESIGN-FORGET-FENCE-1216.md ADDENDUM 2 items 1 and 4, MAIN-RULING :34511): the owner's chat line and the card record keep the word; the engine input (this
    // turn, the record's next prompt) never does
    expect(JSON.stringify({ got, next: recordAnswers(bot.threadId).map(answer => JSON.parse(answer).nextPrompt ?? null) })).not.toContain(word);
    expect([reply(replay), got]).toEqual([[202, true], []]);
  }, 120_000);

  it("answerparts8 W3: a press masks the joined selections and Other after Forget", async () => {
    const phrase = "North, South", other = "Cedarbrook";
    const directions = { ...ask("Which routes?", ["North", "South"]), multiSelect: true };
    const bot = await asking("Choose delivery directions", { questions: [directions] });
    await settle(bot);
    expect((await forget(phrase)).status).toBe(200);
    expect((await forget(other)).status).toBe(200);
    const before = dump(bot.threadId).length;
    const pressed = await press(bot.threadId, 1, ids => [{ id: ids[0], selected: ["North", "South"], other }]);
    expect(pressed.status).toBe(200);
    const got = await nextTurn(bot, before);
    const { card } = await cardOf(bot.threadId, 1);
    const records = recordAnswers(bot.threadId).map(answer => JSON.parse(answer));
    const copies = JSON.stringify({ got, records, cardAnswers: card.answers });
    expect(copies).not.toContain(phrase);
    expect(copies).not.toContain(other);
    expect(pressed.body.text).toBe("[forgotten]; [forgotten]");
    expect(got.some(text => text.endsWith("[forgotten]; [forgotten]"))).toBe(true);
    const masked = [{ id: card.questions[0].id, selected: [], other: "[forgotten]; [forgotten]" }];
    expect(records).toEqual([{ behavior: "answer", message: "[forgotten]; [forgotten]", answers: masked }]);
    expect(card.answers).toEqual(masked);
  }, 120_000);

  it("Forget masks a held question answer and its replacement before Send again", async () => {
    const word = "Ivymoor";
    const bot = await asking("Queued question", { questions: [ask("Which route?", [word])] }, "waits");
    const queued = await press(bot.threadId, 1, ids => [{ id: ids[0], selected: [word] }]);
    expect([queued.status, queued.body.queued]).toEqual([200, true]);
    const { card } = await cardOf(bot.threadId, 1);
    const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { timeout: 5000 });
    try {
      const sends = new SendStore(() => db);
      const hold = (id: string) => {
        const row = sends.bySendId(bot.threadId, id)!;
        sends.settle(row.seq, "refused", undefined, "refused");
        const receipt = sends.attemptFor(row)!;
        sends.attempts()!.flushEffects(bot.threadId, sends.bindingFor(row)!.generation, () => {});
        return receipt;
      };
      const again = (receipt: ReturnType<typeof hold>, replacementSendId: string) =>
        api("POST", `/api/bots/${bot.id}/send-actions`, { contract: 1, kind: "resend", actionId: replacementSendId,
          threadId: bot.threadId, sendId: receipt.sendId, attemptId: receipt.attemptId, receiptRevision: receipt.revision,
          bindingEpoch: receipt.bindingEpoch, replacementSendId, confirmDuplicate: false });
      expect((await again(hold(card.sendId), "first-question-replacement")).status).toBe(202);
      const held = hold("first-question-replacement");
      const queuedText = () => db.prepare("SELECT text, prompt FROM owner_sends WHERE thread_id=? AND send_id IN (?,?)")
        .all(bot.threadId, card.sendId, held.sendId);
      expect(queuedText()).toEqual([expect.objectContaining({ text: word }), expect.objectContaining({ text: word })]);
      await settle(bot);
      const kept = (answers: string[]) => answers.map(answer => { const { nextPrompt: _next, ...rest } = JSON.parse(answer); return rest; });
      const recordBefore = recordAnswers(bot.threadId);
      expect((await forget(word)).status).toBe(200);
      const before = dump(bot.threadId).length;
      // re-pinned (DESIGN-FORGET-FENCE-1216 ADDENDUM 3 item 4: Send again holds on owner_sends + its receipt; send-store.ts:1022, MAIN-RULING
      // :36155 (5); was: the masked replacement runs, 202): the Send again of a row the Forget holds is refused with the Forget's code, nothing
      // is queued and no engine turn starts. The waiting rows and the record's next prompt (engine input) stay as strict as before; the
      // record's other fields are the owner's and are not rewritten (ADDENDUM 2 item 1)
      const refused = await again(held, "second-question-replacement");
      expect([refused.status, refused.body.code]).toEqual([409, "forget_held"]);
      await settle(bot);
      await new Promise(resolve => setTimeout(resolve, 2_000));
      const got = dump(bot.threadId).slice(before).map(row => `${row.text}\n${row.system ?? ""}`);
      const next = recordAnswers(bot.threadId).map(answer => JSON.parse(answer).nextPrompt ?? null);
      expect(JSON.stringify({ got, queued: queuedText(), next })).not.toContain(word);
      expect(got).toEqual([]);
      expect((db.prepare("SELECT COUNT(*) AS n FROM owner_sends WHERE thread_id=? AND send_id=?").get(bot.threadId, "second-question-replacement") as { n: number }).n).toBe(0);
      expect(kept(recordAnswers(bot.threadId))).toEqual(kept(recordBefore));
      // the refused Send again leaves the held row held: still refused, never dispatched, its durable Forget ref kept
      const after = sends.bySendId(bot.threadId, held.sendId)!;
      expect([after.status, after.dispatched, forgetHeld(db, after)]).toEqual(["refused", false, true]);
    } finally { db.close(); }
  }, 120_000);

  // the late press: Stop expires the card, the name is forgotten, then the card is answered as a message, each choice by its place
  // (o.<question>.<choice>, as the desktop card posts it), never by its old label: the press still counts as that choice
  it("answerparts8 W4: a late press masks the original option in the line and answer copies", async () => {
    const word = "Pine", prefix = "A".repeat(195);
    const bot = await asking("Forget the late question", { questions: [
      { question: `Which office near ${word}?`, options: [{ label: `${prefix} ${word}` }, { label: "Elsewhere" }], allowOther: false },
      ask("When should it call?", ["Today"])] } as never);
    const steps: Record<string, unknown> = {};
    steps.stop = (await api("POST", `/api/bots/${bot.id}/interrupt`, {})).status;
    await expect.poll(async () => (await messages(bot.threadId)).find(message => message.card?.answerAsSend)?.card?.expired, { timeout: 15_000 }).toBe(true);
    await expect.poll(() => busy(bot.id), { timeout: 20_000 }).toBe(false);
    const beforeForget = storedWith(bot.threadId, word);
    steps.forgot = (await forget(word)).status;
    const afterForget = storedWith(bot.threadId, word);
    steps.stored = afterForget.places;
    steps.sameAction = afterForget.signed && JSON.stringify(afterForget.actions) === JSON.stringify(beforeForget.actions);
    const card = (await messages(bot.threadId)).find(message => message.card?.answerAsSend)!;
    const before = dump(bot.threadId).length;
    const late = await api("POST", `/api/threads/${bot.threadId}/respond`, { requestHandle: `q.${card.id}`, action: "answer", sentAsMessage: true,
      answers: [{ questionHandle: "q.0", optionHandles: ["o.0.0"] }, { questionHandle: "q.1", optionHandles: ["o.1.0"] }] });
    const line = `"Which office near [forgotten]?": ${prefix} [forgotten]\n"When should it call?": Today`;
    steps.late = [late.status, late.body.outcome ?? late.body.error ?? null, late.body.text ?? null];
    const got = late.status === 200 ? await nextTurn(bot, before) : [];
    steps.gotLine = got.some(text => text.includes(line));
    steps.word = got.some(text => text.includes(word));
    steps.chat = (await ownerLines(bot.threadId)).at(-1);
    steps.storedAfter = storedWith(bot.threadId, word).places;
    steps.cardAnswer = JSON.stringify((await cardOf(bot.threadId, 2)).card.answers).includes(word);
    console.info("RULINGS-QFORGET-LATE", JSON.stringify({ ...steps, got: got.map(text => text.slice(-300)) }));
    expect(steps).toEqual({ stop: 200, forgot: 200, stored: ["card", "evidence", "presented_action"], sameAction: true,
      late: [200, "sent-as-message", line], gotLine: true, word: false, chat: line, storedAfter: ["card", "evidence", "presented_action"], cardAnswer: false });
  }, 120_000);

  it("H125: Forget reads line starts in an existing 1.0.25 JSON answer", async () => {
    const bot = await plainBot("Legacy answer");
    const word = "Tamarind";
    const text = ANSWERS_JSON_PREFIX + JSON.stringify([["Which label?", `First line\n${word} at line start`]]);
    const response = await say(bot, text, "legacy-answer-fixture");
    expect(response.status).toBe(202);
    await expect.poll(() => busy(bot.id), { timeout: 20_000 }).toBe(false);
    expect((await forget(word)).status).toBe(200);
    const line = (await ownerLines(bot.threadId))[0]!;
    expect(line.startsWith(ANSWERS_JSON_PREFIX)).toBe(true);
    // DESIGN-FORGET-FENCE-1216 ADDENDUM 2 item 1 / ADDENDUM 3 item 5: a Forget no longer rewrites the owner's line; that the word at the
    // line start is found and kept out of engine input is witnessed through a restart in forgetfence-h125-1026-api.test.ts
    expect(JSON.parse(line.slice(ANSWERS_JSON_PREFIX.length))).toEqual([["Which label?", `First line\n${word} at line start`]]);
    // re-pinned (DESIGN-FORGET-FENCE-1216.md ADDENDUM 2 item 1, MAIN-RULING :34511): the owner's chat line is not rewritten; the line is still found by the Forget
    // (recorded by id and kept out of engine input: the H125 fence form below)
    expect(line).toBe(text);
  }, 60_000);

  // H125 in the fence form (MAIN-RULING :34189/:34194): the Forget records a 1.0.25 JSON answer line by id (forget-refs.ts), and the next
  // engine turn carries neither the word nor the line. Only what both readings of :34194 (2) need: whether the chat line itself is rewritten
  // is logged (chat), never asserted
  it("H125 fence form: Forget records a 1.0.25 JSON answer line by id and the next engine turn carries no word of it", async () => {
    const bot = await plainBot("Legacy answer fence");
    const word = "Quillacre", control = "Lanternfield";
    expect((await say(bot, `Remember ${control} too`, "legacy-answer-fence-control")).status).toBe(202);
    await expect.poll(() => busy(bot.id), { timeout: 20_000 }).toBe(false);
    const text = ANSWERS_JSON_PREFIX + JSON.stringify([["Which label?", "Nobody"], ["Which door?", `First line\n${word} at line start`]]);
    expect((await say(bot, text, "legacy-answer-fence-fixture")).status).toBe(202);
    await expect.poll(() => busy(bot.id), { timeout: 20_000 }).toBe(false);
    const line = (await messages(bot.threadId)).find(message => message.role === "user" && message.text === text)!;
    const forgot = (await forget(word)).status;
    const handle = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true });
    let recorded: boolean;
    try { recorded = Boolean(handle.prepare("SELECT 1 FROM transcript_index_state WHERE name=?").get(`forget_ref:${bot.threadId}\u0001message\u0001${line.id}`)); } finally { handle.close(); }
    // another connection takes the bot: its first turn reads the chat so far, so the history reader is on the path
    expect((await api("PATCH", `/api/bots/${bot.id}`, { modelSelection: { instanceId: "waits", model: "ask-1" } })).status).toBe(200);
    const before = dump(bot.threadId).length;
    expect((await say(bot, "Carry on please", "legacy-answer-fence-next")).status).toBe(202);
    await nextTurn(bot, before);
    // the whole engine input: each turn's system block as well as its message text
    const got = dump(bot.threadId).slice(before).map(row => `${row.system ?? ""}\n${row.text}`).join("\n");
    const steps = { forgot, recorded, history: got.includes(control), word: got.includes(word), line: ["Which label?", "Which door?"].some(question => got.includes(question)) };
    console.info("RULINGS-H125-FENCE", JSON.stringify({ ...steps, chat: (await ownerLines(bot.threadId)).includes(text), got: got.slice(-400) }));
    expect(steps).toEqual({ forgot: 200, recorded: true, history: true, word: false, line: false });
  }, 60_000);

  // H125 bot memory (MAIN-RULING :34511 "Forget MUST still remove the word from memory: ... kept-source payloads"): the saved copy of a
  // said line (memory_source_versions) loses the word in the Forget itself, also when the line is a 1.0.25 JSON answer whose word comes
  // right after an escaped line break (Astra r8 pass 2 High, forget-words-places.ts forgetInSourcePayloads). Right after the Forget and
  // again after the start, no table but the chat's own lines and no file outside messages.db holds the word. Whether the chat line itself
  // is rewritten is not asserted here (:34194 (2)).
  // Rows (Astra r9 High): the forgotten phrase may itself hold a character the JSON escapes (a quote, a backslash).
  it.each([
    ["a word right after a line break", "Marrowgate", "Marrowgate", "First line\nMarrowgate at line start"],
    ["a phrase that holds quotes", "Quillhaven", 'Project "Quillhaven"', 'Call Project "Quillhaven" first'],
    ["a phrase that holds a backslash", "Fernhollow", "CORP\\Fernhollow", "Sign in as CORP\\Fernhollow today"],
  ] as const)("H125 bot memory (%s): the saved copy of a 1.0.25 JSON answer line loses the word in the Forget and stays clean after the next start", async (_row, word, phrase, answer) => {
    const bot = await plainBot("Legacy answer memory");
    const text = ANSWERS_JSON_PREFIX + JSON.stringify([["Which label?", "Nobody"], ["Which door?", answer]]);
    expect((await say(bot, text, "legacy-answer-memory-fixture")).status).toBe(202);
    await expect.poll(() => busy(bot.id), { timeout: 20_000 }).toBe(false);
    const copies = () => {
      const handle = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true });
      try { return (handle.prepare("SELECT count(*) AS n FROM memory_source_versions WHERE instr(payload, ?) > 0").get(word) as { n: number }).n; } finally { handle.close(); }
    };
    const captured = await expect.poll(copies, { timeout: 20_000 }).toBeGreaterThan(0).then(() => true, () => false);
    const forgot = await forget(phrase);
    const kept = copies();
    const live = { tables: tablesWith(word).filter(name => name !== "messages"), files: Object.keys(rawCount(fixture.info.dataDir, word)).filter(file => !/^messages\.db(-wal|-shm)?$/.test(file)) };
    await fixture.stop();
    await fixture.restart(); await authorize();
    await fixture.stop();
    const tables = tablesWith(word).filter(name => name !== "messages");
    const files = Object.keys(rawCount(fixture.info.dataDir, word)).filter(file => !/^messages\.db(-wal|-shm)?$/.test(file));
    await fixture.restart(); await authorize();
    const said = JSON.stringify(forgot.body).includes("legacy-copy");
    console.info("RULINGS-H125-MEMORY", JSON.stringify({ captured, forgot: forgot.status, kept, said, live, tables, files, body: forgot.body }));
    expect({ captured, forgot: forgot.status }, "setup: the line was saved before the Forget").toEqual({ captured: true, forgot: 200 });
    // `said` is logged, not asserted: the owner door answers "legacy-copy" while the rest of the 1.0.24 copy waits for its start purge
    // (memcore/door.ts pendingOf, legacy-v14.ts legacyCopyPending), not because this word is left; it over-says, never under-says
    expect({ kept, live, tables, files }).toEqual({ kept: 0, live: { tables: [], files: [] }, tables: [], files: [] });
  }, 120_000);

  // H125 bot memory, the line saved again after the Forget (landforget FIXR 20:16:09Z, "different-hash re-save scrub-pass.ts:106-118 ->
  // capture.ts:140"): the Forget's fill gives the saved copy a new hash (writeVersionPayload), so the owner's reaction (POST .../reactions ->
  // message-db updateMessage -> captureMessage -> captureSource) reads the chat line, which still holds the word (ADDENDUM 2), as changed
  // words. It must not write a new saved copy that holds the word.
  it.each([
    ["a plain line", "Saltmarrow", "Remember Saltmarrow is the gate code"],
    ["a 1.0.25 JSON answer line", "Brindlecove", ANSWERS_JSON_PREFIX + JSON.stringify([["Which label?", "Nobody"], ["Which door?", "First line\nBrindlecove at line start"]])],
  ] as const)("H125 bot memory (%s): a reaction after the Forget saves no copy that holds the word", async (_row, word, text) => {
    const bot = await plainBot("Memory re-save");
    expect((await say(bot, text, `memory-resave-${word}`)).status).toBe(202);
    await expect.poll(() => busy(bot.id), { timeout: 20_000 }).toBe(false);
    const copies = () => {
      const handle = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true });
      try { return (handle.prepare("SELECT count(*) AS n FROM memory_source_versions WHERE instr(payload, ?) > 0").get(word) as { n: number }).n; } finally { handle.close(); }
    };
    const captured = await expect.poll(copies, { timeout: 20_000 }).toBeGreaterThan(0).then(() => true, () => false);
    const forgot = await forget(word);
    const kept = copies();
    const line = (await messages(bot.threadId)).find(message => message.role === "user" && String(message.text ?? "").includes(word));
    const reacted = line ? await api("POST", `/api/threads/${bot.threadId}/messages/${line.id}/reactions`, { emoji: "👍" }) : { status: 0, body: {} };
    const resaved = copies();
    console.info("RULINGS-H125-RESAVE", JSON.stringify({ captured, forgot: forgot.status, kept, reacted: reacted.status, resaved }));
    expect({ captured, forgot: forgot.status, kept, reacted: reacted.status, line: Boolean(line) }, "setup: saved, forgotten, the chat line kept, the reaction accepted")
      .toEqual({ captured: true, forgot: 200, kept: 0, reacted: 200, line: true });
    expect(resaved, "no saved copy holds the word after the re-save").toBe(0);
  }, 120_000);

  // The same through a bot's answer of two pieces: the turn's saved copy joins its pieces (capture.ts wholeTurnText), and the Forget records
  // only the piece that holds the word (capture.ts:371 leaves out a recorded line on a later save), so a reaction to the closing piece,
  // which does not hold the word, must not save the earlier piece's word again.
  it("H125 bot memory (a bot answer of two pieces): a reaction to its closing piece after the Forget saves no copy that holds the word", async () => {
    const word = "Gullreach";
    const bot = await plainBot("Memory re-save pieces");
    writeFileSync(join(askDir(), "reply-pieces.json"), JSON.stringify([`The gate code is ${word}, noted.`, "Anything else?"]));
    expect((await say(bot, "What did I tell you?", "memory-resave-pieces")).status).toBe(202);
    await expect.poll(() => busy(bot.id), { timeout: 20_000 }).toBe(false);
    const copies = () => {
      const handle = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true });
      try { return (handle.prepare("SELECT count(*) AS n FROM memory_source_versions WHERE instr(payload, ?) > 0").get(word) as { n: number }).n; } finally { handle.close(); }
    };
    const captured = await expect.poll(copies, { timeout: 20_000 }).toBeGreaterThan(0).then(() => true, () => false);
    const said = [`The gate code is ${word}, noted.`, "Anything else?"];
    const pieces = (await messages(bot.threadId)).filter(message => message.role === "bot" && message.kind === "text" && said.includes(String(message.text ?? "")));
    const forgot = await forget(word);
    const kept = copies();
    const closing = pieces.find(message => String(message.text ?? "") === "Anything else?");
    const reacted = closing ? await api("POST", `/api/threads/${bot.threadId}/messages/${closing.id}/reactions`, { emoji: "👍" }) : { status: 0, body: {} };
    const resaved = copies();
    /** The closing piece's saved copies: how many, and the newest one's text (the re-save happened, and it kept the closing piece's words). */
    const closingCopy = () => {
      const handle = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true });
      try {
        const rows = handle.prepare("SELECT payload FROM memory_source_versions WHERE source_id=? ORDER BY revision").all(`message:${bot.threadId}:${closing?.id}`) as { payload: string }[];
        return { revisions: rows.length, text: rows.length ? JSON.parse(String(rows.at(-1)!.payload)).text : null };
      } finally { handle.close(); }
    };
    const after = closingCopy();
    console.info("RULINGS-H125-RESAVE-PIECES", JSON.stringify({ captured, pieces: pieces.map(message => message.text), forgot: forgot.status, kept, reacted: reacted.status, resaved, after }));
    expect({ captured, pieces: pieces.length, forgot: forgot.status, kept, reacted: reacted.status }, "setup: two pieces saved, forgotten, the reaction accepted")
      .toEqual({ captured: true, pieces: 2, forgot: 200, kept: 0, reacted: 200 });
    expect(resaved, "no saved copy holds the word after the closing piece is saved again").toBe(0);
    // not by saving nothing or blanking the whole turn: the reaction wrote a new copy, which is the closing piece's own words
    expect(after, "the re-save wrote the closing piece's words").toEqual({ revisions: 2, text: "Anything else?" });
  }, 120_000);

  // H125 in the fence form across a real step back (MAIN-RULING :34194 (2)): this build -> 1.0.25 (685e4130ed, its tree at MURAGE_R25_ROOT
  // or .r25, prepared with memory-downgrade --to 15) -> this build. 1.0.25 itself writes the JSON answer line (its own answersAsMessage, the
  // word right after a line break) after a control line; a second control follows back here. Then the Forget counts that one line and
  // records it by id. The next engine input is checked too, but here it cannot tell: rows 1.0.25 wrote are not replayed to a new engine
  // even with no Forget, so the engine-input exclusion is the test above's. Only what both readings of :34194 (2) need: nothing here
  // asserts whether the chat line itself is rewritten.
  it("H125 fence form after a step back to 1.0.25: the line 1.0.25 wrote is counted and recorded by id", async () => {
    const root = process.env.MURAGE_R25_ROOT || join(SERVER_DIR, "..", ".r25");
    if (!existsSync(join(root, "server", "index.ts")) || !existsSync(join(root, "node_modules"))) throw new Error(`setup: set MURAGE_R25_ROOT to a 1.0.25 (685e4130ed) tree with node_modules (looked at ${root})`);
    const r25mod = await import(pathToFileURL(join(root, "scripts", "control-murage.ts")).href) as typeof import("../scripts/control-murage.ts");
    const r25questions = await import(pathToFileURL(join(root, "shared", "questions.ts")).href) as typeof import("../shared/questions.ts");
    const word = "Tidewick", first = "Lanternfield", after = "Brightwater";
    const old = r25questions.answersAsMessage(CALL.questions.map((question, index) => ({ id: `q${index + 1}`, question: question.question, options: question.options, multiSelect: false, allowOther: true })),
      [{ id: "q1", selected: ["Nobody"] }, { id: "q2", selected: [], other: `Call Friday\n${word} at line start` }]);
    expect(old.startsWith(ANSWERS_JSON_PREFIX) && old.includes(`\\n${word}`)).toBe(true);
    const bot = await plainBot("Legacy answer round trip");
    expect((await say(bot, `Remember ${first} too`, "legacy-trip-first")).status).toBe(202);
    await expect.poll(() => busy(bot.id), { timeout: 20_000 }).toBe(false);
    const own = new Set(["config.json", "whats-new.json"]);
    const carry = (from: string, to: string) => { for (const entry of readdirSync(from, { withFileTypes: true })) if ((entry.isFile() && !own.has(entry.name) && !entry.name.startsWith("terms")) || entry.name === "ask") cpSync(join(from, entry.name), join(to, entry.name), { recursive: true, force: true }); };
    const tip = fixture;
    const r25 = await r25mod.launchVerificationServer(process.env, undefined, { instrumentationSource: instrumentation(join(root, "server")) });
    const trip: Record<string, unknown> = {};
    try {
      await tip.stop();
      await r25.stop();
      carry(tip.info.dataDir, r25.info.dataDir);
      for (const file of ["hold", "live", "release"]) rmSync(join(r25.info.dataDir, "ask", file), { force: true });
      const down = spawnSync(process.execPath, ["--experimental-strip-types", join(SERVER_DIR, "..", "scripts", "installation-recovery.ts"), "memory-downgrade", "--data-dir", r25.info.dataDir, "--to", "15"],
        { encoding: "utf8", env: { ...process.env, NODE_ENV: "test" }, timeout: 30_000 });
      expect(down.status, `setup: step back to 1.0.25\n${down.stdout}\n${down.stderr}`).toBe(0);
      await r25.restart();
      fixture = r25; await authorize();
      // 1.0.25 offers its own verification engine, not this file's fake one (as question-answer-parts-api.test.ts does on 1.0.25)
      trip.r25Engine = (await api("PATCH", `/api/bots/${bot.id}`, { modelSelection: { instanceId: "verification", model: "claude-sonnet-5" } })).status;
      const r25Sent = await say(bot, old, "legacy-trip-fixture");
      trip.r25Sent = r25Sent.status;
      if (r25Sent.status !== 202) console.info("RULINGS-H125-TRIP-R25", JSON.stringify(r25Sent.body));
      await expect.poll(() => busy(bot.id), { timeout: 20_000 }).toBe(false);
      await r25.stop();
      carry(r25.info.dataDir, tip.info.dataDir);
    } finally {
      fixture = tip;
      await r25.close();
      await fixture.restart(); await authorize();
    }
    expect(trip, "setup: 1.0.25 took both lines").toEqual({ r25Engine: 200, r25Sent: 202 });
    const line = (await messages(bot.threadId)).find(message => message.role === "user" && message.text === old);
    expect(line, "setup: the line 1.0.25 wrote is back on this build").toBeTruthy();
    // the control after the fixture line, written back on this build (rows 1.0.25 wrote are not replayed to a new engine here even with no
    // Forget, so this control and the first one are what show the history reader ran)
    expect((await api("PATCH", `/api/bots/${bot.id}`, { modelSelection: { instanceId: "steers", model: "ask-1" } })).status).toBe(200);
    expect((await say(bot, `Remember ${after} as well`, "legacy-trip-after")).status).toBe(202);
    await expect.poll(() => busy(bot.id), { timeout: 20_000 }).toBe(false);
    const forgot = await forget(word);
    const handle = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true });
    let recorded: boolean;
    try { recorded = Boolean(handle.prepare("SELECT 1 FROM transcript_index_state WHERE name=?").get(`forget_ref:${bot.threadId}\u0001message\u0001${line.id}`)); } finally { handle.close(); }
    // another connection takes the bot: its first turn replays the chat so far, so the history reader is on the path
    expect((await api("PATCH", `/api/bots/${bot.id}`, { modelSelection: { instanceId: "waits", model: "ask-1" } })).status).toBe(200);
    const before = dump(bot.threadId).length;
    expect((await say(bot, "Carry on please", "legacy-trip-next")).status).toBe(202);
    await nextTurn(bot, before);
    const input = dump(bot.threadId).slice(before).map(row => `${row.system ?? ""}\n${row.text}`).join("\n");
    const steps = { forgot: [forgot.status, forgot.body.messages, JSON.stringify(forgot.body).includes(word)], recorded,
      history: [input.includes(first), input.includes(after)], word: input.includes(word), line: input.includes("Call Friday") || input.includes("Who should the shop call?") };
    console.info("RULINGS-H125-TRIP", JSON.stringify({ ...steps, input: input.slice(-600) }));
    expect(steps).toEqual({ forgot: [200, 1, false], recorded: true, history: [true, true], word: false, line: false });
  }, 240_000);

  // answerparts6 point 2 (fr-answerparts5r note 1): a pick from the command menu (commandHandle) is never an answer: in a direct chat with
  // an open question that takes the owner's own words it settles nothing and runs as it does in a chat with no question open (the base ran it too)
  it("answerparts6 point 2: a pick from the command menu leaves an open question open and runs as in a chat with none", async () => {
    const rows: Record<string, unknown> = {};
    const commandRan = async (threadId: string, before: number) => {
      const ran = () => dump(threadId).slice(before).some(row => row.text.startsWith("/compact"));
      for (let waited = 0; waited < 20_000 && !ran(); waited += 250) await new Promise(resolve => setTimeout(resolve, 250));
      return ran();
    };
    for (const label of ["open question", "no question"] as const) {
      const bot = label === "open question"
        ? await asking("Pick with a question", { questions: [ask("What should the note say?", ["Nothing"])] } as never, "cmd")
        : { ...(await plainBot("Pick without a question", "cmd")), turnId: "" };
      // both chats have had a turn on the engine (a session), the question's chat the asking turn, the other an ordinary message
      if (label === "no question") { const first = dump(bot.threadId).length; expect((await say(bot, "Hello there", "rulings-pick-hello-fixture")).status).toBe(202); await nextTurn(bot, first); }
      await settle(bot);
      const view = await api("GET", `/api/bots/${bot.id}/engine-commands`);
      const handle = (view.body.commands as { handle: string; label: string }[] | undefined)?.find(command => command.label === "compact")?.handle;
      const before = dump(bot.threadId).length;
      const picked = await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, commandHandle: handle, args: "", sendId: `rulings-pick-${label === "open question" ? "q" : "none"}-fixture` });
      // the fixture engine keeps no session (fake-ask-driver hasSession false): a chat with history refuses /compact as being rebuilt,
      // the command path's own answer (compactNeedsSession), in both chats alike; a 202 would be a command turn the engine gets
      const ran = picked.status === 202 && await commandRan(bot.threadId, before);
      await expect.poll(() => busy(bot.id), { timeout: 20_000 }).toBe(false);
      const card = (await messages(bot.threadId)).find(message => message.card?.answerAsSend)?.card;
      rows[label] = { handle: Boolean(handle), status: picked.status, notice: picked.body.noticeCode ?? null, answered: picked.body.questionAnswered ?? null, ran,
        engine: dump(bot.threadId).slice(before).map(row => row.text.startsWith("/") ? row.text : "(a turn of words)"),
        question: label === "open question" ? [questionStates(bot.threadId), card?.answered ?? null] : null };
      console.info("RULINGS-PICK-BODY", label, JSON.stringify(picked.body).slice(0, 600));
    }
    console.info("RULINGS-PICK", JSON.stringify(rows));
    expect(rows["open question"]).toEqual({ ...(rows["no question"] as object), question: [["open"], null] });
    expect(rows["no question"]).toMatchObject({ handle: true, status: 409, notice: "compactNeedsSession", answered: null, ran: false, engine: [] });
  }, 120_000);

  describe("Forget cannot turn an answer into a bot tag", () => {
    const peers = [{ name: "Atlas" }, { name: "Box ＠Atlas" }];
    const original = "Reach @Atlas_West", masked = "Reach ＠Atlas_[forgotten]";
    beforeAll(async () => {
      for (const peer of peers) await plainBot(peer.name);
      expect(mentionedPeers(original, peers)).toEqual([]);
    });

    it.each(["before", "after"])("keeps the other checkmarks when Pine is forgotten %s a press", async when => {
      const selected = ["Pine", "PINE", "Blue", "@Atlas"];
      const question = { ...ask("Which signs?", selected), multiSelect: true, allowOther: when === "before" };
      const bot = await asking("Choose signs", { questions: [question] });
      await settle(bot);
      if (when === "before") expect((await forget("Pine")).status).toBe(200);
      const before = dump(bot.threadId).length;
      const note = question.allowOther ? { other: "Pine @Atlas" } : {};
      const pressed = await press(bot.threadId, 1, ids => [{ id: ids[0], selected, ...note }]);
      expect(pressed.status).toBe(200);
      await nextTurn(bot, before);
      // re-pinned (DESIGN-FORGET-FENCE-1216.md ADDENDUM 2 item 1, MAIN-RULING :34511): a Forget after the press leaves the owner's card, record and chat line byte-identical
      const shownNow = async () => { const { card } = await cardOf(bot.threadId, 1); return [card.answers, JSON.parse(recordAnswers(bot.threadId)[0]!), (await ownerLines(bot.threadId)).at(-1)]; };
      if (when === "after") {
        const pressedRows = await shownNow();
        expect((await forget("Pine")).status).toBe(200);
        expect(await shownNow()).toEqual(pressedRows);
        expect(JSON.stringify(pressedRows)).toContain("Pine");
        return;
      }
      const { card } = await cardOf(bot.threadId, 1);
      const record = JSON.parse(recordAnswers(bot.threadId)[0]!);
      const answers = [{ id: card.questions[0].id, selected: ["[forgotten]", "[forgotten]", "Blue", "@Atlas"],
        ...(question.allowOther ? { other: "[forgotten] ＠Atlas" } : {}) }];
      expect(card.answers).toEqual(answers);
      expect(record.answers).toEqual(answers);
      const line = "[forgotten], [forgotten], Blue, ＠Atlas" + (question.allowOther ? "; [forgotten] ＠Atlas" : "");
      expect([record.message, (await ownerLines(bot.threadId)).at(-1)]).toEqual([line, line]);
      const shown = (await messages(bot.threadId)).find(message => message.card?.answerAsSend).card;
      expect(shown.answers).toEqual([{ questionHandle: "q.0", optionHandles: ["o.0.2", "o.0.3"] }]);
    }, 120_000);

    it("ESC-ANSWER keeps paths intact in the answer after Forget", async () => {
      const bot = await asking("Choose a folder", { questions: [CALL.questions[0]!] });
      await settle(bot);
      expect((await forget("Andy")).status).toBe(200);
      const before = dump(bot.threadId).length;
      const other = String.raw`${"C:\\Users"}\randy \\share\randy notes\randy.txt {"path":"notes\\randy","text":"hello\nAndy"} users\nAndy`;
      expect((await press(bot.threadId, 1, ids => [{ id: ids[0], selected: [], other }])).status).toBe(200);
      await nextTurn(bot, before);
      expect((await ownerLines(bot.threadId)).at(-1)).toBe(other.replace("Andy", "[forgotten]"));
    }, 120_000);

    it.each([["a pasted folder", String.raw`{"folder":"C:\temp\randy"}`], ["plain words", "Ask Randy first"]])("REACH-ANSWER %s in the first of two answers: after Forget the second answer starts nothing", async (name, first) => {
      const bot = await asking(`Two parts, ${name}`, CALL);
      expect(reply(await say(bot, first, `reach-one-${name.replaceAll(" ", "-")}`))).toEqual([202, true]);
      await settle(bot);
      expect((await forget("Randy")).status).toBe(200);
      const before = dump(bot.threadId).length;
      const second = (await say(bot, "Marrowdale", `reach-two-${name.replaceAll(" ", "-")}`)).status;
      const next = (await say(bot, "Please count the boxes", `reach-next-${name.replaceAll(" ", "-")}`)).status;
      const got = (await nextTurn(bot, before)).join("\n");
      expect({ second, next, ran: got.includes("Please count the boxes"), word: /randy/i.test(got), answer: got.includes("Marrowdale") }).toEqual({ second: 409, next: 202, ran: true, word: false, answer: false });
    }, 120_000);

    it("keeps the rest of a pasted answer when Birch is forgotten before the press", async () => {
      const bot = await asking("Choose trees", { questions: [CALL.questions[0]!] });
      await settle(bot);
      expect((await forget("Birch")).status).toBe(200);
      const before = dump(bot.threadId).length;
      expect((await press(bot.threadId, 1, ids => [{ id: ids[0], selected: [], other: '{"trees":"Oak\\nBirch\\nBirchwood"}' }])).status).toBe(200);
      await nextTurn(bot, before);
      expect((await ownerLines(bot.threadId)).at(-1)).toBe('{"trees":"Oak\\n[forgotten]\\nBirchwood"}');
      expect(JSON.stringify(dump(bot.threadId).slice(before))).toContain("Birchwood");
    }, 120_000);

    it.each(["Atlas", "everyone"])("keeps an escaped @%s inert after rewriting queued JSON", async name => {
      const other = `Answers (JSON):\n[["West","\\u0040${name}"]]`;
      const expected = `Answers (JSON):\n[["[forgotten]","＠${name}"]]`;
      const bot = await asking("Queued names", { questions: [CALL.questions[0]!] }, "waits");
      const queued = await press(bot.threadId, 1, ids => [{ id: ids[0], selected: [], other }]);
      expect([queued.status, queued.body.queued, queued.body.text]).toEqual([200, true, other]);
      const { card } = await cardOf(bot.threadId, 1);
      const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { timeout: 5000 });
      try {
        const sends = new SendStore(() => db);
        const row = () => sends.bySendId(bot.threadId, card.sendId)!;
        sends.settle(row().seq, "refused", undefined, "refused");
        await settle(bot);
        sends.queue(row().seq, undefined, other);
        expect([mentionedPeers(row().text, peers), mentionsEveryone(row().text)]).toEqual([[], false]);
        expect((await forget("West")).status).toBe(200);
        const record = JSON.parse(recordAnswers(bot.threadId)[0]!);
        expect([mentionedPeers(row().text, peers), mentionsEveryone(row().text)]).toEqual([[], false]);
        // re-pinned (DESIGN-FORGET-FENCE-1216.md ADDENDUM 2 item 1, MAIN-RULING :34511): the waiting send (engine input) is scrubbed and its prompt cleared; the owner's
        // record and card keep the answer byte-identical
        // held for the owner (HOLD_FORGOTTEN, send-store.ts:467): refused, never dispatched (MAIN-RULING :36155 (5), t23triage-r4 rows 7, 8),
        // and the hold is the durable Forget ref, the only thing that says the row is held (send-store.ts:469-483)
        expect([row().text, row().prompt, row().status, row().dispatched, forgetHeld(db, row())]).toEqual([expected, null, "refused", false, true]);
        expect([record.message, record.answers[0].other, (await cardOf(bot.threadId, 1)).card.answers[0].other]).toEqual(Array(3).fill(other));
      } finally { db.close(); }
    }, 120_000);

    it("masks private words in a pathless attachment note in chat, card and record", async () => {
      const other = 'West <attached-file note="West" />';
      const expected = '[forgotten] <attached-file note="[forgotten]" />';
      const bot = await asking("Inline note", { questions: [CALL.questions[0]!] });
      await settle(bot);
      const before = dump(bot.threadId).length;
      const pressed = await press(bot.threadId, 1, ids => [{ id: ids[0], selected: [], other }]);
      expect(pressed.body.text).toBe(other);
      await nextTurn(bot, before);
      expect((await forget("West")).status).toBe(200);
      const record = JSON.parse(recordAnswers(bot.threadId)[0]!);
      // re-pinned (DESIGN-FORGET-FENCE-1216.md ADDENDUM 2 item 1, MAIN-RULING :34511): chat line, record and card stay as the owner pressed them
      expect(expected).not.toBe(other);
      expect([(await ownerLines(bot.threadId)).at(-1), record.message, record.answers[0].other, (await cardOf(bot.threadId, 1)).card.answers[0].other])
        .toEqual(Array(4).fill(other));
    }, 120_000);

    it("rewrites a queued multipart line and both stored answer copies", async () => {
      const bot = await asking("Queued directions", CALL, "waits");
      const queued = await press(bot.threadId, 2, ids => [
        { id: ids[0], selected: [], other: original }, { id: ids[1], selected: ["Today"] },
      ]);
      expect([queued.status, queued.body.queued]).toEqual([200, true]);
      const { card } = await cardOf(bot.threadId, 2);
      const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { timeout: 5000 });
      try {
        const sends = new SendStore(() => db);
        const row = () => sends.bySendId(bot.threadId, card.sendId)!;
        expect(row().text).toContain(original);
        sends.settle(row().seq, "refused", undefined, "refused");
        await settle(bot);
        sends.queue(row().seq, undefined, row().text);
        expect(row().status).toBe("queued");
        expect((await forget("West")).status).toBe(200);
        const record = JSON.parse(recordAnswers(bot.threadId)[0]!);
        const line = queued.body.text.replace(original, masked);
        expect(mentionedPeers(row().text, peers)).toEqual([]);
        // re-pinned (DESIGN-FORGET-FENCE-1216.md ADDENDUM 2 item 1, MAIN-RULING :34511): the waiting send (engine input) is scrubbed and its prompt cleared; the owner's
        // record and card keep the answer byte-identical
        // held for the owner (HOLD_FORGOTTEN, send-store.ts:467): refused, never dispatched (MAIN-RULING :36155 (5), t23triage-r4 row 10),
        // and the hold is the durable Forget ref (send-store.ts:469-483)
        expect([row().text, row().prompt, row().status, row().dispatched, forgetHeld(db, row()), record.message])
          .toEqual([line, null, "refused", false, true, queued.body.text]);
        expect([record.answers[0].other, (await cardOf(bot.threadId, 2)).card.answers[0].other]).toEqual([original, original]);
      } finally { db.close(); }
    }, 120_000);

    it.each(["before", "after"])("masks a part and next prompt saved %s Forget", async when => {
      const bot = await asking("Saved directions", { questions: [CALL.questions[0]!, ask(original, ["Today"])] });
      if (when === "after") {
        await settle(bot);
        expect((await forget("West")).status).toBe(200);
      }
      expect(reply(await say(bot, original, "saved-directions"))).toEqual([202, true]);
      await settle(bot);
      const record = () => JSON.parse(recordAnswers(bot.threadId)[0]!);
      if (when === "before") {
        expect(record().nextPrompt).toContain(original);
        expect((await forget("West")).status).toBe(200);
      }
      const saved = record();
      // re-pinned (DESIGN-FORGET-FENCE-1216.md ADDENDUM 2 item 1, MAIN-RULING :34511) for a Forget after the save: the owner's record keeps the answer; only its next
      // prompt (engine input) is scrubbed, and the chat line stays as said
      if (when === "before") {
        expect([saved.message, saved.answers[0].other]).toEqual([original, original]);
        expect(saved.nextPrompt).toContain(masked);
        expect(saved.nextPrompt).not.toContain(original);
        expect((await messages(bot.threadId)).map(row => row.text)).toContain(saved.nextPrompt.replace(masked, original));
        return;
      }
      expect([saved.message, saved.answers[0].other]).toEqual([masked, masked]);
      expect(saved.nextPrompt).toContain(masked);
      expect((await messages(bot.threadId)).map(row => row.text)).toContain(saved.nextPrompt);
    }, 120_000);

    it.each([
      ["Other", original, masked],
      ["typed", original, masked],
      ["nested", "West @Box @Atlas", "[forgotten] ＠Box ＠Atlas"],
      ["broadcast", "Mail a@Atlas.test @unknown @everyone_West", "Mail a@Atlas.test @unknown ＠everyone_[forgotten]"],
    ])("masks %s before the engine reads the plain answer", async (kind, other, expected) => {
      const bot = await asking(`Directions ${kind}`, { questions: [CALL.questions[0]!] });
      await settle(bot);
      expect((await forget("West")).status).toBe(200);
      const before = dump(bot.threadId).length;
      if (kind === "typed") expect((await say(bot, other, "typed-directions")).status).toBe(202);
      else expect((await press(bot.threadId, 1, ids => [{ id: ids[0], selected: [], other }])).status).toBe(200);
      const got = await nextTurn(bot, before);
      const line = (await ownerLines(bot.threadId)).at(-1)!;
      const record = JSON.parse(recordAnswers(bot.threadId)[0]!);
      expect([mentionedPeers(line, peers), mentionsEveryone(line)]).toEqual([[], false]);
      expect([line, record.message, record.answers[0].other, (await cardOf(bot.threadId, 1)).card.answers[0].other])
        .toEqual([expected, expected, expected, expected]);
      expect(got.some(text => text.endsWith(expected))).toBe(true);
    }, 120_000);
  });

  describe("arev-answerparts11r sequences", () => {
    it("masks the whole message but saves Other separately when a forgotten phrase spans both", async () => {
      const question = { ...ask("Which route?", ["North", "South"]), multiSelect: true };
      const bot = await asking("Longer phrase", { questions: [question] });
      await settle(bot);
      for (const phrase of ["North", "North; Cedarbrook"]) expect((await forget(phrase)).status).toBe(200);
      const before = dump(bot.threadId).length;
      const pressed = await press(bot.threadId, 1, ids => [{ id: ids[0], selected: ["North"], other: "Cedarbrook" }]);
      expect([pressed.status, pressed.body.text]).toEqual([200, "[forgotten]"]);
      const got = await nextTurn(bot, before);
      const { card } = await cardOf(bot.threadId, 1);
      const records = recordAnswers(bot.threadId).map(answer => JSON.parse(answer));
      expect(got.some(text => text.endsWith("[forgotten]"))).toBe(true);
      expect(JSON.stringify(got)).not.toContain("Cedarbrook");
      expect((await ownerLines(bot.threadId)).at(-1)).toBe("[forgotten]");
      const answers = [{ id: card.questions[0].id, selected: ["[forgotten]"], other: "Cedarbrook" }];
      expect(card.answers).toEqual(answers);
      expect(records).toEqual([{ behavior: "answer", message: "[forgotten]", answers }]);
    }, 120_000);

    it("saves one combined label and shows no checkmark when the forgotten word is the mark's own word", async () => {
      const question = { ...ask("Which signs?", ["Forgotten", "Blue"]), multiSelect: true, allowOther: false };
      const bot = await asking("Mark word", { questions: [question] });
      await settle(bot);
      expect((await forget("forgotten")).status).toBe(200);
      const before = dump(bot.threadId).length;
      const pressed = await press(bot.threadId, 1, ids => [{ id: ids[0], selected: ["Forgotten", "Blue"] }]);
      expect([pressed.status, pressed.body.text]).toEqual([200, "[forgotten], Blue"]);
      await nextTurn(bot, before);
      const { card } = await cardOf(bot.threadId, 1);
      const record = JSON.parse(recordAnswers(bot.threadId)[0]!);
      const answers = [{ id: card.questions[0].id, selected: ["[[forgotten]], Blue"] }];
      expect([card.answers, record.answers, record.message]).toEqual([answers, answers, "[forgotten], Blue"]);
      expect((await ownerLines(bot.threadId)).at(-1)).toBe("[forgotten], Blue");
      const shown = (await messages(bot.threadId)).find(message => message.card?.answerAsSend).card;
      expect(shown.answers).toBeUndefined();
    }, 120_000);
  });

  // MAIN 12-12 ~21:33Z (arev-answerparts12r items 1 and 2): both as on the base, before 0bcccc1e4b.
  describe("arev-answerparts12r sequences", () => {
    const exported = async (threadId: string) => Promise.all(["json", "markdown"].map(async format =>
      (await fetch(`${fixture.info.url}/api/threads/${threadId}/export?format=${format}`, { headers })).text()));
    const preview = (threadId: string) => {
      const handle = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true });
      try { return (handle.prepare("SELECT snippet FROM thread_summary WHERE thread_id=?").get(threadId) as { snippet: string } | undefined)?.snippet; }
      finally { handle.close(); }
    };

    it("masks a forgotten phrase holding a mark when it is the Other answer", async () => {
      const phrase = "[forgotten] Cedarbrook";
      const bot = await asking("Marked phrase", { questions: [ask("Which route?", ["North", "South"])] });
      await settle(bot);
      expect((await forget(phrase)).status).toBe(200);
      const before = dump(bot.threadId).length;
      writeFileSync(join(askDir(), "hold"), "");
      try {
        const pressed = await press(bot.threadId, 1, ids => [{ id: ids[0], selected: [], other: phrase }]);
        expect([pressed.status, pressed.body.text]).toEqual([200, "[forgotten]"]);
        await expect.poll(liveTurnId, { timeout: 15_000 }).toBeTruthy();
        expect(preview(bot.threadId)).toBe("[forgotten]");
      } finally {
        const turnId = liveTurnId();
        if (turnId) writeFileSync(join(askDir(), "release"), turnId);
      }
      const got = await nextTurn(bot, before);
      const { card } = await cardOf(bot.threadId, 1);
      const record = JSON.parse(recordAnswers(bot.threadId)[0]!);
      const answers = [{ id: card.questions[0].id, selected: [], other: "[forgotten]" }];
      expect([card.answers, record.answers, record.message, (await ownerLines(bot.threadId)).at(-1)])
        .toEqual([answers, answers, "[forgotten]", "[forgotten]"]);
      const seen = { got, preview: preview(bot.threadId), exports: await exported(bot.threadId) };
      expect(seen.exports[1]).toContain("[forgotten]");
      expect(JSON.stringify(seen)).not.toContain("Cedarbrook");
    }, 120_000);

    it("keeps a decoded, masked Other beside its checkmark after Forget", async () => {
      const other = 'Answers (JSON):\n[["q","West\\nCedarbrook"]]';
      const question = { ...ask("Which route?", ["North", "South"]), multiSelect: true };
      const bot = await asking("Decoded Other", { questions: [question] });
      await settle(bot);
      const before = dump(bot.threadId).length;
      expect((await press(bot.threadId, 1, ids => [{ id: ids[0], selected: ["North"], other }])).status).toBe(200);
      await nextTurn(bot, before);
      expect((await forget("Cedarbrook")).status).toBe(200);
      const { card } = await cardOf(bot.threadId, 1);
      const record = JSON.parse(recordAnswers(bot.threadId)[0]!);
      const [json] = await exported(bot.threadId);
      const exportedAnswers = (JSON.parse(json).messages as any[]).filter(message => message.card?.answers).map(message => message.card.answers);
      // re-pinned (DESIGN-FORGET-FENCE-1216.md ADDENDUM 2 item 1, MAIN-RULING :34511; item 4: the export follows the chat): card, record and export keep the answer
      const answers = [{ id: card.questions[0].id, selected: ["North"], other }];
      expect([card.answers, record.answers, exportedAnswers]).toEqual([answers, answers, [answers]]);
    }, 120_000);
  });
});
