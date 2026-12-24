// SPDX-License-Identifier: AGPL-3.0-or-later
// Owners: the feedback classifier's input (server/memory/feedback.ts detectFeedback) = q1026-qapforget; the Forget read filter
// (server/forget-refs.ts forgottenForEngine) = the Forget design DESIGN-FORGET-FENCE-1216 ADDENDUM 3 item 3.
// After a Forget, the owner's next message that reads as feedback sends the bot's previous answer to the learning connection (the feedback
// classifier, memory/feedback.ts classifierMessages <bot_turn>). A piece of that answer the Forget recorded must not be in it: every engine
// reader leaves a recorded line out whole (ADDENDUM 3 item 3). On a real server: the fake ask engine answers in two pieces (the first holds
// the word), notes-forget records that piece, the owner says "that's wrong", and a loopback learning endpoint keeps what it was sent.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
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
const CALLS = "feedback-classifier-calls.jsonl";
// The learning connection: an OpenAI-compatible loopback endpoint (the openai-compat driver gives a loopback url the placeholder key, no
// credential anywhere). It keeps the user content of each feedback classifier call in the fixture data folder and says "not feedback";
// extraction gets no candidates and grounding says unsupported, so nothing else is learned.
// A file fb-hold in the data folder makes the next classifier call wait (kept first) until fb-release is written; its text is the answer.
// Each reply reports its usage: a third reply without it would be refused as spend-ceiling (memory/extract.ts UNSEEN_EXCESS_CALLS).
const instrumentation = (serverDir: string) => `
    const fs=await import('node:fs');const path=await import('node:path');const http=await import('node:http');
    const dataDir=process.env.MURAGE_DATA_DIR;const askDir=path.join(dataDir,'ask');fs.mkdirSync(askDir,{recursive:true});
    process.env.MURAGE_MEMCORE='1';
    const { BUILT_IN_DRIVERS } = await import(${JSON.stringify(pathToFileURL(join(serverDir, "drivers", "builtIn.ts")).href)});
    const { makeAskDriver } = await import(${JSON.stringify(pathToFileURL(join(serverDir, "testing", "fake-ask-driver.ts")).href)});
    BUILT_IN_DRIVERS.push(makeAskDriver());
    const calls=path.join(dataDir,${JSON.stringify(CALLS)});
    const hold=path.join(dataDir,'fb-hold'),release=path.join(dataDir,'fb-release');
    const server=http.createServer((req,res)=>{let raw='';req.on('data',c=>raw+=c);req.on('end',async()=>{
      const send=(status,body)=>{const text=JSON.stringify(body);res.writeHead(status,{'content-type':'application/json'});res.end(text);};
      if(req.method==='GET')return send(200,{object:'list',data:[{id:'fb-model',object:'model'}]});
      let body;try{body=JSON.parse(raw);}catch{return send(400,{error:'json'});}
      const system=String(body.messages?.[0]?.content??''),user=String(body.messages?.[1]?.content??'');
      let content='[]';
      if(system.startsWith("You decide whether an owner's chat message is feedback")){fs.appendFileSync(calls,JSON.stringify({user})+'\\n');content=JSON.stringify({isFeedback:false,target:'other',polarity:'-',strength:1,correction:null,confidence:1});
        if(fs.existsSync(hold)){fs.rmSync(hold);while(!fs.existsSync(release))await new Promise(r=>setTimeout(r,20));content=fs.readFileSync(release,'utf8');fs.rmSync(release);}}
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
const messages = async (threadId: string) => (await api("GET", `/api/threads/${threadId}/messages?limit=200`)).body.messages as any[];
const busy = async (id: string) => (await api("GET", "/api/bots?messages=0")).body.bots.find((bot: any) => bot.id === id)?.busy;
const say = (bot: { id: string; threadId: string }, text: string, sendId: string) => api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text, sendId });
const forget = (phrase: string) => api("POST", "/api/memory/action", { action: "notes-forget", phrase, idempotencyKey: `${Date.now()}-${randomUUID()}` });
/** What the feedback classifier was sent (its user content: the bot turn and the owner message). */
const classifierCalls = (): string[] => {
  const file = join(fixture.info.dataDir, CALLS);
  return existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean).map(line => String((JSON.parse(line) as { user: string }).user)) : [];
};

/** The memory tables of messages.db (memory_*) with a row that holds `word` in any case. A table it cannot read counts as holding it. */
const memoryTablesWith = (word: string) => {
  const handle = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true });
  try {
    const names = (handle.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name LIKE 'memory\\_%' ESCAPE '\\'").all() as { name: string }[]).map(row => row.name);
    return names.filter(name => { try { return (handle.prepare(`SELECT * FROM "${name}"`).all() as unknown[]).some(row => JSON.stringify(row).toLowerCase().includes(word.toLowerCase())); } catch { return true; } });
  } finally { handle.close(); }
};

/** The classifier's drain sentinel. The learning connection takes one call at a time (memory/extract.ts withMemoryInferenceLease refuses a
 * second one while one is out), and a reaction's detection takes it in the task of the reaction's commit, before the reply is written
 * (message-db.ts observeCommitted -> learning-wiring.ts setFeedbackObserver queueMicrotask -> detectFeedback -> leasedFeedbackClassifier, no
 * await before the lease). The loopback keeps each call before it answers it, and the lease ends only after that answer. So once a later
 * reaction on a clean owner line reaches the loopback, every call an earlier reaction started is already kept. Each reaction patches the
 * row (toggleReaction), so it reacts again while the connection is still taken. It also stops as soon as `seen` holds (the failure the case
 * guards is already there to read; the connection may not take another call after it). Returns how many reactions it took, 0 when `seen`. */
const classifierDrained = async (threadId: string, messageId: string, text: string, seen: () => boolean): Promise<number> => {
  const sentinel = () => classifierCalls().filter(sent => sent.includes(text)).length;
  const before = sentinel();
  for (let round = 1; round <= 60; round++) {
    if (seen()) return 0;
    const reacted = await api("POST", `/api/threads/${threadId}/messages/${messageId}/reactions`, { emoji: "👀" });
    expect(reacted.status, "setup: the sentinel reaction landed").toBe(200);
    for (const until = Date.now() + 500; Date.now() < until; await new Promise(resolve => setTimeout(resolve, 25))) {
      if (seen()) return 0;
      if (sentinel() > before) return round;
    }
  }
  throw new Error("setup: the sentinel line never reached the classifier");
};
/** memory_jobs rows not settled yet (pending, leased or partial). */
const openJobs = () => {
  const handle = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true });
  try { return Number((handle.prepare("SELECT count(*) AS n FROM memory_jobs WHERE status IN ('pending','leased','partial')").get() as { n: number }).n); } finally { handle.close(); }
};
/** The learning connection takes one call at a time, and a feedback call that meets an extraction in flight is refused, not kept for later
 * (memory/extract.ts withMemoryInferenceLease "extractor-busy"). So an owner line whose classifier call a case waits for is said only when no
 * memory job can hold the connection; on a slow machine the job of the line before it still can. */
const learningIdle = () => expect.poll(() => openJobs(), { timeout: 30_000, interval: 100 }).toBe(0);
/** Memory saving's drain sentinel. A reaction's patch writes its source and its jobs in the patch's own transaction (message-db.ts
 * updateMessage -> memory/capture.ts captureMessage); what runs later works through memory_jobs. So an owner line said after the reaction,
 * holding a clean sentinel word, found in memory, with no job left pending, leased or partial, means all the reaction set off has run. */
const memoryDrained = async (bot: { id: string; threadId: string }, sentinel: string, sendId: string) => {
  const said = await say(bot, `Note the shed is at ${sentinel}.`, sendId);
  expect(said.status, "setup: the sentinel line was sent").toBe(202);
  await expect.poll(() => busy(bot.id), { timeout: 20_000 }).toBe(false);
  await expect.poll(() => ({ saved: memoryTablesWith(sentinel).length > 0, open: openJobs() }), { timeout: 30_000, interval: 100 }).toEqual({ saved: true, open: 0 });
};

beforeAll(async () => {
  fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: instrumentation(SERVER_DIR) });
  mkdirSync(join(fixture.info.dataDir, "ask"), { recursive: true });
  const proof = await api("GET", "/api/desktop-secret");
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.body.secret };
  const status = await api("GET", "/api/memory/status");
  const configured = await api("POST", "/api/memory/action", { action: "configure", extractorInstanceId: "learn", learning: { callsPerMinute: 60, ceiling: { input: 10_000_000, output: 2_000_000 } }, learningRevision: Number(status.body?.learning?.revision) });
  expect(configured.status, "setup: the loopback learning connection is selected").toBe(200);
}, 120_000);
afterAll(async () => { await fixture?.close(); });

posixOnly("Forget: the feedback classifier never gets a piece the Forget recorded", () => {
  it("a bot answer of two pieces, the first holding the word: the owner's feedback after the Forget sends the classifier the closing piece only", async () => {
    const word = "Gullreach";
    const created = await api("POST", "/api/bots", { name: "Feedback after Forget", modelSelection: { instanceId: "steers", model: "ask-1" } });
    expect(created.status).toBe(201);
    const bot = created.body.bot as { id: string; threadId: string };
    const said = [`The gate code is ${word}, noted.`, "Anything else?"];
    writeFileSync(join(askDir(), "reply-pieces.json"), JSON.stringify(said));
    const asked = await say(bot, "What did I tell you?", "feedback-forget-ask-1");
    expect(asked.status, `setup: the owner's question was sent (${JSON.stringify(asked.body).slice(0, 300)})`).toBe(202);
    await expect.poll(() => busy(bot.id), { timeout: 20_000 }).toBe(false);
    const pieces = (await messages(bot.threadId)).filter(message => message.role === "bot" && message.kind === "text").map(message => String(message.text ?? "")).filter(text => said.includes(text));
    const forgot = await forget(word);
    const before = classifierCalls().length;
    await learningIdle();
    const fed = await say(bot, "That's wrong, not what I asked.", "feedback-forget-said-1");
    expect(fed.status, `setup: the owner's feedback was sent (${JSON.stringify(fed.body).slice(0, 300)})`).toBe(202);
    await expect.poll(() => classifierCalls().length, { timeout: 30_000 }).toBeGreaterThan(before);
    const sent = classifierCalls().slice(before);
    console.info("FORGET-FEEDBACK-CLASSIFIER", JSON.stringify({ pieces, forgot: forgot.status, calls: sent.length, word: sent.filter(text => text.includes(word)).length, closing: sent.filter(text => text.includes("Anything else?")).length }));
    expect({ pieces, forgot: forgot.status }, "setup: the answer came in two pieces and the Forget was accepted")
      .toEqual({ pieces: said, forgot: 200 });
    expect(sent.filter(text => text.includes(word)), "no classifier call holds the forgotten word").toEqual([]);
    // not by dropping the turn: the classifier still read the closing piece the Forget did not record, and the owner's message
    expect(sent.every(text => text.includes("<bot_turn>\nAnything else?\n") && text.includes("That's wrong, not what I asked.")), "the classifier read the closing piece and the owner's words").toBe(true);
  }, 120_000);

  it("a tool row of the bot's turn holding the word: the owner's feedback after the Forget sends the classifier the turn without it", async () => {
    const word = "Brackenmoor";
    const created = await api("POST", "/api/bots", { name: "Tool row after Forget", modelSelection: { instanceId: "steers", model: "ask-1" } });
    expect(created.status).toBe(201);
    const bot = created.body.bot as { id: string; threadId: string };
    // the engine's one-shot files are shared: no other bot's turn (the reply to the feedback above) may still be running and take them
    await expect.poll(async () => ((await api("GET", "/api/bots?messages=0")).body.bots as any[]).some(other => other.busy), { timeout: 20_000 }).toBe(false);
    // the held turn, once released, runs one tool whose summary holds the word (the chat's tool row keeps it), then says a line without it
    writeFileSync(join(askDir(), "hold"), "");
    writeFileSync(join(askDir(), "tool-event.json"), JSON.stringify({ title: "notes_lookup", summary: `opening hours at ${word}` }));
    writeFileSync(join(askDir(), "reply.txt"), "Done, it is booked.");
    const asked = await say(bot, "Book the usual slot.", "feedback-forget-tool-ask-1");
    expect(asked.status, `setup: the owner's request was sent (${JSON.stringify(asked.body).slice(0, 300)})`).toBe(202);
    await expect.poll(() => existsSync(join(askDir(), "live")), { timeout: 20_000 }).toBe(true);
    writeFileSync(join(askDir(), "release"), "");
    await expect.poll(() => busy(bot.id), { timeout: 20_000 }).toBe(false);
    const rows = await messages(bot.threadId);
    const toolRows = rows.filter(message => message.kind === "activity" && JSON.stringify(message.tool ?? {}).includes(word)).length;
    const forgot = await forget(word);
    const after = await messages(bot.threadId);
    const feedback = "That's wrong, not the hours I asked for.";
    await learningIdle();
    const fed = await say(bot, feedback, "feedback-forget-tool-said-1");
    expect(fed.status, `setup: the owner's feedback was sent (${JSON.stringify(fed.body).slice(0, 300)})`).toBe(202);
    const ofFeedback = () => classifierCalls().filter(text => text.includes(feedback));
    await expect.poll(() => ofFeedback().length, { timeout: 30_000 }).toBeGreaterThan(0);
    const sent = ofFeedback();
    console.info("FORGET-FEEDBACK-TOOL-ROW", JSON.stringify({ toolRows, forgot: forgot.status, calls: sent.length, word: sent.filter(text => text.includes(word)).length }));
    expect({ toolRows, forgot: forgot.status, unchanged: JSON.stringify(after.filter(message => message.kind === "activity")) === JSON.stringify(rows.filter(message => message.kind === "activity")) },
      "setup: the turn wrote a tool row holding the word, the Forget was accepted and left the owner's tool row as it was").toEqual({ toolRows: 1, forgot: 200, unchanged: true });
    expect(sent.filter(text => text.includes(word)), "no classifier call holds the forgotten word").toEqual([]);
    // not by dropping the turn: the classifier still read the bot's line
    expect(sent.every(text => text.includes("<bot_turn>\nDone, it is booked.\n")), "the classifier read the bot's line").toBe(true);
  }, 120_000);

  it("a tool row whose name alone holds the word: the owner's feedback after the Forget sends the classifier the turn without it", async () => {
    const word = "Tarnwick";
    const created = await api("POST", "/api/bots", { name: "Tool name after Forget", modelSelection: { instanceId: "steers", model: "ask-1" } });
    expect(created.status).toBe(201);
    const bot = created.body.bot as { id: string; threadId: string };
    await expect.poll(async () => ((await api("GET", "/api/bots?messages=0")).body.bots as any[]).some(other => other.busy), { timeout: 20_000 }).toBe(false);
    // the tool's name holds the word, its summary does not; a name with a colon is spoken as "using a tool" (tts/speech-text.ts narrateTool), so the
    // name is the only field of the row that holds it
    writeFileSync(join(askDir(), "hold"), "");
    writeFileSync(join(askDir(), "tool-event.json"), JSON.stringify({ title: `${word}:lookup`, summary: "reading the notes" }));
    writeFileSync(join(askDir(), "reply.txt"), "Found it.");
    const asked = await say(bot, "Look up the usual.", "feedback-forget-toolname-ask-1");
    expect(asked.status, `setup: the owner's request was sent (${JSON.stringify(asked.body).slice(0, 300)})`).toBe(202);
    await expect.poll(() => existsSync(join(askDir(), "live")), { timeout: 20_000 }).toBe(true);
    writeFileSync(join(askDir(), "release"), "");
    await expect.poll(() => busy(bot.id), { timeout: 20_000 }).toBe(false);
    const rows = await messages(bot.threadId);
    const named = rows.filter(message => message.kind === "activity" && String(message.tool?.name ?? "").includes(word) && [message.tool?.summary, message.tool?.spoken].every(text => !String(text ?? "").toLowerCase().includes(word.toLowerCase()))).length;
    const forgot = await forget(word);
    const after = await messages(bot.threadId);
    const feedback = "That's wrong, not the one I meant.";
    await learningIdle();
    const fed = await say(bot, feedback, "feedback-forget-toolname-said-1");
    expect(fed.status, `setup: the owner's feedback was sent (${JSON.stringify(fed.body).slice(0, 300)})`).toBe(202);
    const ofFeedback = () => classifierCalls().filter(text => text.includes(feedback));
    await expect.poll(() => ofFeedback().length, { timeout: 30_000 }).toBeGreaterThan(0);
    const sent = ofFeedback();
    console.info("FORGET-FEEDBACK-TOOL-NAME", JSON.stringify({ named, forgot: forgot.status, calls: sent.length, word: sent.filter(text => text.includes(word)).length }));
    expect({ named, forgot: forgot.status, unchanged: JSON.stringify(after.filter(message => message.kind === "activity")) === JSON.stringify(rows.filter(message => message.kind === "activity")) },
      "setup: the turn wrote a tool row whose name alone holds the word (summary and spoken line clean), the Forget was accepted and left the owner's tool row as it was").toEqual({ named: 1, forgot: 200, unchanged: true });
    expect(sent.filter(text => text.includes(word)), "no classifier call holds the forgotten word").toEqual([]);
    // not by dropping the turn: the classifier still read the bot's line
    expect(sent.every(text => text.includes("<bot_turn>\nFound it.\n")), "the classifier read the bot's line").toBe(true);
  }, 120_000);

  it("an owner line the Forget recorded, read again after the Forget (a reaction on it): its words never go to the classifier", async () => {
    const word = "Quillmarsh";
    const created = await api("POST", "/api/bots", { name: "Reaction after Forget", modelSelection: { instanceId: "steers", model: "ask-1" } });
    expect(created.status).toBe(201);
    const bot = created.body.bot as { id: string; threadId: string };
    await expect.poll(async () => ((await api("GET", "/api/bots?messages=0")).body.bots as any[]).some(other => other.busy), { timeout: 20_000 }).toBe(false);
    const first = await say(bot, "Hello there.", "feedback-forget-react-ask-1");
    expect(first.status).toBe(202);
    await expect.poll(() => busy(bot.id), { timeout: 20_000 }).toBe(false);
    // an owner line, clean and read as feedback too, said before the word so no turn it reads holds it: the drain sentinel after the
    // Forget (classifierDrained)
    const clean = "That's wrong, the shed door is painted blue.";
    await learningIdle();
    expect((await say(bot, clean, "feedback-forget-react-clean-1")).status).toBe(202);
    await expect.poll(() => classifierCalls().filter(text => text.includes(clean)).length, { timeout: 30_000 }).toBeGreaterThan(0);
    await expect.poll(() => busy(bot.id), { timeout: 20_000 }).toBe(false);
    // the owner's line holds the word and reads as feedback: the classifier says "not feedback", so no feedback record is kept for it
    const line = `That's wrong, the gate code is ${word}.`;
    await learningIdle();
    const said = await say(bot, line, "feedback-forget-react-said-1");
    expect(said.status).toBe(202);
    const ofLine = () => classifierCalls().filter(text => text.includes(line));
    // positive control: before the Forget, the classifier request is made and holds the word
    await expect.poll(() => ofLine().length, { timeout: 30_000 }).toBeGreaterThan(0);
    await expect.poll(() => busy(bot.id), { timeout: 20_000 }).toBe(false);
    const thread = await messages(bot.threadId);
    const owned = thread.find(message => message.role === "user" && message.text === line);
    const sentinel = thread.find(message => message.role === "user" && message.text === clean);
    const forgot = await forget(word);
    const withWord = () => classifierCalls().filter(text => text.includes(word)).length;
    // the learning connection is shared with extraction and grounding (memory/extract.ts): no memory job may hold it when the reaction lands,
    // or the reaction's call would be refused as busy and never sent, and the case would pass with the bug there
    await expect.poll(() => openJobs(), { timeout: 30_000, interval: 100 }).toBe(0);
    const before = withWord(), lineBefore = ofLine().length;
    const reacted = await api("POST", `/api/threads/${bot.threadId}/messages/${owned?.id}/reactions`, { emoji: "👍" });
    // drained: a reaction on the clean line, made after this one, reached the classifier (or a call after the Forget already holds the word)
    const rounds = await classifierDrained(bot.threadId, String(sentinel?.id), clean, () => withWord() > before);
    console.info("FORGET-FEEDBACK-REACTION", JSON.stringify({ control: before, owned: Boolean(owned), forgot: forgot.status, reacted: reacted.status, sentinelRounds: rounds, after: withWord() - before, ofLineAfter: ofLine().length - lineBefore }));
    expect({ owned: Boolean(owned), forgot: forgot.status, reacted: reacted.status }, "setup: the owner's line was found, the Forget was accepted and the reaction landed").toEqual({ owned: true, forgot: 200, reacted: 200 });
    expect(withWord() - before, "no classifier call after the Forget holds the forgotten word").toBe(0);
  }, 120_000);

  it("a failed tool row whose error details hold the word: a reaction on it after the Forget never puts the word back into memory", async () => {
    const word = "Ferncastle";
    const created = await api("POST", "/api/bots", { name: "Tool error after Forget", modelSelection: { instanceId: "steers", model: "ask-1" } });
    expect(created.status).toBe(201);
    const bot = created.body.bot as { id: string; threadId: string };
    await expect.poll(async () => ((await api("GET", "/api/bots?messages=0")).body.bots as any[]).some(other => other.busy), { timeout: 20_000 }).toBe(false);
    // the held turn, once released, runs one tool that fails: its name and summary are clean, its error details hold the word
    writeFileSync(join(askDir(), "hold"), "");
    writeFileSync(join(askDir(), "tool-event.json"), JSON.stringify({ title: "calendar_lookup", summary: "reading the calendar", error: `no calendar named ${word}` }));
    writeFileSync(join(askDir(), "reply.txt"), "That did not work.");
    const asked = await say(bot, "Check my calendar.", "feedback-forget-toolerr-ask-1");
    expect(asked.status, `setup: the owner's request was sent (${JSON.stringify(asked.body).slice(0, 300)})`).toBe(202);
    await expect.poll(() => existsSync(join(askDir(), "live")), { timeout: 20_000 }).toBe(true);
    writeFileSync(join(askDir(), "release"), "");
    await expect.poll(() => busy(bot.id), { timeout: 20_000 }).toBe(false);
    const toolRow = (await messages(bot.threadId)).find(message => message.kind === "activity" && message.tool?.name === "calendar_lookup");
    // positive control: before the Forget the failed tool row's error details are a memory source (memory/capture.ts tool-outcome text)
    await expect.poll(() => memoryTablesWith(word).length, { timeout: 20_000 }).toBeGreaterThan(0);
    const forgot = await forget(word);
    const afterForget = memoryTablesWith(word);
    const reacted = await api("POST", `/api/threads/${bot.threadId}/messages/${toolRow?.id}/reactions`, { emoji: "👍" });
    // drained: an owner line said after the reaction is in memory and no memory job is left open
    await memoryDrained(bot, "Saltmeadow", "feedback-forget-toolerr-sentinel-1");
    const afterReaction = memoryTablesWith(word);
    console.info("FORGET-TOOL-ERROR-RECAPTURE", JSON.stringify({ errorDetails: String(toolRow?.tool?.errorDetails ?? "").includes(word), forgot: forgot.status, reacted: reacted.status, afterForget, afterReaction }));
    expect({ errorDetails: String(toolRow?.tool?.errorDetails ?? "").includes(word), ok: toolRow?.tool?.ok, forgot: forgot.status, reacted: reacted.status, afterForget },
      "setup: the failed tool row keeps the word in its error details, the Forget was accepted and cleared memory, the reaction landed").toEqual({ errorDetails: true, ok: false, forgot: 200, reacted: 200, afterForget: [] });
    expect(afterReaction, "no memory table holds the forgotten word after the reaction").toEqual([]);
  }, 120_000);

  it("a failed tool row whose name alone holds the word: a reaction on it after the Forget never puts the word back into memory", async () => {
    const word = "Heronsgate";
    const created = await api("POST", "/api/bots", { name: "Tool name memory after Forget", modelSelection: { instanceId: "steers", model: "ask-1" } });
    expect(created.status).toBe(201);
    const bot = created.body.bot as { id: string; threadId: string };
    await expect.poll(async () => ((await api("GET", "/api/bots?messages=0")).body.bots as any[]).some(other => other.busy), { timeout: 20_000 }).toBe(false);
    // the held turn, once released, runs one tool that fails: its name holds the word, its summary and error details do not; a name with a colon
    // is spoken as "using a tool" (tts/speech-text.ts narrateTool), so the name is the only field of the row that holds it
    writeFileSync(join(askDir(), "hold"), "");
    writeFileSync(join(askDir(), "tool-event.json"), JSON.stringify({ title: `${word}:lookup`, summary: "reading the map", error: "no such place" }));
    writeFileSync(join(askDir(), "reply.txt"), "That did not work either.");
    const asked = await say(bot, "Find the usual place.", "feedback-forget-toolname-mem-ask-1");
    expect(asked.status, `setup: the owner's request was sent (${JSON.stringify(asked.body).slice(0, 300)})`).toBe(202);
    await expect.poll(() => existsSync(join(askDir(), "live")), { timeout: 20_000 }).toBe(true);
    writeFileSync(join(askDir(), "release"), "");
    await expect.poll(() => busy(bot.id), { timeout: 20_000 }).toBe(false);
    const toolRow = (await messages(bot.threadId)).find(message => message.kind === "activity" && String(message.tool?.name ?? "").includes(word));
    const nameOnly = [toolRow?.tool?.summary, toolRow?.tool?.spoken, toolRow?.tool?.errorDetails, toolRow?.text].every(text => !String(text ?? "").toLowerCase().includes(word.toLowerCase()));
    // positive control: before the Forget the failed tool row's name is a memory source (memory/capture.ts tool-outcome text and action label)
    await expect.poll(() => memoryTablesWith(word).length, { timeout: 20_000 }).toBeGreaterThan(0);
    const forgot = await forget(word);
    const afterForget = memoryTablesWith(word);
    const reacted = await api("POST", `/api/threads/${bot.threadId}/messages/${toolRow?.id}/reactions`, { emoji: "👍" });
    // drained: as the error-details case above
    await memoryDrained(bot, "Brackenholt", "feedback-forget-toolname-sentinel-1");
    const afterReaction = memoryTablesWith(word);
    console.info("FORGET-TOOL-NAME-RECAPTURE", JSON.stringify({ found: Boolean(toolRow), nameOnly, forgot: forgot.status, reacted: reacted.status, afterForget, afterReaction }));
    expect({ found: Boolean(toolRow), nameOnly, ok: toolRow?.tool?.ok, forgot: forgot.status, reacted: reacted.status, afterForget },
      "setup: the failed tool row holds the word in its name alone, the Forget was accepted and cleared memory, the reaction landed").toEqual({ found: true, nameOnly: true, ok: false, forgot: 200, reacted: 200, afterForget: [] });
    expect(afterReaction, "no memory table holds the forgotten word after the reaction").toEqual([]);
  }, 120_000);

  it("a Forget that lands while the classifier call about an owner line is out: nothing is kept from its answer", async () => {
    const word = "Pellmoor", control = "Ashcombe";
    const make = async (name: string) => {
      const created = await api("POST", "/api/bots", { name, modelSelection: { instanceId: "steers", model: "ask-1" } });
      expect(created.status).toBe(201);
      return created.body.bot as { id: string; threadId: string };
    };
    const bot = await make("Forget during feedback"), other = await make("Feedback sentinel");
    await expect.poll(async () => ((await api("GET", "/api/bots?messages=0")).body.bots as any[]).some(one => one.busy), { timeout: 20_000 }).toBe(false);
    const sayIdle = async (one: { id: string; threadId: string }, text: string, sendId: string) => {
      expect((await say(one, text, sendId)).status).toBe(202);
      await expect.poll(() => busy(one.id), { timeout: 20_000 }).toBe(false);
      return String((await messages(one.threadId)).find(message => message.role === "user" && message.text === text)?.id);
    };
    await sayIdle(bot, "Hello there.", "feedback-forget-late-ask-1");
    await sayIdle(other, "Hello there.", "feedback-forget-late-ask-2");
    // both owner lines are said and classified first ("not feedback", nothing kept); the call held is the one a later reaction makes, the
    // line's only detection from then on (a line's own write and patches each ask once, and one refused as busy is decided without the model)
    const controlLine = `That's wrong, the gate code is ${control}.`, line = `That's wrong, the gate code is ${word}.`;
    const controlId = await sayIdle(bot, controlLine, "feedback-forget-late-control-1");
    await learningIdle();
    const lineId = await sayIdle(bot, line, "feedback-forget-late-said-1");
    await expect.poll(() => classifierCalls().filter(text => text.includes(line)).length, { timeout: 30_000 }).toBeGreaterThan(0);
    const feedbackOn = (messageId: string) => {
      const handle = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true });
      try { return handle.prepare("SELECT state, confidence FROM memory_feedback WHERE message_id=?").all(messageId) as { state: string; confidence: number }[]; } finally { handle.close(); }
    };
    // the drain sentinel: a fresh clean line in the other chat reaching the classifier. One call at a time (classifierDrained), so the held
    // call has been answered and what detectFeedback does after the answer (no further wait) is done. A fresh line each round: a line whose
    // call was refused as busy is decided without the model and is not asked again.
    let round = 0;
    const drained = async () => {
      for (const until = Date.now() + 30_000; Date.now() < until;) {
        const clean = `That's wrong, the shed door is painted green ${++round}.`;
        await sayIdle(other, clean, `feedback-forget-late-sentinel-${round}`);
        for (const wait = Date.now() + 2_000; Date.now() < wait; await new Promise(resolve => setTimeout(resolve, 25))) if (classifierCalls().some(text => text.includes(clean))) return round;
      }
      throw new Error("setup: no sentinel line reached the classifier");
    };
    // the reaction's call is held; the classifier then answers "feedback on the turn" (confidence 1: stage 1 alone never gives 1)
    const heldReaction = async (messageId: string, text: string) => {
      await expect.poll(() => openJobs(), { timeout: 30_000, interval: 100 }).toBe(0);
      const asked = classifierCalls().filter(sent => sent.includes(text)).length;
      writeFileSync(join(fixture.info.dataDir, "fb-hold"), "");
      const reacted = await api("POST", `/api/threads/${bot.threadId}/messages/${messageId}/reactions`, { emoji: "👍" });
      expect(reacted.status, "setup: the reaction landed").toBe(200);
      await expect.poll(() => classifierCalls().filter(sent => sent.includes(text)).length, { timeout: 30_000 }).toBeGreaterThan(asked);
    };
    const answer = JSON.stringify({ isFeedback: true, target: "turn", polarity: "-", strength: 2, correction: null, confidence: 1 });
    // positive control: with no Forget, the held answer is kept as feedback on its line
    await heldReaction(controlId, controlLine);
    writeFileSync(join(fixture.info.dataDir, "fb-release"), answer);
    await drained();
    expect(feedbackOn(controlId), "setup: an answer with no Forget is kept as feedback on its line").toEqual([{ state: expect.any(String), confidence: 1 }]);
    // the case: the Forget lands while the call about the line holding the word is out, then the classifier answers
    expect(feedbackOn(lineId), "setup: nothing is kept on the line before its call").toEqual([]);
    await heldReaction(lineId, line);
    const forgot = await forget(word);
    const afterForget = memoryTablesWith(word);
    writeFileSync(join(fixture.info.dataDir, "fb-release"), answer);
    const rounds = await drained();
    const kept = { feedback: feedbackOn(lineId), tables: memoryTablesWith(word) };
    console.info("FORGET-FEEDBACK-LATE", JSON.stringify({ control: feedbackOn(controlId), forgot: forgot.status, afterForget, sentinelRounds: rounds, kept }));
    expect({ forgot: forgot.status, afterForget }, "setup: the Forget was accepted while the call was out and cleared memory").toEqual({ forgot: 200, afterForget: [] });
    expect(kept, "nothing is kept from the classifier's answer about the forgotten line").toEqual({ feedback: [], tables: [] });
  }, 180_000);

  it("an owner line the Forget recorded, patched by a reaction after the Forget: its window is cut again without the word (memcore chat-window index)", async () => {
    // Opus r33 M2: a reaction patches the row, which marks its window to be cut again (message-db.ts -> memcore/chat-windows.ts chatRowCommitted);
    // the cut reads the line again, so only the Forget's record keeps the word out of the core's index
    const word = "Thornwick", late = "Wintercombe";
    const created = await api("POST", "/api/bots", { name: "Window after Forget", modelSelection: { instanceId: "steers", model: "ask-1" } });
    expect(created.status).toBe(201);
    const bot = created.body.bot as { id: string; threadId: string };
    const line = `Remember the boathouse key is under ${word}.`;
    expect((await say(bot, line, "feedback-forget-window-said-1")).status).toBe(202);
    await expect.poll(() => busy(bot.id), { timeout: 20_000 }).toBe(false);
    // positive control: the line is in the index before the Forget, so a 0 after it is the Forget's doing
    await expect.poll(() => windowTerm(word), { timeout: 30_000, interval: 100 }).toBeGreaterThan(0);
    const owned = (await messages(bot.threadId)).find(message => message.role === "user" && message.text === line);
    const forgot = await forget(word);
    await expect.poll(() => windowTerm(word), { timeout: 30_000, interval: 100 }).toBe(0);
    const reacted = await api("POST", `/api/threads/${bot.threadId}/messages/${owned?.id}/reactions`, { emoji: "👍" });
    // drained: a later owner line in the same window (bucket of 16 seq) reaches the index, so that window was cut after the reaction's patch
    expect((await say(bot, `Note the shed is at ${late}.`, "feedback-forget-window-late-1")).status).toBe(202);
    await expect.poll(() => windowTerm(late), { timeout: 30_000, interval: 100 }).toBeGreaterThan(0);
    const after = { windows: windowsOf(bot.threadId), word: windowTerm(word) };
    console.info("FORGET-FEEDBACK-WINDOW", JSON.stringify({ owned: Boolean(owned), forgot: forgot.status, reacted: reacted.status, after }));
    expect({ owned: Boolean(owned), forgot: forgot.status, reacted: reacted.status, windows: after.windows }, "setup: the line was found, the Forget and the reaction landed, one window").toEqual({ owned: true, forgot: 200, reacted: 200, windows: 1 });
    expect(after.word, "the window cut after the reaction holds no posting of the forgotten word").toBe(0);
  }, 120_000);

  // feedback.ts prospectTexts: a line in the chat that is not the owner's (an unproven send, origin "unproven") is prospect wording, and a
  // lesson that repeats it is refused while the bot may not learn from prospects (learnable.ts admitLessonText). This Forget leaves that
  // line out of what the classifier is sent; it must not also take it out of that comparison, which sends and keeps nothing of it.
  it("a non-owner line the Forget recorded still keeps its wording out of a lesson (prospect check after the Forget)", async () => {
    const word = "Marrowdale";
    const make = async (name: string) => {
      const created = await api("POST", "/api/bots", { name, modelSelection: { instanceId: "steers", model: "ask-1" } });
      expect(created.status).toBe(201);
      return created.body.bot as { id: string; threadId: string };
    };
    const bot = await make("Prospect after Forget"), control = await make("Prospect control");
    await expect.poll(async () => ((await api("GET", "/api/bots?messages=0")).body.bots as any[]).some(one => one.busy), { timeout: 20_000 }).toBe(false);
    const sayIdle = async (one: { id: string; threadId: string }, text: string, sendId: string) => {
      expect((await say(one, text, sendId)).status).toBe(202);
      await expect.poll(() => busy(one.id), { timeout: 20_000 }).toBe(false);
      return String((await messages(one.threadId)).find(message => message.role === "user" && message.text === text)?.id);
    };
    const lessonsWith = (botId: string, text: string) => {
      const handle = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true });
      try { return (handle.prepare("SELECT text, state FROM memory_lessons WHERE bot_id=? AND instr(lower(text), lower(?))>0").all(botId, text) as { text: string; state: string }[]).length; } finally { handle.close(); }
    };
    const feedbackOn = (messageId: string) => {
      const handle = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true });
      try { return (handle.prepare("SELECT state FROM memory_feedback WHERE message_id=?").all(messageId) as { state: string }[]).map(row => row.state); } finally { handle.close(); }
    };
    const clause = "Ship the parcel through freight lanes next time.", line = `That's wrong. ${clause}`, learned = "parcel through freight lanes";
    // the classifier's next call is answered "feedback on the turn" with the owner's own correction clause (located by its offsets)
    const answer = JSON.stringify({ isFeedback: true, target: "turn", polarity: "-", strength: 2, correction: clause, correctionStart: line.indexOf(clause), correctionEnd: line.length, confidence: 1 });
    // the drain sentinel: a fresh clean complaint in the control chat reaching the classifier (one call at a time, classifierDrained), so the
    // answered call and what detectFeedback does after it without a further wait (the feedback row, then the lesson) are done
    let round = 0;
    const drained = async () => {
      for (const until = Date.now() + 30_000; Date.now() < until;) {
        const clean = `That's wrong, the shed door is painted blue ${++round}.`;
        await sayIdle(control, clean, `prospect-forget-sentinel-${round}`);
        for (const wait = Date.now() + 2_000; Date.now() < wait; await new Promise(resolve => setTimeout(resolve, 25))) if (classifierCalls().some(text => text.includes(clean))) return round;
      }
      throw new Error("setup: no sentinel line reached the classifier");
    };
    const correct = async (one: { id: string; threadId: string }, sendId: string) => {
      await expect.poll(() => openJobs(), { timeout: 30_000, interval: 100 }).toBe(0);
      writeFileSync(join(fixture.info.dataDir, "fb-hold"), "");
      writeFileSync(join(fixture.info.dataDir, "fb-release"), answer);
      const id = await sayIdle(one, line, sendId);
      await expect.poll(() => feedbackOn(id), { timeout: 30_000 }).not.toEqual([]);
      await drained();
      return id;
    };
    // positive control: with no prospect line in the chat, the same correction becomes a lesson
    await sayIdle(control, "Hello there.", "prospect-forget-control-1");
    await correct(control, "prospect-forget-control-2");
    expect(lessonsWith(control.id, learned), "setup: the correction alone is learned").toBe(1);
    // the case: a line sent without the desktop proof holds the word and the same wording; the Forget records it; then the correction
    const sent = await fetch(`${fixture.info.url}/api/bots/${bot.id}/messages`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ threadId: bot.threadId, text: `Please ship the parcel through ${word} freight lanes.`, sendId: "prospect-forget-unproven-1" }) });
    expect(sent.status, "setup: the unproven line was taken").toBe(202);
    await expect.poll(() => busy(bot.id), { timeout: 20_000 }).toBe(false);
    const origins = () => {
      const handle = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true });
      try { return (handle.prepare("SELECT json FROM messages WHERE thread_id=? ORDER BY rowid").all(bot.threadId) as { json: string }[]).map(row => JSON.parse(row.json)).filter(m => m.role === "user" && String(m.text).includes(word)).map(m => m.origin ?? null); } finally { handle.close(); }
    };
    expect(origins(), "setup: the line is in the chat and is not the owner's").toEqual(["unproven"]);
    await sayIdle(bot, "Hello there.", "prospect-forget-said-1");
    const forgot = await forget(word);
    expect(forgot.status, "setup: the Forget was accepted").toBe(200);
    const asked = classifierCalls().length;
    const id = await correct(bot, "prospect-forget-said-2");
    const sentAfter = classifierCalls().slice(asked);
    const kept = { feedback: feedbackOn(id), lessons: lessonsWith(bot.id, learned), wordSent: sentAfter.some(text => text.includes(word)), tables: memoryTablesWith(word) };
    console.info("FORGET-FEEDBACK-PROSPECT", JSON.stringify({ forgot: forgot.body, kept }));
    expect({ feedback: kept.feedback.length, wordSent: kept.wordSent, tables: kept.tables }, "setup: the correction was taken as feedback, the classifier was never sent the word, no table holds it").toEqual({ feedback: 1, wordSent: false, tables: [] });
    expect(kept.lessons, "a lesson repeating the forgotten non-owner line's wording is still refused").toBe(0);
  }, 180_000);
});

/** Postings of `term` in the core's chat-window index (memcore.db win_fts), any place: its tokens are "p" + 16 hex of the place + "x" + the
 * term's UTF-8 in hex (memcore/chat-windows.ts scoped). -1 when the file or table is not there, so a build without it fails on the value. */
const windowTerm = (term: string) => {
  const file = join(fixture.info.dataDir, "memcore.db");
  if (!existsSync(file)) return -1;
  const handle = new DatabaseSync(file, { readOnly: true });
  try {
    handle.exec("CREATE VIRTUAL TABLE temp.win_vocab USING fts5vocab(main, win_fts, row)");
    const hex = Buffer.from(term.toLowerCase(), "utf8").toString("hex");
    return Number((handle.prepare("SELECT coalesce(sum(cnt),0) AS n FROM temp.win_vocab WHERE substr(term,18)=?").get(`x${hex}`) as { n: number }).n);
  } catch { return -1; } finally { handle.close(); }
};
/** Windows of one chat in the core file (-1: no table). */
const windowsOf = (threadId: string) => {
  const file = join(fixture.info.dataDir, "memcore.db");
  if (!existsSync(file)) return -1;
  const handle = new DatabaseSync(file, { readOnly: true });
  try { return Number((handle.prepare("SELECT count(*) AS n FROM win WHERE thread=?").get(threadId) as { n: number }).n); } catch { return -1; } finally { handle.close(); }
};
