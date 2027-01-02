// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// Owners: the witness and the fix (memory/forget-words-places.ts learning-lessons, run in the Forget's messages.db transaction by
// message-db.ts forgetSpansInMessages) = q1026-qapforget; the Forget fence page DESIGN-FORGET-FENCE-1216 = MC63; scope = MAIN (MAIN-RULING
// 23:36:01Z on :36719, superseding :35743 (6)).
// A lesson that holds a word while no line under it holds it (the owner typed it) is not reached by the learning purge, which follows what the
// Forget records (evolution-forgetting.ts purgeRecordedLearning). The page promises forgotten words stay off disk and out of later engine
// input (DESIGN-FORGET-FENCE-1216.md:4). On a real server: the owner types a lesson with the memory core off and edits it (two versions),
// the core is switched on, the bot's turn shows the lesson reaches the engine, the owner Forgets the word, and once the Forget has finished
// no memory table of messages.db and no local lesson file holds it, the lessons list does not show it, and the bot's next turn is not sent it.
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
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
    // purge-beside in the data folder: while this start empties the old memory copy, another connection of this process is reading messages.db
    // and lets go 300 ms later (purge-beside then says "read"), as the server's own threads do for some milliseconds
    if(fs.existsSync(path.join(dataDir,'purge-beside'))){
      const sqlite=await import('node:sqlite');const {Worker}=await import('node:worker_threads');const prepare=sqlite.DatabaseSync.prototype.prepare;let met=false;
      sqlite.DatabaseSync.prototype.prepare=function(sql,...rest){
        if(!met&&sql==='DELETE FROM memory_records'){met=true;const flag=new Int32Array(new SharedArrayBuffer(4));
          new Worker("const {workerData:{file,flag}}=require('node:worker_threads');const {DatabaseSync}=require('node:sqlite');const db=new DatabaseSync(file);db.exec('BEGIN');db.prepare('SELECT count(*) FROM memory_records').get();Atomics.store(flag,0,1);Atomics.notify(flag,0);Atomics.wait(flag,0,1,300);db.exec('COMMIT');db.close();",{eval:true,execArgv:[],workerData:{file:this.location(),flag}}).unref();
          if(Atomics.wait(flag,0,0,20000)!=='timed-out')fs.writeFileSync(path.join(dataDir,'purge-beside'),'read');}
        return prepare.call(this,sql,...rest);};
    }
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
/** This Forget's durable work has finished (a sentinel, not a window). */
const expectForgetPending = async (pending: string[]) => {
  await expect.poll(async () => {
    const forgetting = (await api("GET", "/api/memory/status")).body.forget;
    return { running: forgetting?.running, pending: forgetting?.pending.toSorted() };
  }, { timeout: 60_000 }).toEqual({ running: false, pending: pending.toSorted() });
};
const retryForget = async (left = ["legacy-copy"]) => {
  await expectForgetPending(["engine-sessions", "messages", "legacy-copy"]);
  const retried = await api("POST", "/api/memory/action", { action: "forget-retry" });
  expect(retried.status).toBe(200);
  expect(retried.body.forget).toMatchObject({ running: false, pending: left });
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

/** What the fake engine was sent for each turn of this chat, whole (FAKE_ASK_DIR dump.jsonl: its text and system prompt). */
const systemsOf = (threadId: string) => {
  const file = join(askDir(), "dump.jsonl");
  return existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line) as { threadId?: string; steer?: boolean }).filter(row => !row.steer && row.threadId === threadId).map(row => JSON.stringify(row)) : [];
};

posixOnly("MAIN-RULING 23:36:01Z on :36719: a lesson holding the word with nothing recorded under it loses the word in the Forget", () => {
  it("a lesson the owner typed and edited (two versions holding the word), then a Forget of the word: no version, list or later turn keeps it", async () => {
    const word = "Quarrendon";
    const bot = await newBot("Typed lesson then Forget");
    const lessons = async () => (await api("GET", `/api/bots/${bot.id}/lessons`)).body;
    const made = await api("POST", `/api/bots/${bot.id}/lessons`, { expectedRevision: Number((await lessons()).revision ?? 0), text: `Always sign letters from ${word}.`, idempotencyKey: key() });
    const edited = await api("PATCH", `/api/bots/${bot.id}/lessons/${made.body.lesson?.id}`, { expectedRevision: made.body.lesson?.version, text: `Always sign letters from ${word}, kindly.`, idempotencyKey: key() });
    // an unrelated lesson of the same bot stays as it is
    const kept = await api("POST", `/api/bots/${bot.id}/lessons`, { expectedRevision: Number((await lessons()).revision ?? 0), text: "Keep replies short.", idempotencyKey: key() });
    const versions = () => {
      const handle = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true });
      try { return handle.prepare("SELECT version,state,text FROM memory_lessons WHERE id=? ORDER BY version").all(String(made.body.lesson?.id)) as Array<{ version: number; state: string; text: string }>; } finally { handle.close(); }
    };
    const before = versions().filter(row => row.text.includes(word)).length;
    // kept copies (lesson-lineage.ts parent_id): one lesson shared holding the word, and one whose word the owner edited out before sharing
    const holder = await newBot("Copy holder");
    const typed = async (text: string) => (await api("POST", `/api/bots/${bot.id}/lessons`, { expectedRevision: Number((await lessons()).revision ?? 0), text, idempotencyKey: key() })).body.lesson as { id: string; version: number };
    const shareTo = async (lesson: { id: string; version: number }, recipient = holder.id) => {
      const offered = await api("POST", `/api/bots/${bot.id}/lessons/${lesson.id}/share`, { expectedRevision: lesson.version, recipients: [recipient], idempotencyKey: key() });
      const suggestion = offered.body.suggestion as { id: string; version: number } | undefined;
      const applied = suggestion ? await api("POST", `/api/bots/${bot.id}/learning/suggestions/${suggestion.id}/apply`, { expectedRevision: suggestion.version, idempotencyKey: key() }) : null;
      return [offered.status, applied?.status ?? null];
    };
    const sharedHolding = await typed(`Sign off as the ${word} office.`);
    const cleaned = await typed(`Sign off as the ${word} desk.`);
    const cleanedNow = (await api("PATCH", `/api/bots/${bot.id}/lessons/${cleaned.id}`, { expectedRevision: cleaned.version, text: "Sign off as the front desk.", idempotencyKey: key() })).body.lesson as { id: string; version: number };
    const shares = [await shareTo(sharedHolding), await shareTo(cleanedNow)];
    const editor = await newBot("Copy editor");
    const origin = await typed(`Write to the ${word} office.`);
    const editShare = await shareTo(origin, editor.id);
    const editedCopy = () => {
      const handle = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true });
      try {
        return handle.prepare("SELECT c.id,c.version,c.text,c.state,e.undone_at FROM memory_lessons c JOIN memory_learning_events e ON e.id=c.learning_event_id WHERE c.bot_id=? AND c.parent_id=? ORDER BY c.version").all(editor.id, origin.id) as
          Array<{ id: string; version: number; text: string; state: string; undone_at: number | null }>;
      } finally { handle.close(); }
    };
    const [copy] = editedCopy();
    expect({ editShare, word: copy?.text.includes(word), state: copy?.state }).toEqual({ editShare: [201, 200], word: true, state: "active" });
    const editCopy = await api("PATCH", `/api/bots/${editor.id}/lessons/${copy!.id}`, { expectedRevision: copy!.version, text: "Write to the main office.", idempotencyKey: key() });
    expect(editCopy.status).toBe(200);
    const copiesOf = () => {
      const handle = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true });
      try { return handle.prepare("SELECT c.parent_id AS parent,c.state,c.text FROM memory_lessons c WHERE c.bot_id=? AND c.parent_id IN (?,?) ORDER BY c.parent_id=? DESC, c.version").all(holder.id, sharedHolding.id, cleaned.id, sharedHolding.id) as Array<{ parent: string; state: string; text: string }>; } finally { handle.close(); }
    };
    const copiesBefore = copiesOf().map(row => ({ holds: row.text.includes(word), state: row.state }));
    console.info("FORGET-TYPED-LESSON-COPIES", JSON.stringify({ shares, copiesBefore }));
    await switchCoreOn();
    await turn(bot, "Write the usual letter.", "typed-lesson-ask-1");
    const turns = systemsOf(bot.threadId).length, reached = systemsOf(bot.threadId).some(system => system.includes(word));
    const shown = (await messages(bot.threadId)).length, view = await ownerView(bot.threadId, shown);
    const forgot = await forget(word);
    await retryForget();
    await turn(bot, "Write the usual letter again.", "typed-lesson-ask-2");
    const after = { places: placesWith(word), versions: versions().map(row => ({ version: row.version, state: row.state, holds: row.text.includes(word) })),
      listed: (((await lessons()).lessons as any[]) ?? []).filter(lesson => JSON.stringify(lesson).includes(word)).length,
      engine: systemsOf(bot.threadId).slice(-1).some(system => system.includes(word)) };
    const other = (((await lessons()).lessons as any[]) ?? []).filter(lesson => lesson.text === "Keep replies short.").map(lesson => lesson.state);
    const copiesAfter = copiesOf().map(row => ({ holds: row.text.includes(word), state: row.state }));
    console.info("FORGET-TYPED-LESSON", JSON.stringify({ copiesAfter, turns, made: made.status, edited: edited.status, kept: kept.status, before, reached, forgot: forgot.status, messages: forgot.body?.messages, after, other }));
    expect({ made: made.status, edited: edited.status, kept: kept.status, before, reached, forgot: forgot.status, messages: forgot.body?.messages, view: await ownerView(bot.threadId, shown) === view },
      "setup: two versions of the typed lesson hold the word and it reached the engine; the Forget was accepted with nothing to record and left the owner's chat as it was")
      .toEqual({ made: 201, edited: 200, kept: 201, before: 2, reached: true, forgot: 200, messages: 0, view: true });
    expect(after, "no version, place, list row or later engine turn keeps the forgotten word").toEqual({ places: [], versions: [{ version: 1, state: "stale", holds: false }, { version: 2, state: "unsupported", holds: false }], listed: 0, engine: false });
    expect(other, "the unrelated lesson stays active").toEqual(["active"]);
    expect({ shares, copiesBefore }, "setup: both lessons were shared and the holder kept a copy of each (one holding the word, one edited clean)").toEqual({ shares: [[201, 200], [201, 200]], copiesBefore: [{ holds: true, state: "active" }, { holds: false, state: "active" }] });
    expect(copiesAfter, "the copy holding the word loses it; the copy of the version the owner edited clean stays as it is").toEqual([{ holds: false, state: "unsupported" }, { holds: false, state: "active" }]);
    // r36 (Opus r35 Low): the share that made the blanked copy is undone with it; the clean copy's share stays
    const sharesUndone = (() => {
      const handle = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true });
      try { return (handle.prepare("SELECT e.undone_at AS undone FROM memory_lessons c JOIN memory_learning_events e ON e.id=c.learning_event_id WHERE c.bot_id=? AND c.parent_id IN (?,?) ORDER BY c.parent_id=? DESC, c.version").all(holder.id, sharedHolding.id, cleaned.id, sharedHolding.id) as Array<{ undone: unknown }>).map(row => row.undone !== null); } finally { handle.close(); }
    })();
    console.info("FORGET-TYPED-LESSON-SHARES-UNDONE", JSON.stringify(sharesUndone));
    expect(sharesUndone, "the blanked copy's share is undone; the clean copy's share is not").toEqual([true, false]);
    expect(editedCopy().map(({ version, text, state, undone_at }) => [version, text, state, undone_at]),
      "the edited copy keeps its active version and share after only its older version is forgotten").toEqual([
      [1, "", "stale", null], [2, "Write to the main office.", "active", null],
    ]);
    await fixture.restart();
    await signIn();
    await expectForgetPending([]);
  }, 180_000);
  // r36 (r35 NEXT 2, the ruling's "keep a real reopen/rollback proof and the on-disk assertion"): the lesson loses the word in the Forget's own
  // messages.db transaction, so a server killed (SIGKILL) the moment the Forget answers reopens with the lesson already without it
  it("a Forget of a typed lesson's word, the server killed as soon as the Forget answers: its messages.db reopened before any start keeps no version holding it, and after the restart no place, list row or later turn keeps it", async () => {
    const word = "Wendlebury";
    // a start with the core off beside a core file is refused (as memcore-capture-1026-api.test.ts W-BOTOLD): it is set aside while the core is off
    const core = join(fixture.info.dataDir, "memcore.db");
    const move = (from: string, to: string) => { for (const end of ["", "-wal", "-shm"]) if (existsSync(from + end)) renameSync(from + end, to + end); };
    // as W-BOTOLD-C: a start with the core on runs the purge an earlier row's Forget left owed (memcore/door.ts purgeIfOwed), so it cannot
    // take the lesson typed below when the core goes back on
    await fixture.restart();
    await fixture.stop();
    move(core, `${core}.kill-row`);
    writeFileSync(join(fixture.info.dataDir, "memory-core-off"), "");
    await fixture.restart();
    await signIn();
    const bot = await newBot("Typed lesson then Forget then kill");
    const lessons = async () => (await api("GET", `/api/bots/${bot.id}/lessons`)).body;
    const made = await api("POST", `/api/bots/${bot.id}/lessons`, { expectedRevision: Number((await lessons()).revision ?? 0), text: `Always post parcels from ${word}.`, idempotencyKey: key() });
    const versions = () => {
      const handle = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true });
      try { return handle.prepare("SELECT version,state,text FROM memory_lessons WHERE id=? ORDER BY version").all(String(made.body.lesson?.id)) as Array<{ version: number; state: string; text: string }>; } finally { handle.close(); }
    };
    await fixture.stop();
    move(`${core}.kill-row`, core);
    await switchCoreOn();
    await turn(bot, "Post the parcel.", "typed-lesson-kill-ask-1");
    const before = { made: made.status, holds: versions().map(row => row.text.includes(word)), reached: systemsOf(bot.threadId).some(system => system.includes(word)) };
    const forgot = await forget(word);
    const gone = new Promise(resolve => fixture.child.once("exit", resolve));
    const killed = fixture.child.kill("SIGKILL");
    await gone;
    // the data folder as the killed server left it, opened again before any start (a start runs the owed purge of the old learning copy,
    // memcore/door.ts purgeIfOwed, which would hide what the Forget itself wrote)
    const atKill = { places: placesWith(word), versions: versions().map(row => ({ version: row.version, state: row.state, holds: row.text.includes(word) })) };
    await fixture.restart();
    await signIn();
    await expectForgetPending([]);
    await turn(bot, "Post the parcel again.", "typed-lesson-kill-ask-2");
    const after = { places: placesWith(word), listed: (((await lessons()).lessons as any[]) ?? []).filter(lesson => JSON.stringify(lesson).includes(word)).length,
      engine: systemsOf(bot.threadId).slice(-1).some(system => system.includes(word)) };
    console.info("FORGET-TYPED-LESSON-KILL", JSON.stringify({ before, forgot: forgot.status, killed, atKill, after }));
    expect({ before, forgot: forgot.status, killed }, "setup: the typed lesson held the word and reached the engine; the Forget was accepted and the server was killed right after it answered")
      .toEqual({ before: { made: 201, holds: [true], reached: true }, forgot: 200, killed: true });
    expect(atKill, "the killed server's messages.db, reopened before any start: the lesson already lost the word in the Forget's own transaction").toEqual({ places: [], versions: [{ version: 1, state: "unsupported", holds: false }] });
    expect(after, "after the restart no place, list row or later engine turn keeps the forgotten word").toEqual({ places: [], listed: 0, engine: false });
  }, 180_000);
  // r37 (Opus r36 Low, the ruling's "rollback proof"): the lesson pass is one write of the Forget's messages.db transaction, so a write it cannot
  // make (here a fixture trigger refuses the second lesson version it blanks) rolls the whole chat sweep back: the answer is not stored and
  // keeps "messages" pending (memcore/door.ts forgetInChats/chatsSwept, W-C4F), and no write of it stays on disk, not the first lesson it
  // blanked, not the chat line it recorded; the same request sent again once the write can be made takes the word from both
  it("a Forget whose lesson write fails half way: its answer is not stored and messages.db keeps none of its writes; sent again it takes the word", async () => {
    const word = "Ashwellthorpe";
    const otherWord = "Tarnborough";
    const core = join(fixture.info.dataDir, "memcore.db");
    const move = (from: string, to: string) => { for (const end of ["", "-wal", "-shm"]) if (existsSync(from + end)) renameSync(from + end, to + end); };
    // as row 2: the purge an earlier row left owed runs now, then the lessons are typed with the core off
    await fixture.restart();
    await fixture.stop();
    move(core, `${core}.fault-row`);
    writeFileSync(join(fixture.info.dataDir, "memory-core-off"), "");
    await fixture.restart();
    await signIn();
    const bot = await newBot("Typed lessons then a failing Forget");
    const lessons = async () => (await api("GET", `/api/bots/${bot.id}/lessons`)).body;
    const typed = async (text: string) => (await api("POST", `/api/bots/${bot.id}/lessons`, { expectedRevision: Number((await lessons()).revision ?? 0), text, idempotencyKey: key() }));
    const made = [await typed(`Always ship crates from ${word}.`), await typed(`Bill the ${word} depot monthly.`)];
    const otherLessons = [await typed(`Label cases for ${otherWord}.`), await typed(`Count the ${otherWord} cases.`)];
    expect(otherLessons.map(lesson => lesson.status)).toEqual([201, 201]);
    await fixture.stop();
    move(`${core}.fault-row`, core);
    await switchCoreOn();
    await turn(bot, `The crates leave ${word} tomorrow.`, "typed-lesson-fault-ask-1");
    const read = <T,>(run: (handle: DatabaseSync) => T) => { const handle = new DatabaseSync(join(fixture.info.dataDir, "messages.db")); try { handle.exec("PRAGMA busy_timeout=10000"); return run(handle); } finally { handle.close(); } };
    const state = () => read(handle => ({
      versions: (handle.prepare("SELECT id,version,state,text FROM memory_lessons WHERE bot_id=? AND id IN (SELECT value FROM json_each(?)) ORDER BY id,version").all(bot.id, JSON.stringify(made.map(one => one.body.lesson?.id))) as Array<{ id: string; version: number; state: string; text: string }>).map(row => ({ id: row.id, version: row.version, state: row.state, holds: row.text.includes(word) })),
      refs: (handle.prepare("SELECT count(*) AS n FROM transcript_index_state WHERE substr(name,1,?)=?").get(`forget_ref:${bot.threadId}\u0001`.length, `forget_ref:${bot.threadId}\u0001`) as { n: number }).n,
      writes: handle.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='fixture_fault'").get() ? (handle.prepare("SELECT n FROM fixture_fault").get() as { n: number }).n : null }));
    // the fault: a lesson write is let through once (and counted) and the next one refused, inside whatever transaction makes it
    read(handle => handle.exec(`CREATE TABLE IF NOT EXISTS fixture_fault(n INTEGER NOT NULL); DELETE FROM fixture_fault; INSERT INTO fixture_fault VALUES(0);
      CREATE TRIGGER fixture_fault_lessons BEFORE UPDATE ON memory_lessons BEGIN
        SELECT CASE WHEN (SELECT n FROM fixture_fault) >= 1 THEN RAISE(ABORT, 'fixture fault: lesson write refused') END;
        UPDATE fixture_fault SET n = n + 1; END;`));
    const before = state();
    const asked = { action: "notes-forget", phrase: word, idempotencyKey: key() };
    const failed = await api("POST", "/api/memory/action", asked);
    const atFault = state();
    const otherRequest = { action: "notes-forget", phrase: otherWord, idempotencyKey: key() };
    const otherFailed = await api("POST", "/api/memory/action", otherRequest);
    expect(otherFailed).toMatchObject({ status: 200, body: { stored: false, pending: expect.arrayContaining(["messages"]) } });
    read(handle => handle.exec("DROP TRIGGER fixture_fault_lessons; DROP TABLE fixture_fault;"));
    const again = await api("POST", "/api/memory/action", asked);
    expect(again).toMatchObject({ status: 200, body: { messages: 1 } });
    await retryForget(["messages", "legacy-copy"]);
    expect(placesWith(otherWord)).toContain("memory_lessons");
    const otherAgain = await api("POST", "/api/memory/action", otherRequest);
    expect(otherAgain).toMatchObject({ status: 200, body: { messages: 0 } });
    await retryForget();
    expect(placesWith(otherWord), "the second phrase is gone from disk too once its Forget has finished").toEqual([]);
    await turn(bot, "Ship the crates.", "typed-lesson-fault-ask-2");
    const after = { places: placesWith(word), versions: state().versions.map(row => ({ state: row.state, holds: row.holds })), refs: state().refs > 0,
      listed: (((await lessons()).lessons as any[]) ?? []).filter(lesson => JSON.stringify(lesson).includes(word)).length,
      engine: systemsOf(bot.threadId).slice(-1).some(system => system.includes(word)) };
    console.info("FORGET-TYPED-LESSON-FAULT", JSON.stringify({ made: made.map(one => one.status), before, failed: [failed.status, failed.body], atFault, again: [again.status, again.body], after }));
    expect({ made: made.map(one => one.status), versions: before.versions.map(row => ({ state: row.state, holds: row.holds })), refs: before.refs, writes: before.writes },
      "setup: two typed lessons hold the word, the chat line holding it is not recorded yet, and the fault counter is armed at 0")
      .toEqual({ made: [201, 201], versions: [{ state: "active", holds: true }, { state: "active", holds: true }], refs: 0, writes: 0 });
    expect({ status: failed.status, stored: failed.body?.stored, messages: failed.body?.messages, pending: (failed.body?.pending ?? []).includes("messages") },
      "the Forget whose second lesson write failed is not stored: no chat count and the chats still pending").toEqual({ status: 200, stored: false, messages: undefined, pending: true });
    expect(atFault, "messages.db keeps none of the failed Forget's writes: the first lesson it blanked, the chat line it recorded and the fault counter are all as before").toEqual(before);
    expect({ again: again.status, ...after }, "the same request sent again takes the word from both lessons, the list and the next turn, and records the chat line")
      .toEqual({ again: 200, places: [], versions: [{ state: "unsupported", holds: false }, { state: "unsupported", holds: false }], refs: true, listed: 0, engine: false });
    await fixture.restart();
    await signIn();
    await expectForgetPending([]);
  }, 240_000);
  // the start's purge of the old memory copy (memcore/door.ts purgeIfOwed) beside another reader of messages.db: it is done at this start, so the
  // forgotten words are off the disk now and not at some later start, and the next Forget does not say the old copy could not be emptied
  it("a start that owes the purge of the old memory copy finishes it, also while another connection reads messages.db for a moment", async () => {
    const owed = () => {
      const core = new DatabaseSync(join(fixture.info.dataDir, "memcore.db"), { readOnly: true });
      try { return { owed: core.prepare("SELECT count(*) AS n FROM legacy_purge_owed").get()?.n, done: core.prepare("SELECT count(*) AS n FROM legacy_purged").get()?.n }; } finally { core.close(); }
    };
    await switchCoreOn();
    const first = await forget("Hallingbury");
    await retryForget();
    await fixture.stop();
    const before = owed(), beside = join(fixture.info.dataDir, "purge-beside");
    writeFileSync(beside, "");
    await switchCoreOn();
    await expectForgetPending([]);
    const start = owed(), met = readFileSync(beside, "utf8"), next = await forget("Tolleshunt");
    rmSync(beside, { force: true });
    expect({ first: first.status, before, met }, "setup: the Forget owes the purge to the next start").toEqual({ first: 200, before: { owed: 1, done: 0 }, met: "read" });
    expect({ start, next: next.status, failed: (next.body?.pending ?? []).includes("legacy-copy-removing") }).toEqual({ start: { owed: 1, done: 1 }, next: 200, failed: false });
  }, 180_000);
});
