// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// Owners: the witness, its class rows and the fix (message-db.ts forgetSpansInMessages -> memory/evolution-forgetting.ts purgeRecordedLearning,
// memory/feedback.ts detectFeedback late check) = q1026-qapforget; the Forget fence page DESIGN-FORGET-FENCE-1216 = MC63; ruling = MAIN :35718.
// R22-1 (MAIN-RULING :35718, ledger H262): a Forget of words records the lines that hold them instead of ending a source, so the learning purge
// never ran for them. On a real server: the fake ask engine answers, a loopback learning connection answers the feedback classifier by rule
// (fb-rules.json: the first rule whose `when` is in the call answers it), the owner's Forget (notes-forget) records the lines, and once the
// Forget has finished (GET /api/memory/status) no learning table of messages.db (memory_*) and no bot's local lesson file holds the word.
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { once } from "node:events";
import { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";

const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
const posixOnly = describe.skipIf(process.platform === "win32");
let fixture: VerificationServer;
let headers: Record<string, string> = {};
const askDir = () => join(fixture.info.dataDir, "ask");
// fb-hold present when a classifier call arrives: the answer waits for fb-release (fb-held marks the wait); fb-answered counts the answers
const instrumentation = (serverDir: string) => `
    const fs=await import('node:fs');const path=await import('node:path');const http=await import('node:http');
    const dataDir=process.env.MURAGE_DATA_DIR;const askDir=path.join(dataDir,'ask');fs.mkdirSync(askDir,{recursive:true});
    // memory-core-off in the data folder: this start runs with the memory core off (an install from before it was switched on)
    process.env.MURAGE_MEMCORE=fs.existsSync(path.join(dataDir,'memory-core-off'))?'0':'1';
    const { BUILT_IN_DRIVERS } = await import(${JSON.stringify(pathToFileURL(join(serverDir, "drivers", "builtIn.ts")).href)});
    const { makeAskDriver } = await import(${JSON.stringify(pathToFileURL(join(serverDir, "testing", "fake-ask-driver.ts")).href)});
    BUILT_IN_DRIVERS.push(makeAskDriver());
    const at=name=>path.join(dataDir,name);
    const server=http.createServer((req,res)=>{let raw='';req.on('data',c=>raw+=c);req.on('end',async()=>{
      const send=(status,body)=>{const text=JSON.stringify(body);res.writeHead(status,{'content-type':'application/json'});res.end(text);};
      if(req.method==='GET')return send(200,{object:'list',data:[{id:'fb-model',object:'model'}]});
      let body;try{body=JSON.parse(raw);}catch{return send(400,{error:'json'});}
      const system=String(body.messages?.[0]?.content??''),user=String(body.messages?.[1]?.content??'');
      let content='[]';
      if(system.startsWith("You decide whether an owner's chat message is feedback")){
        const rules=fs.existsSync(at('fb-rules.json'))?JSON.parse(fs.readFileSync(at('fb-rules.json'),'utf8')):[];
        const rule=rules.find(r=>user.includes(r.when));
        content=JSON.stringify(rule?rule.answer:{isFeedback:false,target:'other',polarity:'-',strength:1,correction:null,confidence:1});
        if(fs.existsSync(at('fb-hold'))){fs.writeFileSync(at('fb-held'),'');while(!fs.existsSync(at('fb-release')))await new Promise(r=>setTimeout(r,50));fs.rmSync(at('fb-hold'),{force:true});}
        fs.appendFileSync(at('fb-answered'),'.');
      }
      else if(system.startsWith('Independently judge'))content=JSON.stringify({supported:false});
      send(200,{id:'fb-'+Date.now(),object:'chat.completion',model:'fb-model',choices:[{index:0,finish_reason:'stop',message:{role:'assistant',content}}],usage:{prompt_tokens:100,completion_tokens:20,total_tokens:120}});
    });});
    await new Promise(r=>server.listen(0,'127.0.0.1',r));server.unref();
    const file=path.join(dataDir,'config.json');const cfg=JSON.parse(fs.readFileSync(file,'utf8'));
    cfg.instances.steers={driver:'fakeAsk',displayName:'Steers',environment:{FAKE_ASK_DIR:askDir,FAKE_ASK_TOOLS:'1',FAKE_ASK_STEER:'1'}};
    cfg.instances.learn={driver:'openai-compat',displayName:'Learning fixture',config:{url:'http://127.0.0.1:'+server.address().port+'/v1',model:'fb-model'}};
    fs.writeFileSync(file,JSON.stringify(cfg));
  `;
const api = async (method: string, path: string, body?: unknown) => {
  const response = await fetch(`${fixture.info.url}${path}`, { method, headers: { "content-type": "application/json", ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await response.text();
  return { status: response.status, body: (text ? JSON.parse(text) : {}) as any };
};
const signIn = async () => {
  const proof = await api("GET", "/api/desktop-secret");
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.body.secret };
};
const key = () => `${Date.now()}-${randomUUID()}`;
const messages = async (threadId: string) => (await api("GET", `/api/threads/${threadId}/messages?limit=200`)).body.messages as any[];
const busy = async (id: string) => (await api("GET", "/api/bots?messages=0")).body.bots.find((bot: any) => bot.id === id)?.busy;
const say = (bot: { id: string; threadId: string }, text: string, sendId: string, replyToId?: string) => api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text, sendId, ...(replyToId ? { replyToId } : {}) });
const forget = (phrase: string) => api("POST", "/api/memory/action", { action: "notes-forget", phrase, idempotencyKey: key() });
const rules = (list: Array<{ when: string; answer: Record<string, unknown> }>) => writeFileSync(join(fixture.info.dataDir, "fb-rules.json"), JSON.stringify(list));
const answered = () => { const file = join(fixture.info.dataDir, "fb-answered"); return existsSync(file) ? readFileSync(file, "utf8").length : 0; };
const correction = (word: string) => ({ isFeedback: true, target: "turn", polarity: "-", strength: 2, correction: `use the ${word} form instead`, confidence: 0.95 });

/** Every place the learning purge writes (MAIN :35718 (5)): the memory_* tables of messages.db (memory_lessons, memory_feedback,
 * memory_outcomes, memory_learning_events, memory_episodes, memory_learning_runs and the rest) and the bots' local lesson files
 * (learning-local/<bot>/lessons/*.json). A table it cannot read counts as holding the word. */
const placesWith = (word: string) => {
  const handle = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true });
  const found: string[] = [];
  try {
    const names = (handle.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name LIKE 'memory\\_%' ESCAPE '\\'").all() as { name: string }[]).map(row => row.name);
    for (const name of names) { try { if ((handle.prepare(`SELECT * FROM "${name}"`).all() as unknown[]).some(row => JSON.stringify(row).toLowerCase().includes(word.toLowerCase()))) found.push(name); } catch { found.push(name); } }
  } finally { handle.close(); }
  const walk = (dir: string): string[] => existsSync(dir) ? readdirSync(dir).flatMap(name => statSync(join(dir, name)).isDirectory() ? walk(join(dir, name)) : [join(dir, name)]) : [];
  if (walk(join(fixture.info.dataDir, "learning-local")).some(file => file.endsWith(".json") && readFileSync(file, "utf8").toLowerCase().includes(word.toLowerCase()))) found.push("learning-local");
  return found;
};
/** memory-index.db read-only, no recall filter: the entries rows of these records and the lexical rows matching each word (no file yet: none). */
const indexHolds = (records: ReadonlyArray<{ id: string; version: number }>, words: readonly string[]) => {
  if (!existsSync(join(fixture.info.dataDir, "memory-index.db"))) return { entries: 0, lexical: words.map(() => 0) };
  const handle = new DatabaseSync(join(fixture.info.dataDir, "memory-index.db"), { readOnly: true, timeout: 15_000 });
  try {
    const entries = records.reduce((n, { id, version }) => n + Number((handle.prepare("SELECT count(*) AS n FROM entries WHERE id=? AND version=?").get(id, version) as { n: number }).n), 0)
      + words.reduce((n, word) => n + Number((handle.prepare("SELECT count(*) AS n FROM entries WHERE instr(lower(text),?)").get(word.toLowerCase()) as { n: number }).n), 0);
    return { entries, lexical: words.map(word => Number((handle.prepare("SELECT count(*) AS n FROM lexical WHERE lexical MATCH ?").get(`"${word.toLowerCase()}"`) as { n: number }).n)) };
  } finally { handle.close(); }
};
// A live phrase deletion still owes the open sessions and messages, and the rollback copy until restart.
const expectForgetStatus = async (restarted = false) => {
  await expect.poll(async () => {
    const { running, pending, finished, all, bots } = (await api("GET", "/api/memory/status")).body.forget;
    return { running, pending, finished, all, bots };
  }, { timeout: 60_000 }).toEqual({ running: false, pending: restarted ? [] : ["engine-sessions", "messages", "legacy-copy"], finished: restarted, all: false, bots: [] });
};
const newBot = async (name: string) => {
  const created = await api("POST", "/api/bots", { name, modelSelection: { instanceId: "steers", model: "ask-1" } });
  expect(created.status).toBe(201);
  // the engine's one-shot files are shared: no other bot's turn may still be running and take them
  await expect.poll(async () => ((await api("GET", "/api/bots?messages=0")).body.bots as any[]).some(other => other.busy), { timeout: 20_000 }).toBe(false);
  return created.body.bot as { id: string; threadId: string };
};
const turn = async (bot: { id: string; threadId: string }, text: string, sendId: string, replyToId?: string) => {
  const sent = await say(bot, text, sendId, replyToId);
  expect(sent.status, `setup: the owner's line was sent (${JSON.stringify(sent.body).slice(0, 300)})`).toBe(202);
  await expect.poll(() => busy(bot.id), { timeout: 20_000 }).toBe(false);
};
/** The fixture starts with the memory core off; this start switches it on (an upgrade). Rows the owner made before it are what (b) and (c)
 * need: with it on, suggestions.apply and outcomes.add answer MEMORY_MOVED_TO_CORE (bot-learning-api.ts OLD_LEARNING_CHANGES_WITH_CORE), and
 * a Forget of words needs the core on (forget-one.ts MEMORY_FORGET_WORDS_NEEDS_CORE). */
const switchCoreOn = async () => {
  rmSync(join(fixture.info.dataDir, "memory-core-off"), { force: true });
  await fixture.restart();
  await signIn();
};
/** The owner's chat as the owner sees it (the Forget records lines, it never rewrites what the owner sees: :35066). */
const ownerView = async (threadId: string, before: number) => JSON.stringify((await messages(threadId)).slice(0, before).map(message => [message.id, message.text ?? null, message.tool ?? null]));

beforeAll(async () => {
  fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: instrumentation(SERVER_DIR), seedFiles: { "memory-core-off": "" } });
  mkdirSync(join(fixture.info.dataDir, "ask"), { recursive: true });
  await signIn();
  const status = await api("GET", "/api/memory/status");
  const configured = await api("POST", "/api/memory/action", { action: "configure", extractorInstanceId: "learn", learning: { callsPerMinute: 60, ceiling: { input: 10_000_000, output: 2_000_000 } }, learningRevision: Number(status.body?.learning?.revision) });
  expect(configured.status, "setup: the loopback learning connection is selected").toBe(200);
}, 120_000);
afterAll(async () => { await fixture?.close(); });

posixOnly("R22-1: once a Forget of a word has finished, nothing learned from the lines it recorded keeps the word", () => {
  it("(b)+(c) rows the owner made before the memory core was switched on: an active lesson and an outcome note lose the word", async () => {
    const lessonWord = "saltmarrow", noteWord = "Mossgrove";
    rules([{ when: lessonWord, answer: correction(lessonWord) }]);
    // (b) a correction holding the word, its suggested lesson applied by the owner (active)
    const taught = await newBot("Confirmed lesson after Forget");
    await turn(taught, "Write the usual note.", "learning-purge-b-ask");
    await turn(taught, `No, use the ${lessonWord} form instead.`, "learning-purge-b-said");
    const waiting = async () => ((await api("GET", `/api/bots/${taught.id}/learning/suggestions`)).body.suggestions as any[] ?? []).filter(item => String(item.text).includes(lessonWord));
    await expect.poll(async () => (await waiting()).length, { timeout: 20_000 }).toBe(1);
    const suggestion = (await waiting())[0];
    const applied = await api("POST", `/api/bots/${taught.id}/learning/suggestions/${suggestion.id}/apply`, { expectedRevision: suggestion.version, idempotencyKey: key() });
    const active = ((await api("GET", `/api/bots/${taught.id}/lessons`)).body.lessons as any[] ?? []).filter(lesson => lesson.state === "active" && String(lesson.text).includes(lessonWord)).length;
    // (c) the owner's mark on a reply holding the word, with a note holding it
    const marker = await newBot("Outcome note after Forget");
    writeFileSync(join(askDir(), "reply.txt"), `The table is booked at ${noteWord}.`);
    await turn(marker, "Book the usual table.", "learning-purge-c-ask");
    const outcomeReply = async () => (await messages(marker.threadId)).find(message => message.role === "bot" && message.kind === "text" && String(message.text ?? "").includes(noteWord));
    await expect.poll(async () => (await outcomeReply())?.id, { timeout: 20_000 }).toBeTypeOf("string");
    const reply = await outcomeReply();
    const marked = await api("POST", `/api/bots/${marker.id}/outcomes`, { threadId: marker.threadId, messageId: reply.id, kind: "won", reason: `won because ${noteWord} had room`, expectedRevision: 0, idempotencyKey: key() });
    expect(marked.status, "setup: the owner marked the reply with the outcome note").toBe(200);
    const noted = placesWith(noteWord).includes("memory_outcomes");
    await expect.poll(() => {
      const handle = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true });
      try {
        return Boolean(handle.prepare("SELECT 1 FROM memory_records WHERE instr(lower(text),?) LIMIT 1").get(noteWord.toLowerCase()));
      } finally { handle.close(); }
    }, { timeout: 20_000, message: "setup: the old store captured the reply before switching to the new core" }).toBe(true);
    await switchCoreOn();
    // the old store's records holding either word are in memory-index.db before the Forget (the core indexes them once it is on)
    // f3a8cd8adb9 (1.0.28): a chat working note without the forgotten line keeps its place as the next version and stays searchable, so the
    // versions that held the words are counted, and any entry of any version that still holds one
    const oldRecords = (() => { const handle = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true }); try {
      return (handle.prepare("SELECT DISTINCT id, version FROM memory_records WHERE instr(lower(text),?) OR instr(lower(text),?) ORDER BY id").all(lessonWord.toLowerCase(), noteWord.toLowerCase()) as Array<{ id: string; version: number }>);
    } finally { handle.close(); } })();
    await expect.poll(() => { const held = indexHolds(oldRecords, [lessonWord, noteWord]); return held.entries > 0 && held.lexical.every(n => n > 0); }, { timeout: 60_000 }).toBe(true).catch(() => undefined);
    const indexed = indexHolds(oldRecords, [lessonWord, noteWord]);
    expect({ records: oldRecords.length > 0, entries: indexed.entries > 0, lexical: indexed.lexical.every(n => n > 0) }, `setup: the old store's records holding the words are in memory-index.db before the Forget (${JSON.stringify(indexed)})`).toEqual({ records: true, entries: true, lexical: true });
    const forgotLesson = await forget(lessonWord), forgotNote = await forget(noteWord);
    await expectForgetStatus();
    // memory_records is the old memory store's copy from before the core was switched on: not a place the learning purge writes (MAIN
    // :35718 (5) lists those), so the Forget's own place for it (forget-words-places.ts old-store-records) is asserted on its own line (R23-OPEN-1)
    const oldStore = { lesson: placesWith(lessonWord).includes("memory_records"), note: placesWith(noteWord).includes("memory_records") };
    const afterLesson = placesWith(lessonWord).filter(place => place !== "memory_records"), afterNote = placesWith(noteWord).filter(place => place !== "memory_records");
    console.info("PURGE-BC", JSON.stringify({ applied: applied.status, applyBody: applied.status === 200 ? null : applied.body, active, marked: marked.status, markBody: marked.status === 200 ? null : marked.body, noted, forgot: [forgotLesson.status, forgotNote.status], oldStore, afterLesson, afterNote }));
    expect({ applied: applied.status, active, marked: marked.status, noted, forgot: [forgotLesson.status, forgotNote.status] }, "setup: the owner applied the suggestion (an active lesson holds the word), marked the reply with a note holding the other word, and both Forgets were accepted").toEqual({ applied: 200, active: 1, marked: 200, noted: true, forgot: [200, 200] });
    expect.soft(afterLesson, "(b) no learning place holds the word of the owner's active lesson once the Forget has finished").toEqual([]);
    expect(afterNote, "(c) no learning place holds the word of the owner's outcome note once the Forget has finished").toEqual([]);
    expect.soft(oldStore, "R23-OPEN-1: the old memory store keeps neither word once the Forget has finished").toEqual({ lesson: false, note: false });
    // r28 (r25-r27 NEXT, unindex unproven): the ended old-store records also leave the search index, read from memory-index.db itself (no recall filter)
    await expect.poll(() => indexHolds(oldRecords, [lessonWord, noteWord]), { timeout: 60_000, message: "R23-OPEN-1: memory-index.db still holds an ended old-store record or a forgotten word" }).toEqual({ entries: 0, lexical: [0, 0] });
  }, 180_000);

  it("Try again closes the open engine sessions: only the old copy, wiped at the next start, is still owed", async () => {
    if (existsSync(join(fixture.info.dataDir, "memory-core-off"))) await switchCoreOn();
    const bot = await newBot("Finish without restart");
    await turn(bot, "Hang the copperleaf sign.", "learning-finish-ask");
    const forgetting = async () => (await api("GET", "/api/memory/status")).body.forget;
    const forgot = await forget("copperleaf");
    expect({ status: forgot.status, pending: forgot.body.pending }).toMatchObject({ status: 200, pending: expect.arrayContaining(["engine-sessions", "messages"]) });
    await expect.poll(async () => (await forgetting()).pending, { timeout: 60_000 }).toEqual(["engine-sessions", "messages", "legacy-copy"]);
    // a second press while the turn runs may not call its session closed
    writeFileSync(join(askDir(), "hold"), "");
    expect((await say(bot, "Hang the lantern.", "learning-finish-held")).status).toBe(202);
    await expect.poll(() => existsSync(join(askDir(), "live")), { timeout: 20_000 }).toBe(true);
    expect((await forget("lantern")).status).toBe(200);
    const during = (await api("POST", "/api/memory/action", { action: "forget-retry" })).body.forget;
    writeFileSync(join(askDir(), "release"), "");
    await expect.poll(() => busy(bot.id), { timeout: 20_000 }).toBe(false);
    expect(during).toMatchObject({ finished: false, pending: expect.arrayContaining(["engine-sessions", "messages"]) });
    expect((await api("POST", "/api/memory/action", { action: "forget-retry" })).body.forget).toMatchObject({ finished: false, pending: ["legacy-copy"] });
    expect((await forgetting()).pending).toEqual(["legacy-copy"]);
    await fixture.restart();
    await signIn();
    await expectForgetStatus(true);
  }, 180_000);

  it("ESC-TOOL keeps lessons linked to a tool path and purges them for the decoded word", async () => {
    if (existsSync(join(fixture.info.dataDir, "memory-core-off"))) await switchCoreOn();
    const word = "Meadowcrest";
    const bot = await newBot("Tool path correction");
    const summary = String.raw`{"file":"notes\\randy","label":"Visit\n\u0042ramble"}`;
    writeFileSync(join(askDir(), "hold"), "");
    writeFileSync(join(askDir(), "tool-event.json"), JSON.stringify({ title: word, summary }));
    writeFileSync(join(askDir(), "reply.txt"), "Here is the list.");
    expect((await say(bot, "Get the list.", "learning-tool-path-ask")).status).toBe(202);
    await expect.poll(() => existsSync(join(askDir(), "live")), { timeout: 20_000 }).toBe(true);
    writeFileSync(join(askDir(), "release"), "");
    await expect.poll(() => busy(bot.id), { timeout: 20_000 }).toBe(false);
    const rows = await messages(bot.threadId);
    const tool = rows.find(message => message.kind === "activity" && message.tool?.summary === summary);
    const answer = [...rows].reverse().find(message => message.role === "bot" && message.kind === "text");
    expect(tool?.turnId).toBeTruthy();
    expect(tool.turnId).toBe(answer.turnId);
    rules([{ when: "result was wrong", answer: { isFeedback: true, target: `action:${tool.tool.name}`, polarity: "-", strength: 2, correction: null, confidence: 0.95 } }]);
    await turn(bot, "That result was wrong.", "learning-tool-path-first", answer.id);
    await turn(bot, "The result was wrong again.", "learning-tool-path-second", answer.id);
    const learned = expect.arrayContaining(["memory_feedback", "memory_lessons"]);
    await expect.poll(() => placesWith(word), { timeout: 20_000 }).toEqual(learned);
    expect((await forget("Andy")).status).toBe(200);
    await expectForgetStatus();
    const kept = placesWith(word);
    expect((await forget("Bramble")).status).toBe(200);
    await expectForgetStatus();
    expect({ kept, after: placesWith(word) }).toEqual({ kept: learned, after: expect.not.arrayContaining(["memory_lessons"]) });
  }, 120_000);

  it("ESC-LESSON keeps feedback learned from a path when a suffix is forgotten", async () => {
    if (existsSync(join(fixture.info.dataDir, "memory-core-off"))) await switchCoreOn();
    const word = "willowform";
    rules([{ when: word, answer: correction(word) }]);
    const bot = await newBot("Folder correction");
    await turn(bot, "Where should the form go?", "learning-folder-ask");
    await turn(bot, `No, use the ${word} form instead. Save it in ${"C:\\Users"}\\randy.`, "learning-folder-said");
    const learned = expect.arrayContaining(["memory_feedback", "memory_lessons"]);
    await expect.poll(() => placesWith(word), { timeout: 20_000 }).toEqual(learned);
    expect((await forget("Andy")).status).toBe(200);
    await expectForgetStatus();
    expect(placesWith(word)).toEqual(learned);
  }, 120_000);

  it("(a) a correction the owner said holding the word: the feedback correction and the suggested lesson lose it", async () => {
    const word = "bluefern";
    rules([{ when: word, answer: correction(word) }]);
    const bot = await newBot("Correction after Forget");
    await turn(bot, "Book the usual table.", "learning-purge-a-ask");
    await turn(bot, `No, use the ${word} form instead.`, "learning-purge-a-said");
    // positive control: the owner's clause was learned (the feedback row's correction and a suggested lesson hold it)
    await expect.poll(() => placesWith(word), { timeout: 20_000 }).toEqual(expect.arrayContaining(["memory_feedback", "memory_lessons"]));
    const shown = (await messages(bot.threadId)).length, before = await ownerView(bot.threadId, shown);
    const forgot = await forget(word);
    await expectForgetStatus();
    const after = placesWith(word);
    console.info("PURGE-A", JSON.stringify({ forgot: forgot.status, messages: forgot.body.messages, after }));
    expect({ forgot: forgot.status, messages: forgot.body.messages, view: await ownerView(bot.threadId, shown) === before }, "setup: the Forget was accepted, recorded the owner's correction and left the owner's chat as it was").toEqual({ forgot: 200, messages: 1, view: true });
    expect(after, "(a) no learning place holds the forgotten word once the Forget has finished").toEqual([]);
  }, 120_000);

  it("(a-local) a prospect-derived correction loses its local lesson file", async () => {
    if (existsSync(join(fixture.info.dataDir, "memory-core-off"))) await switchCoreOn();
    const word = "alderfen";
    const bot = await newBot("Prospect lesson after Forget");
    const path = `/api/bots/${bot.id}/learning`;
    const current = await api("GET", path);
    const optedIn = await api("PATCH", path, { expectedRevision: current.body.revision, idempotencyKey: key(), prospectLearning: true, prospectThreadIds: [bot.threadId] });
    expect(optedIn.body).toMatchObject({ settings: { prospectLearning: true } });
    const prospect = `Please use the ${word} form instead.`;
    const sent = await fetch(`${fixture.info.url}/api/bots/${bot.id}/messages`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ threadId: bot.threadId, text: prospect, sendId: "learning-local-prospect" }),
    });
    expect(sent.status).toBe(202);
    await expect.poll(() => busy(bot.id), { timeout: 20_000 }).toBe(false);
    rules([{ when: word, answer: correction(word) }]);
    await turn(bot, `No, use the ${word} form instead.`, "learning-local-correction");
    await expect.poll(() => placesWith(word), { timeout: 20_000 }).toContain("learning-local");
    const shown = (await messages(bot.threadId)).length, before = await ownerView(bot.threadId, shown);
    const forgot = await forget(word);
    await expectForgetStatus();
    expect({ status: forgot.status, messages: forgot.body.messages, chat: await ownerView(bot.threadId, shown) }).toEqual({ status: 200, messages: 2, chat: before });
    expect(placesWith(word), "no learning file or table holds the forgotten correction").toEqual([]);
  }, 120_000);

  it("(d) the word in the bot's answer the Forget recorded: what was kept from the answer (a praise chip's reply snippet) loses it", async () => {
    const word = "Larkspindle";
    const praise = "Perfect, exactly right, thank you!";
    rules([{ when: praise, answer: { isFeedback: true, target: "turn", polarity: "+", strength: 3, correction: null, confidence: 0.95 } }]);
    const bot = await newBot("Answer learned after Forget");
    writeFileSync(join(askDir(), "reply.txt"), `Your parcel goes to ${word} on Monday.`);
    await turn(bot, "Where does the parcel go?", "learning-purge-d-ask");
    await turn(bot, praise, "learning-purge-d-said");
    // positive control: the strong praise kept the reply's first line (memory_learning_events detail.label)
    await expect.poll(() => placesWith(word), { timeout: 20_000 }).toEqual(expect.arrayContaining(["memory_learning_events"]));
    const forgot = await forget(word);
    await expectForgetStatus();
    const after = placesWith(word);
    console.info("PURGE-D", JSON.stringify({ forgot: forgot.status, messages: forgot.body.messages, after }));
    expect({ forgot: forgot.status, messages: forgot.body.messages }, "setup: the Forget was accepted and recorded the bot's answer").toEqual({ forgot: 200, messages: 1 });
    expect(after, "(d) no learning place holds the forgotten word once the Forget has finished").toEqual([]);
  }, 120_000);

  it("(d2) a praise chip loses the forgotten first piece of its reply", async () => {
    const word = "Maplecross";
    const praise = "Excellent, that's exactly what I needed!";
    rules([{ when: praise, answer: { isFeedback: true, target: "turn", polarity: "+", strength: 3, correction: null, confidence: 0.95 } }]);
    const bot = await newBot("Praise for a multipart answer");
    const control = await newBot("Praise for a separate answer");
    const first = `Start with the ${word} parcel.`;
    const terminal = "The packing list is ready.";
    const controlReply = "The other packing list is ready.";
    const chip = async (target: typeof bot, replyId: string) => {
      const read = await api("GET", `/api/bots/${target.id}/lessons?threadId=${target.threadId}`);
      expect(read.status).toBe(200);
      return (read.body.chips as { replyMessageId: string; group: string; text: string }[]).find(item => item.replyMessageId === replyId && item.group === "praise");
    };
    writeFileSync(join(askDir(), "reply.txt"), controlReply);
    await turn(control, "What is the other list?", "learning-purge-d2-control");
    const controlId = (await messages(control.threadId)).find(message => message.text === controlReply)?.id;
    await turn(control, praise, "learning-purge-d2-control-praise", controlId);
    await expect.poll(() => chip(control, controlId), { timeout: 20_000 }).toMatchObject({ text: expect.stringContaining(controlReply.slice(0, -1)) });

    writeFileSync(join(askDir(), "reply-pieces.json"), JSON.stringify([first, terminal]));
    await turn(bot, "What should I pack first?", "learning-purge-d2-ask");
    const rows = await messages(bot.threadId);
    const piece = rows.find(message => message.text === first);
    const last = rows.find(message => message.text === terminal);
    expect([piece?.id, last?.id, piece?.turnId], "setup: distinct pieces in the same engine turn").toEqual([expect.any(String), expect.any(String), expect.any(String)]);
    expect(piece.id).not.toBe(last.id);
    expect(last.turnId).toBe(piece.turnId);
    await turn(bot, praise, "learning-purge-d2-praise", last.id);
    await expect.poll(() => chip(bot, last.id), { timeout: 20_000 }).toMatchObject({ text: expect.stringContaining(word) });
    expect(placesWith(word), "setup: the chip label contains the forgotten word on disk before Forget").toContain("memory_learning_events");
    const shown = (await messages(bot.threadId)).length;
    const before = await ownerView(bot.threadId, shown);
    const forgot = await forget(word);
    await expectForgetStatus();
    expect([forgot.status, forgot.body.messages], "setup: Forget recorded the first piece alone").toEqual([200, 1]);
    expect({ disk: placesWith(word), chip: (await chip(bot, last.id))?.text }, "the praise chip keeps no forgotten words on disk or at read time")
      .toEqual({ disk: [], chip: "" });
    expect(await chip(control, controlId)).toMatchObject({ text: expect.stringContaining(controlReply.slice(0, -1)) });
    const exited = once(fixture.child, "exit");
    fixture.child.kill("SIGKILL");
    await exited;
    expect(placesWith(word), "the label was cleared before recovery could purge the rollback copy").toEqual([]);
    await fixture.restart();
    await signIn();
    await expectForgetStatus(true);
    // The existing rollback-copy purge clears all legacy learning rows at this startup.
    expect({ disk: placesWith(word), chip: (await chip(bot, last.id))?.text, chat: await ownerView(bot.threadId, shown) })
      .toEqual({ disk: [], chip: undefined, chat: before });
  }, 120_000);

  it.each([{ format: "current", word: "Cindervale" }, { format: "legacy", word: "Larchhaven" }, { format: "mixed", word: "Thornmere" }])("(f) $format tool row complained about twice: target_action and the suggested lesson lose the name", async ({ format, word }) => {
    const bot = await newBot("Tool complaint after Forget");
    writeFileSync(join(askDir(), "hold"), "");
    writeFileSync(join(askDir(), "tool-event.json"), JSON.stringify({ title: `${word}:lookup`, summary: "reading the list" }));
    writeFileSync(join(askDir(), "reply.txt"), "Here is the list.");
    const asked = await say(bot, "Get the usual list.", "learning-purge-f-ask");
    expect(asked.status).toBe(202);
    await expect.poll(() => existsSync(join(askDir(), "live")), { timeout: 20_000 }).toBe(true);
    writeFileSync(join(askDir(), "release"), "");
    await expect.poll(() => busy(bot.id), { timeout: 20_000 }).toBe(false);
    const rows = await messages(bot.threadId);
    const tool = rows.find(message => message.kind === "activity" && String(message.tool?.name ?? "").includes(word));
    const answer = [...rows].reverse().find(message => message.role === "bot" && message.kind === "text");
    expect(tool?.turnId, "setup: the tool and the answer came from the same real turn").toBe(answer?.turnId);
    expect(tool?.turnId).toBeTruthy();
    if (format !== "current") {
      // legacy: reopen a pre-turn-ID transcript. mixed: only the reply lacks a turn ID, as a bot status row does (server/index.ts yourTurn);
      // the tool keeps its turn ID and the complaint is linked by walking back from the reply (feedback.ts turnFromMessage).
      await fixture.stop();
      const handle = new DatabaseSync(join(fixture.info.dataDir, "messages.db"));
      try {
        handle.prepare(`UPDATE messages SET json=json_remove(json,'$.turnId') WHERE thread_id=? AND json_extract(json,'$.turnId')=?${format === "mixed" ? " AND id=?" : ""}`).run(bot.threadId, tool.turnId, ...(format === "mixed" ? [answer.id] : []));
      } finally { handle.close(); }
      await fixture.restart();
      await signIn();
    }
    const label = String(tool?.tool?.name ?? "");
    rules([{ when: "result was wrong", answer: { isFeedback: true, target: `action:${label}`, polarity: "-", strength: 2, correction: null, confidence: 0.95 } }]);
    // two complaints about the same turn (a reply to its answer): the second writes the tool's name into a suggested lesson (feedback.ts complaint-repeat)
    await turn(bot, "That result was wrong.", "learning-purge-f-said-1", answer?.id);
    await turn(bot, "The result was wrong again.", "learning-purge-f-said-2", answer?.id);
    await expect.poll(() => placesWith(word), { timeout: 20_000 }).toEqual(expect.arrayContaining(["memory_feedback", "memory_lessons"]));
    const handle = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true });
    try {
      expect(handle.prepare("SELECT target_turn_id FROM memory_feedback WHERE thread_id=? AND target_message_id=? AND target_action=?").all(bot.threadId, answer.id, label))
        .toEqual(Array.from({ length: 2 }, () => ({ target_turn_id: format === "current" ? tool.turnId : null })));
    } finally { handle.close(); }
    const before = await ownerView(bot.threadId, rows.length);
    const forgot = await forget(word);
    await expectForgetStatus();
    const after = placesWith(word);
    console.info("PURGE-F", JSON.stringify({ tool: Boolean(tool), label, forgot: forgot.status, messages: forgot.body.messages, after }));
    expect({ tool: Boolean(tool), forgot: forgot.status }, "setup: the turn wrote a tool row whose name holds the word and the Forget was accepted").toEqual({ tool: true, forgot: 200 });
    expect(after, "(f) no learning place holds the forgotten tool name once the Forget has finished").toEqual([]);
    expect(await ownerView(bot.threadId, rows.length)).toBe(before);
  }, 120_000);

  it("(f2) the same with a tool titled Edit: and the word (Astra r24 pass 2 High): only an owner's edit row keeps its kind marker, a tool name that reads like one goes", async () => {
    const word = "Emberlow";
    const bot = await newBot("Edit-titled tool complaint after Forget");
    writeFileSync(join(askDir(), "hold"), "");
    writeFileSync(join(askDir(), "tool-event.json"), JSON.stringify({ title: `Edit: ${word}`, summary: "reading the list" }));
    writeFileSync(join(askDir(), "reply.txt"), "Here is the list.");
    const asked = await say(bot, "Get the usual list.", "learning-purge-f2-ask");
    expect(asked.status).toBe(202);
    await expect.poll(() => existsSync(join(askDir(), "live")), { timeout: 20_000 }).toBe(true);
    writeFileSync(join(askDir(), "release"), "");
    await expect.poll(() => busy(bot.id), { timeout: 20_000 }).toBe(false);
    const rows = await messages(bot.threadId);
    const tool = rows.find(message => message.kind === "activity" && String(message.tool?.name ?? "").includes(word));
    const answer = [...rows].reverse().find(message => message.role === "bot" && message.kind === "text");
    const label = String(tool?.tool?.name ?? "");
    rules([{ when: "result was wrong", answer: { isFeedback: true, target: `action:${label}`, polarity: "-", strength: 2, correction: null, confidence: 0.95 } }]);
    // two complaints about the same turn (a reply to its answer): the second writes the tool's name into a suggested lesson (feedback.ts complaint-repeat)
    await turn(bot, "That result was wrong.", "learning-purge-f2-said-1", answer?.id);
    await turn(bot, "The result was wrong again.", "learning-purge-f2-said-2", answer?.id);
    await expect.poll(() => placesWith(word), { timeout: 20_000 }).toEqual(expect.arrayContaining(["memory_feedback", "memory_lessons"]));
    const forgot = await forget(word);
    await expectForgetStatus();
    const after = placesWith(word);
    console.info("PURGE-F2", JSON.stringify({ tool: Boolean(tool), label, forgot: forgot.status, messages: forgot.body.messages, after }));
    expect({ tool: Boolean(tool), forgot: forgot.status }, "setup (f2): the turn wrote a tool row whose name holds the word and the Forget was accepted").toEqual({ tool: true, forgot: 200 });
    expect(after, "(f2) no learning place holds the forgotten tool name once the Forget has finished").toEqual([]);
  }, 120_000);

  it("(e) a Forget that lands while the classifier call is held: nothing holding the word is kept after it", async () => {
    const word = "ravelwood";
    rules([{ when: word, answer: correction(word) }]);
    const bot = await newBot("Forget during classify");
    await turn(bot, "Draft the usual reply.", "learning-purge-e-ask");
    const before = answered();
    writeFileSync(join(fixture.info.dataDir, "fb-hold"), "");
    await turn(bot, `No, use the ${word} form instead.`, "learning-purge-e-said");
    await expect.poll(() => existsSync(join(fixture.info.dataDir, "fb-held")), { timeout: 20_000 }).toBe(true);
    const forgot = await forget(word);
    await expectForgetStatus();
    writeFileSync(join(fixture.info.dataDir, "fb-release"), "");
    await expect.poll(answered, { timeout: 20_000 }).toBeGreaterThan(before);
    // the answer is back: detection decides and writes (or not) at once after it; two seconds is the window
    await new Promise(resolve => setTimeout(resolve, 2_000));
    const after = placesWith(word);
    console.info("PURGE-E", JSON.stringify({ forgot: forgot.status, messages: forgot.body.messages, after }));
    expect({ forgot: forgot.status, messages: forgot.body.messages }, "setup: the Forget was accepted while the classifier call was held and recorded the owner's line").toEqual({ forgot: 200, messages: 1 });
    expect(after, "(e) no learning place holds the forgotten word after the held classifier call ends").toEqual([]);
  }, 120_000);

  it("(g) the server is stopped hard right after the Forget answers, then started: no learning place holds the word", async () => {
    if (existsSync(join(fixture.info.dataDir, "memory-core-off"))) await switchCoreOn();
    const word = "thistlemere";
    rules([{ when: word, answer: correction(word) }]);
    const bot = await newBot("Forget then restart");
    await turn(bot, "Book the usual table.", "learning-purge-g-ask");
    await turn(bot, `No, use the ${word} form instead.`, "learning-purge-g-said");
    await expect.poll(() => placesWith(word), { timeout: 20_000 }).toEqual(expect.arrayContaining(["memory_feedback", "memory_lessons"]));
    const forgot = await forget(word);
    // no grace: the process is killed the moment the Forget answers (nothing after the Forget's own transaction runs)
    const exited = once(fixture.child, "exit");
    fixture.child.kill("SIGKILL");
    await exited;
    const onDisk = placesWith(word);
    await fixture.restart();
    await signIn();
    await expectForgetStatus(true);
    const after = placesWith(word);
    console.info("PURGE-G", JSON.stringify({ forgot: forgot.status, messages: forgot.body.messages, onDisk, after }));
    expect({ forgot: forgot.status, messages: forgot.body.messages }, "setup: the Forget was accepted and recorded the owner's correction").toEqual({ forgot: 200, messages: 1 });
    expect(onDisk, "(g) the accepted Forget survives a hard stop before startup recovery").toEqual([]);
    expect(after, "(g) no learning place holds the forgotten word after a hard stop and a start").toEqual([]);
  }, 180_000);
});
