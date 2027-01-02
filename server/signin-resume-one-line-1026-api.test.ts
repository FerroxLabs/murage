// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// 1.0.26 H201 (cardtwice; first numbered H134, renumbered by MAIN-RULING ROW NUMBERS). Owners: lane q1026-cardtwice owns this witness and the resume's send in server/index.ts (resumeStoppedSend);
// server/engine-signin-resume.ts stays with the signin-resume owners, the queue drain (steer-queue.ts, drainQueuedSends) with the send owners.
//
// One press = one line and one answer to the bot. The engine is signed out, the owner sends a line or presses a question card's answer, the
// turn stops needing sign-in. The owner signs in (POST /api/engine-signin-probe {signedIn:true}) and Murage runs the stopped line once:
// from where it already is in the chat, never as a second copy of the owner's line. Real server, real routes, in-process fixture engines.
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { raiseLevel } from "./testing/raise-level.ts";
import { fixtureMessageEvidence } from "./testing/display-fixture.ts";
import { TURN_INTERRUPTED_NOTE, TURN_STOPPED_NOTE } from "./turn-outcome.ts";
import { writeWhole } from "./testing/whole-file.ts";

const REPLY = "Hello from late";
let fixture: VerificationServer, headers: Record<string, string>;
const api = async (method: string, path: string, body?: unknown) => {
  const response = await fetch(`${fixture.info.url}${path}`, { method, headers: { "content-type": "application/json", ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await response.text();
  return { status: response.status, body: (text ? JSON.parse(text) : {}) as any };
};
const ok = async (method: string, path: string, body?: unknown) => {
  const reply = await api(method, path, body);
  expect(reply.status, `${method} ${path} ${JSON.stringify(reply.body).slice(0, 300)}`).toBeLessThan(300);
  return reply.body;
};
const messages = async (threadId: string) => (await ok("GET", `/api/threads/${threadId}/messages?limit=200`)).messages as any[];
const shape = (all: any[]) => JSON.stringify(all.map(m => [m.role, m.tool?.name ?? null, String(m.text ?? "").slice(0, 60)]));
const busy = async (id: string) => (await ok("GET", "/api/bots?messages=0")).bots.find((bot: any) => bot.id === id)?.busy;
const askDir = () => join(fixture.info.dataDir, "ask");
const flag = () => join(fixture.info.dataDir, "signedout-flag");
/** What the signed-out engine was handed, one row per sendTurn, for one chat. */
const handed = (threadId: string) => {
  const file = join(fixture.info.dataDir, "signin-dump");
  return existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line) as { threadId: string; prompt?: boolean; tool?: boolean }).filter(row => row.threadId === threadId && !row.prompt && !row.tool).length : 0;
};
/** The prompts the engine was actually written (prompt rows carry the frame: system, memory context and request), one chat. */
const prompts = (threadId: string) => {
  const file = join(fixture.info.dataDir, "signin-dump");
  return existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line) as { prompt?: boolean; threadId: string; frame?: string }).filter(row => row.prompt && row.threadId === threadId) : [];
};
const count = (haystack: string, needle: string) => haystack.split(needle).length - 1;
const SIGNED_IN_NOTE = "You are signed in again, so Murage sent your message again.";
const notes = (all: any[]) => all.filter(m => m.tool?.name === SIGNED_IN_NOTE).length;
/** The stored receipts (read-only): every attempt of the chat, and the replay exclusions. */
const stored = (threadId: string) => {
  const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true });
  try {
    return {
      attempts: db.prepare("SELECT attempt_id, send_id, phase, terminal_outcome, message_id FROM send_attempts WHERE thread_id=?").all(threadId) as Array<{ attempt_id: string; send_id: string; phase: string; terminal_outcome: string | null; message_id: string | null }>,
      exclusions: db.prepare("SELECT message_id, attempt_id FROM send_replay_exclusions WHERE thread_id=?").all(threadId) as Array<{ message_id: string; attempt_id: string }>,
      sends: db.prepare("SELECT send_id, status, message_id, existing_message_id FROM owner_sends WHERE thread_id=?").all(threadId) as Array<{ send_id: string | null; status: string; message_id: string | null; existing_message_id: string | null }>,
      index: Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='index' AND name='send_attempts_message'").get()),
    };
  } finally { db.close(); }
};
const liveTurnId = () => existsSync(join(askDir(), "live")) ? readFileSync(join(askDir(), "live"), "utf8") : null;
const settle = (ms = 1500) => new Promise(resolve => setTimeout(resolve, ms));
const probe = () => ok("POST", "/api/engine-signin-probe", { instanceId: "late", signedIn: true });
const probe2 = () => ok("POST", "/api/engine-signin-probe", { instanceId: "lateh", signedIn: true });
const stopped = async (bot: { id: string; threadId: string }) => {
  await expect.poll(async () => (await messages(bot.threadId)).some(m => String(m.tool?.name ?? "").startsWith("error:")), { timeout: 20000 }).toBe(true);
  await expect.poll(() => busy(bot.id), { timeout: 20000 }).toBe(false);
  await settle(500);
};

async function newBot(name: string, instanceId: string, model: string) {
  const bot = (await ok("POST", "/api/bots", { name, modelSelection: { instanceId, model } })).bot as { id: string; threadId: string };
  await ok("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false });
  return bot;
}
async function refreshHeaders() {
  const proof = await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string };
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
}

async function crashAndRestart() {
  const child = fixture.child;
  const exited = new Promise(resolve => child.once("exit", resolve));
  expect(child.kill("SIGKILL")).toBe(true);
  await exited;
  await fixture.restart();
  await refreshHeaders();
}

const toLate = (bot: { id: string }) => ok("PATCH", `/api/bots/${bot.id}`, { modelSelection: { instanceId: "late", model: "late-1" } });
const CALL = { questions: [
  { question: "Who should the shop call?", options: [{ label: "Nobody" }], allowOther: true },
  { question: "When should it call?", options: [{ label: "Today" }], allowOther: true },
] };
/** A bot on the asking fixture engine asks a two-part question card, then its turn ends: the card waits for the owner's press. */
async function askedCard(name: string) {
  const bot = await newBot(name, "asks", "ask-1");
  expect((await raiseLevel((m, p, b) => api(m, p, b), bot.id, { fullAccess: true, acknowledgeFullAccess: true, noLimits: true, acknowledgeNoLimits: true })).status).toBe(200);
  for (const file of ["hold", "live", "release", "agents-env.json"]) rmSync(join(askDir(), file), { force: true });
  writeFileSync(join(askDir(), "hold"), "");
  await ok("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: `Plan the call (${name})` });
  await expect.poll(liveTurnId, { timeout: 15000 }).not.toBeNull();
  await expect.poll(() => existsSync(join(askDir(), "agents-env.json")), { timeout: 15000 }).toBe(true);
  const turnId = liveTurnId()!;
  const env = JSON.parse(readFileSync(join(askDir(), "agents-env.json"), "utf8")) as Record<string, string>;
  const asked = await fetch(`${fixture.info.url}/api/internal/ask-user`, { method: "POST", headers: { authorization: `Bearer ${env.MURAGE_COMMS_TOKEN}`, "content-type": "application/json" }, body: JSON.stringify(CALL) });
  expect(asked.status).toBe(201);
  writeFileSync(join(askDir(), "release"), turnId);
  await expect.poll(() => busy(bot.id), { timeout: 20000 }).toBe(false);
  rmSync(join(askDir(), "hold"), { force: true });
  // the request and question ids are read from the stored card (the chat projection shows the owner no ids)
  const card = (fixtureMessageEvidence(join(fixture.info.dataDir, "messages.db"), await messages(bot.threadId)) as any[]).find(m => m.card?.answerAsSend && m.card?.questions?.length === 2)?.card;
  expect(card, shape(await messages(bot.threadId))).toBeTruthy();
  return { ...bot, requestId: card.requestId as string, ids: (card.questions as { id: string }[]).map(q => q.id) };
}

/** One row per way an owner line reaches a signed-out engine and is run again by the sign-in (SITES.md). */
const ROWS = [
  {
    site: "typed send (POST /api/bots/:id/messages)",
    stop: async (caseName = "typed") => {
      const bot = await newBot("Types", "late", "late-1");
      const words = `say hello once (${caseName})`;
      await ok("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: words });
      return { bot, words, line: (text: string) => text === words };
    },
  },
  {
    site: "question card answer (POST /api/threads/:id/respond)",
    stop: async (caseName = "card") => {
      const card = await askedCard("Presses");
      await toLate(card);
      const words = `The bakery (${caseName})`;
      const answers = [{ id: card.ids[0], selected: [], other: words }, { id: card.ids[1], selected: [], other: "Today" }];
      const pressed = await api("POST", `/api/threads/${card.threadId}/respond`, { requestId: card.requestId, behavior: "answer", answers });
      expect(pressed.status, JSON.stringify(pressed.body)).toBe(200);
      return { bot: card as { id: string; threadId: string }, words, line: (text: string) => text.includes("Who should the shop call?") && text.includes(words) };
    },
  },
] as const;

describe.skipIf(process.platform === "win32")("1.0.26 H201: a line stopped by a signed-out engine runs once after sign-in, as the one line it already is", () => {
  beforeAll(async () => {
    fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: `
      const fs=await import('node:fs'); const path=await import('node:path');
      const {BUILT_IN_DRIVERS}=await import(${JSON.stringify(pathToFileURL(join(process.cwd(), "server/drivers/builtIn.ts")).href)});
      const {makeLateTerminalDriver}=await import(${JSON.stringify(pathToFileURL(join(process.cwd(), "server/testing/fake-late-terminal-driver.ts")).href)});
      const {makeAskDriver}=await import(${JSON.stringify(pathToFileURL(join(process.cwd(), "server/testing/fake-ask-driver.ts")).href)});
      const dir=process.env.MURAGE_DATA_DIR;
      const driver=makeLateTerminalDriver();
      const create=driver.create.bind(driver);
      driver.create=async input=>{
        const instance=await create(input);
        if(input.instanceId==='lates'){
          const on=instance.adapter.onEvent.bind(instance.adapter);
          instance.adapter.onEvent=listener=>on((event,source)=>listener(event.type==='turn.completed'&&event.stopReason==='interrupted'?{...event,ok:true,stopReason:'cancelled'}:event,source));
        }
        if(input.instanceId==='latet'){
          const on=instance.adapter.onEvent.bind(instance.adapter), gate=path.join(dir,'auth-terminal');
          instance.adapter.onEvent=listener=>on((event,source)=>{
            if(event.type!=='turn.completed'||event.stopReason!=='auth_required'||fs.existsSync(gate))return listener(event,source);
            fs.writeFileSync(gate+'.waiting','');
            const timer=setInterval(()=>{if(fs.existsSync(gate)){clearInterval(timer);if(fs.existsSync(gate+'.tool'))listener({...event,eventId:event.eventId+'-tool',type:'item.completed',itemType:'tool',itemId:'late-tool',title:'late tool',ok:true},source);listener(event,source);}},25);
            timer.unref();
          });
        }
        return instance;
      };
      BUILT_IN_DRIVERS.push(driver); BUILT_IN_DRIVERS.push(makeAskDriver());
      // Item 2 (STORE LEVEL, no route opens a question here): 'open-question' names a chat ({threadId, botId}); an owner question opens
      // there through the real decision store (records.insertRecord on the server's db), after the stopped line, with no newer owner line.
      const {insertRecord}=await import(${JSON.stringify(pathToFileURL(join(process.cwd(), "server/decision/records.ts")).href)});
      const {database}=await import(${JSON.stringify(pathToFileURL(join(process.cwd(), "server/database.ts")).href)});
      const asked=path.join(dir,'open-question');
      setInterval(()=>{
        if(!fs.existsSync(asked))return;
        const {threadId,botId}=JSON.parse(fs.readFileSync(asked,'utf8'));const id='w-question-'+threadId;
        insertRecord(database(),{id,source_kind:'engine',service:null,thread_id:threadId,request_key:id,request_id:id,bot_id:botId,generation:null,actor_kind:'owner',actor_via:'desktop',level:'ask',why:'question',
          evidence:JSON.stringify({action:{questions:[{id:'q1',header:'Colour',question:'Which colour?',options:[{label:'Red',description:''},{label:'Blue',description:''}],multiSelect:false,allowOther:true}]}}),
          registration_hash:id,deny_rev:'0',input_hash:id,action_hash:id,presented_action:null,chat_message_id:id,queue_kind:null,queue_ref:null,state:'open',answer:null,answer_id:null,delivery:'pending',created_at:Date.now(),settled_at:null});
        fs.rmSync(asked);
      },25).unref();
      const askDir=path.join(dir,'ask'); fs.mkdirSync(askDir,{recursive:true});
      const file=path.join(dir,'config.json');const cfg=JSON.parse(fs.readFileSync(file,'utf8'));
      cfg.instances.asks={driver:'fakeAsk',displayName:'Fixture asker',environment:{FAKE_ASK_DIR:askDir,FAKE_ASK_TOOLS:'1',FAKE_ASK_STEER:'1'}};
      cfg.instances.late={driver:'fakeLateTerminal',displayName:'Fixture engine',environment:{FAKE_LATE_SIGNED_OUT:path.join(dir,'signedout-flag'),FAKE_LATE_DUMP:path.join(dir,'signin-dump'),FAKE_LATE_DUMP_FRAME:'1'}};
      cfg.instances.lateh={driver:'fakeLateTerminal',displayName:'Fixture handback engine',environment:{FAKE_LATE_HANDBACK:'1',FAKE_LATE_SIGNED_OUT:path.join(dir,'signedout-h'),FAKE_LATE_REFUSE_ONCE:path.join(dir,'refuse-once'),FAKE_LATE_FENCED_WRITES:'1',FAKE_LATE_DUMP:path.join(dir,'signin-dump')}};
      cfg.instances.lateg={driver:'fakeLateTerminal',displayName:'Fixture gated engine',environment:{FAKE_LATE_HANDBACK:'1',FAKE_LATE_SIGNED_OUT:path.join(dir,'signedout-g'),FAKE_LATE_SESSION_GATE:path.join(dir,'gate-g'),FAKE_LATE_FENCED_WRITES:'1',FAKE_LATE_DUMP:path.join(dir,'signin-dump'),FAKE_LATE_DUMP_FRAME:'1'}};
      cfg.instances.latep={driver:'fakeLateTerminal',displayName:'Partial answer',environment:{FAKE_LATE_HANDBACK:'1',FAKE_LATE_SIGNED_OUT:path.join(dir,'signedout-g'),FAKE_LATE_SELF_STOP:path.join(dir,'gate-g'),FAKE_LATE_TEXT_FIRST:'First part of the answer',FAKE_LATE_FENCED_WRITES:'1',FAKE_LATE_DUMP:path.join(dir,'signin-dump'),FAKE_LATE_DUMP_FRAME:'1'}};
      cfg.instances.latet={driver:'fakeLateTerminal',displayName:'Fixture delayed auth terminal',environment:{FAKE_LATE_SIGNED_OUT:path.join(dir,'signedout-t'),FAKE_LATE_DUMP:path.join(dir,'signin-dump')}};
      cfg.instances.latef={driver:'fakeLateTerminal',displayName:'Fixture repeat sign-out',environment:{FAKE_LATE_SIGNED_OUT:path.join(dir,'signedout-f'),FAKE_LATE_ALWAYS_STOP:'1',FAKE_LATE_DUMP:path.join(dir,'signin-dump')}};
      cfg.instances.latew={driver:'fakeLateTerminal',displayName:'Fixture write gate',environment:{FAKE_LATE_HANDBACK:'1',FAKE_LATE_SIGNED_OUT:path.join(dir,'signedout-w'),FAKE_LATE_SESSION_GATE:path.join(dir,'gate-w'),FAKE_LATE_FENCED_WRITES:'1',FAKE_LATE_DUMP:path.join(dir,'signin-dump')}};
      cfg.instances.lates={driver:'fakeLateTerminal',displayName:'Fixture Stop engine',environment:{FAKE_LATE_HANDBACK:'1',FAKE_LATE_SIGNED_OUT:path.join(dir,'signedout-s'),FAKE_LATE_SESSION_GATE:path.join(dir,'gate-s'),FAKE_LATE_FENCED_WRITES:'1',FAKE_LATE_STOP_PROOF:'1',FAKE_LATE_DUMP:path.join(dir,'signin-dump')}};
      fs.writeFileSync(file,JSON.stringify(cfg));
      // Seed only background history, before the server owns the chat. The stopped send and re-run still enter through HTTP.
      const history=path.join(dir,'long-history-thread');
      if(fs.existsSync(history)){
        const threadId=fs.readFileSync(history,'utf8');fs.rmSync(history);
        const {Store}=await import(${JSON.stringify(pathToFileURL(join(process.cwd(), "server/store.ts")).href)});
        const store=new Store();
        for(let i=0;i<999;i++)store.appendMessage(threadId,{role:'user',kind:'text',text:'Background history '+i});
        store.stopSeqStamps();
      }
    ` });
    mkdirSync(join(fixture.info.dataDir, "ask"), { recursive: true });
    await refreshHeaders();
  }, 120000);
  afterAll(async () => { await fixture?.close(); });

  for (const row of ROWS) {
    it(`${row.site}: sign out, send, sign in: one owner line, one hand-off to the engine, one reply`, async () => {
      writeFileSync(flag(), "");
      const { bot, line } = await row.stop();
      await stopped(bot);
      const ownerLines = async () => (await messages(bot.threadId)).filter(m => m.role === "user" && typeof m.text === "string" && line(m.text));
      // setup: the stopped line is in the chat once and the signed-out engine was handed it once
      expect((await ownerLines()).length, shape(await messages(bot.threadId))).toBe(1);
      const lineId = (await ownerLines())[0].id as string;
      const originalSend = stored(bot.threadId).sends.find(r => r.message_id === lineId)?.send_id;
      expect(originalSend).toBeTruthy();
      const originalState = () => ok("GET", `/api/bots/${bot.id}/turn-state?threadId=${encodeURIComponent(bot.threadId)}&sendId=${encodeURIComponent(originalSend!)}`);
      expect((await originalState()).messageId).toBe(lineId);
      const failures = async () => ((await ok("GET", "/api/inbox?view=decisions")).failedReplies ?? [])
        .filter((row: any) => row.link.threadId === bot.threadId);
      expect(await failures()).toHaveLength(1);
      const before = handed(bot.threadId);
      expect(before).toBe(1);
      rmSync(flag());
      // W4: two confirmations at once, then a third later: one re-run, one note
      await Promise.all([probe(), probe()]);
      await expect.poll(() => stored(bot.threadId).sends.some(r => r.send_id === `signin-resume:${lineId}`), { timeout: 20000 }).toBe(true);
      await expect.poll(() => busy(bot.id), { timeout: 20000 }).toBe(false);
      await probe();
      await settle();
      const all = await messages(bot.threadId);
      // H201: the line the owner pressed or typed once is in the chat once, after the sign-in ran it again
      expect((await ownerLines()).length, shape(all)).toBe(1);
      const replies = all.filter(m => m.role === "bot" && m.text === REPLY);
      expect([handed(bot.threadId) - before, replies.length], shape(all)).toEqual([1, 1]);
      expect(await failures()).toEqual([]);
      const inbox = await ok("GET", "/api/inbox?view=all");
      expect(inbox.items.filter((item: any) => item.link.threadId === bot.threadId && item.status === "failed")).toEqual([]);
      expect(notes(all), shape(all)).toBe(1);
      // W16: the stored state. The re-run's attempt holds the line, the stopped attempt keeps its outcome with no line, the one-attempt-per-line
      // index stands, no exclusion is left on the line, and the original send id still names the line.
      const state = stored(bot.threadId);
      const holders = state.attempts.filter(a => a.message_id === lineId);
      expect(holders.map(a => a.send_id), JSON.stringify(state)).toEqual([`signin-resume:${lineId}`]);
      expect(holders[0]!.phase).toBe("terminal");
      const original = state.attempts.find(a => a.send_id === originalSend);
      expect(original, JSON.stringify(state)).toMatchObject({ phase: "terminal", message_id: null });
      expect(state.index).toBe(true);
      expect(state.exclusions.filter(x => x.message_id === lineId), JSON.stringify(state)).toEqual([]);
      const turnState = await originalState();
      expect(turnState.messageId, JSON.stringify(turnState)).toBe(lineId);
    }, 120000);

    it(`W3 ${row.site}: re-run request, next history and memory each carry the line once`, async () => {
      writeFileSync(flag(), "");
      const { bot, words } = await row.stop("context");
      await stopped(bot);
      rmSync(flag());
      await probe();
      await expect.poll(async () => (await messages(bot.threadId)).filter(m => m.role === "bot" && m.text === REPLY).length, { timeout: 20000 }).toBe(1);
      await expect.poll(() => busy(bot.id), { timeout: 20000 }).toBe(false);
      const rerun = prompts(bot.threadId).at(-1)?.frame ?? "";
      const requestStart = rerun.lastIndexOf("[Now reply to the user's latest message:]");
      const request = rerun.slice(Math.max(requestStart, 0));
      const previous = rerun.slice(0, Math.max(requestStart, 0));
      await settle(); // Let the fixture's reply capture publish before the follow-up measures its memory.
      await ok("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "a follow-up to the sign-in re-run" });
      await expect.poll(async () => (await messages(bot.threadId)).filter(m => m.role === "bot" && m.text === REPLY).length, { timeout: 20000 }).toBe(2);
      const next = prompts(bot.threadId).at(-1)?.frame ?? "";
      const memory = next.slice(next.lastIndexOf("<remembered-context>"), next.lastIndexOf("</remembered-context>"));
      const history = next.slice(next.lastIndexOf("</remembered-context>"));
      expect(memory).toContain("<remembered-context>");
      const matching = memory.split("\n").filter(line => line.startsWith("- m") && line.includes(words));
      const sources = matching.filter(line => line.includes("source)"));
      // A checkpoint can quote the same stored line as its source. If the prompt has no discrete source, count the checkpoint carrying it.
      const memoryRows = sources.length || matching.filter(line => line.includes("checkpoint)")).length;
      expect([count(request, words), count(previous, words), count(history, words), memoryRows], JSON.stringify({ rerun: rerun.slice(-900), history: history.slice(-900), memory: memory.slice(-900) })).toEqual([1, 0, 1, 1]);
    }, 120000);
  }
  // A bare driver refusal carries no rebuild authority. W18 below separately exercises the proven-unwritten handback.
  it("W18a: the engine refuses the re-run at its late write with nothing written: one owner line, no prompt written, no further run", async () => {
    const signedOut = join(fixture.info.dataDir, "signedout-h"), refuseOnce = join(fixture.info.dataDir, "refuse-once");
    writeFileSync(signedOut, "");
    const bot = await newBot("Refused", "lateh", "late-1");
    await ok("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "say hello once (refused)" });
    await stopped(bot);
    const ownerLines = async () => (await messages(bot.threadId)).filter(m => m.role === "user" && m.text === "say hello once (refused)");
    expect((await ownerLines()).length, shape(await messages(bot.threadId))).toBe(1);
    const calls = handed(bot.threadId), written = prompts(bot.threadId).length;
    expect(written).toBe(0);
    rmSync(signedOut);
    writeFileSync(refuseOnce, "");
    await probe2();
    await expect.poll(() => existsSync(refuseOnce), { timeout: 20000 }).toBe(false);
    await expect.poll(() => busy(bot.id), { timeout: 20000 }).toBe(false);
    await settle();
    await probe2();
    await settle(2500);
    const all = await messages(bot.threadId);
    expect((await ownerLines()).length, shape(all)).toBe(1);
    expect(prompts(bot.threadId).length - written, shape(all)).toBe(0);
    expect(handed(bot.threadId) - calls, shape(all)).toBe(1);
    expect(all.filter(m => m.role === "bot" && m.text === REPLY).length, shape(all)).toBe(0);
  }, 120000);

  it("W18: an unwritten late refusal rebuilds the same sign-in re-run and writes one prompt", async () => {
    const dir = fixture.info.dataDir;
    const out = join(dir, "signedout-w"), gate = join(dir, "gate-w");
    const words = "rebuild the unwritten line once";
    writeFileSync(gate, "");
    const bot = await newBot("Rebuild", "latew", "late-1");
    await ok("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "an earlier line to replay" });
    await expect.poll(() => busy(bot.id), { timeout: 20000 }).toBe(false);
    const before = await messages(bot.threadId);
    const earlier = before.find(m => m.role === "user" && m.text === "an earlier line to replay");
    expect(earlier).toBeDefined();
    expect(prompts(bot.threadId)).toHaveLength(1);
    writeFileSync(out, "");
    await ok("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: words });
    await stopped(bot);
    expect(handed(bot.threadId)).toBe(2);
    expect(prompts(bot.threadId)).toHaveLength(1);
    rmSync(out); rmSync(gate);
    try {
      await ok("POST", "/api/engine-signin-probe", { instanceId: "latew", signedIn: true });
      await expect.poll(() => existsSync(`${gate}.waiting`), { timeout: 20000 }).toBe(true);
      // A reaction rewrites one replayed row after the engine has handed back its id, before it writes a prompt.
      await ok("POST", `/api/threads/${bot.threadId}/messages/${earlier.id}/reactions`, { emoji: "👍" });
      writeFileSync(gate, "");
      await expect.poll(() => busy(bot.id), { timeout: 20000 }).toBe(false);
      const all = await messages(bot.threadId);
      expect(all.filter(m => m.role === "user" && m.text === words), shape(all)).toHaveLength(1);
      expect(handed(bot.threadId), shape(all)).toBe(4);
      expect(prompts(bot.threadId), shape(all)).toHaveLength(2);
      expect(all.filter(m => m.role === "bot" && m.text === REPLY), shape(all)).toHaveLength(2);
    } finally { writeFileSync(gate, ""); }
  }, 60000);

  it.each([
    { scenario: "a late second sign-out signal for the same line cannot repeat its sign-in note", restart: false },
    { scenario: "a crash before the auth terminal leaves one interruption and no replay", restart: true },
  ])("W4: $scenario", async ({ restart }) => {
    const dir = fixture.info.dataDir;
    const out = join(dir, "signedout-t"), terminal = join(dir, "auth-terminal");
    const words = "early sign-in with a late auth terminal";
    rmSync(terminal, { force: true }); rmSync(`${terminal}.waiting`, { force: true });
    writeFileSync(out, "");
    const bot = await newBot("Delayed auth terminal", "latet", "late-1");
    const signIn = () => ok("POST", "/api/engine-signin-probe", { instanceId: "latet", signedIn: true });
    try {
      await ok("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: words });
      await expect.poll(() => existsSync(`${terminal}.waiting`), { timeout: 20000 }).toBe(true);
      const before = await messages(bot.threadId);
      const original = before.find(m => m.role === "user" && m.text === words);
      expect(original).toBeDefined();
      rmSync(out);
      await signIn();
      await expect.poll(() => stored(bot.threadId).sends.find(r => r.send_id === `signin-resume:${original.id}`)?.status, { timeout: 20000 }).toBe("queued");
      expect(stored(bot.threadId).attempts.find(a => a.phase === "queued")?.message_id).toBeNull();
      if (restart) {
        await crashAndRestart();
        const retry = () => stored(bot.threadId).sends.find(r => r.send_id === `signin-resume:${original.id}`);
        await expect.poll(() => retry()?.status, { timeout: 20000 }).toBe("failed");
        await settle();
        const interrupted = (all: any[]) => all.filter(m => m.tool?.name === TURN_INTERRUPTED_NOTE).map(m => m.id);
        const first = interrupted(await messages(bot.threadId));
        await crashAndRestart();
        await settle();
        const all = await messages(bot.threadId);
        expect(first, shape(all)).toHaveLength(1);
        expect(interrupted(all)).toEqual(first);
        // H223's boot sweep writes the one note (its own id) as it withholds the line; the drain adds none (steer-queue.ts withheld)
        expect(all.filter(m => m.id === first[0]).map(m => m.tool), shape(all)).toEqual([{ name: TURN_INTERRUPTED_NOTE, ok: false }]);
        // the last word on the line is the honest one: the interruption follows the sign-in note that promised the re-run
        expect(all.findIndex(m => m.id === first[0]), shape(all)).toBeGreaterThan(all.findIndex(m => m.tool?.name === SIGNED_IN_NOTE));
        expect(notes(all)).toBe(1);
        expect(all.filter(m => m.role === "user" && m.text === words)).toHaveLength(1);
        expect(handed(bot.threadId)).toBe(1);
        expect(stored(bot.threadId).attempts.find(a => a.message_id === original.id)?.phase).toBe("running");
        return;
      }
      writeFileSync(terminal, "");
      await expect.poll(async () => (await messages(bot.threadId)).filter(m => m.role === "bot" && m.text === REPLY).length, { timeout: 20000 }).toBe(1);
      await signIn(); await signIn(); await settle();
      const all = await messages(bot.threadId);
      expect(all.filter(m => m.role === "user" && m.text === words), shape(all)).toHaveLength(1);
      expect(handed(bot.threadId)).toBe(2);
      expect(notes(all), shape(all)).toBe(1);
      expect(all.filter(m => m.tool?.name === TURN_INTERRUPTED_NOTE), shape(all)).toEqual([]);
    } finally { writeFileSync(terminal, ""); rmSync(out, { force: true }); }
  }, 60000);

  it("W4b: a tool the stopped try reports after the sign-in leaves the line for the owner to send again", async () => {
    const dir = fixture.info.dataDir;
    const out = join(dir, "signedout-t"), terminal = join(dir, "auth-terminal"), tool = `${terminal}.tool`;
    const words = "early sign-in, then a late tool";
    rmSync(terminal, { force: true }); rmSync(`${terminal}.waiting`, { force: true });
    writeFileSync(out, ""); writeFileSync(tool, "");
    const bot = await newBot("Late tool", "latet", "late-1");
    try {
      await ok("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: words });
      await expect.poll(() => existsSync(`${terminal}.waiting`), { timeout: 20000 }).toBe(true);
      const original = (await messages(bot.threadId)).find(m => m.role === "user" && m.text === words);
      rmSync(out);
      await ok("POST", "/api/engine-signin-probe", { instanceId: "latet", signedIn: true });
      const resend = () => stored(bot.threadId).sends.find(r => r.send_id === `signin-resume:${original.id}`)?.status;
      await expect.poll(resend, { timeout: 20000 }).toBe("queued");
      writeFileSync(terminal, "");
      await expect.poll(resend, { timeout: 20000 }).not.toBe("queued");
      await expect.poll(() => busy(bot.id), { timeout: 20000 }).toBe(false);
      await settle();
      const all = await messages(bot.threadId);
      expect(resend(), shape(all)).toBe("failed");
      expect(handed(bot.threadId), shape(all)).toBe(1);
      expect(all.filter(m => m.role === "user" && m.text === words), shape(all)).toHaveLength(1);
      expect(all.filter(m => m.role === "bot" && m.text === REPLY), shape(all)).toHaveLength(0);
    } finally { writeFileSync(terminal, ""); rmSync(tool, { force: true }); rmSync(out, { force: true }); }
  }, 60000);

  it("W6: a confirmed Stop while the re-run waits to write spends it", async () => {
    const dir = fixture.info.dataDir;
    const gate = join(dir, "gate-s"), out = join(dir, "signedout-s");
    const words = "stop the sign-in re-run at the engine gate";
    writeFileSync(gate, ""); writeFileSync(out, "");
    const bot = await newBot("Gate Stop", "lates", "late-1");
    const signIn = () => ok("POST", "/api/engine-signin-probe", { instanceId: "lates", signedIn: true });
    try {
      await ok("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: words });
      await stopped(bot);
      rmSync(gate); rmSync(out);
      await signIn();
      await expect.poll(() => existsSync(`${gate}.waiting`), { timeout: 20000 }).toBe(true);
      expect(handed(bot.threadId)).toBe(2);
      const stop = await api("POST", `/api/bots/${bot.id}/interrupt`, { threadId: bot.threadId });
      expect(stop).toMatchObject({ status: 200, body: { ok: true } });
      writeFileSync(gate, "");
      await signIn();
      await expect.poll(() => busy(bot.id), { timeout: 20000 }).toBe(false);
      await settle();
      const all = await messages(bot.threadId);
      expect(all.filter(m => m.role === "user" && m.text === words), shape(all)).toHaveLength(1);
      expect(all.filter(m => m.tool?.name === TURN_STOPPED_NOTE).map(m => m.tool.ok), shape(all)).toEqual([true]);
      expect(handed(bot.threadId)).toBe(2);
      expect(prompts(bot.threadId)).toEqual([]);
    } finally {
      writeFileSync(gate, "");
      rmSync(out, { force: true });
    }
  }, 60000);

  it("W5: the re-run also requires sign-in, and two more confirmations cannot re-run it", async () => {
    const out = join(fixture.info.dataDir, "signedout-f");
    const words = "the engine needs sign-in again";
    writeFileSync(out, "");
    const bot = await newBot("Still signed out", "latef", "late-1");
    const signIn = () => ok("POST", "/api/engine-signin-probe", { instanceId: "latef", signedIn: true });
    await ok("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: words });
    await stopped(bot);
    expect(handed(bot.threadId)).toBe(1);
    rmSync(out);
    await signIn();
    await expect.poll(() => handed(bot.threadId), { timeout: 20000 }).toBe(2);
    await stopped(bot);
    await signIn(); await signIn(); await settle();
    const all = await messages(bot.threadId);
    expect(all.filter(m => m.role === "user" && m.text === words), shape(all)).toHaveLength(1);
    expect(handed(bot.threadId)).toBe(2);
    expect(all.filter(m => String(m.tool?.name ?? "").includes("needs you to sign in")), shape(all)).toHaveLength(2);
    expect(notes(all)).toBe(1);
  }, 60000);

  it.each([false, true])("W7: a re-run waiting behind room work crosses a crash (Stop while waiting: %s)", async stopWhileWaiting => {
    const dir = fixture.info.dataDir;
    const gate = join(dir, "gate-s"), out = join(dir, "signedout-s");
    const words = "one waiting sign-in re-run after the crash";
    writeFileSync(gate, ""); writeFileSync(out, "");
    const bot = await newBot("Waiting sender", "lates", "late-1");
    const other = await newBot("Room companion", "late", "late-1");
    const room = (await ok("POST", "/api/groups", { name: "Occupied room", memberIds: [bot.id, other.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: bot.id } } })).group;
    const signIn = () => ok("POST", "/api/engine-signin-probe", { instanceId: "lates", signedIn: true });
    try {
      await ok("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: words });
      await stopped(bot);
      const line = (await messages(bot.threadId)).find(m => m.role === "user" && m.text === words);
      expect(line).toBeDefined();
      rmSync(gate); rmSync(`${gate}.waiting`, { force: true });
      await ok("POST", `/api/groups/${room.id}/messages`, { text: "keep the bot working in the room" });
      await expect.poll(() => handed(room.threadId), { timeout: 20000 }).toBe(1);
      await expect.poll(() => existsSync(`${gate}.waiting`), { timeout: 20000 }).toBe(true);
      rmSync(out);
      const id = `signin-resume:${line.id}`;
      await signIn();
      await expect.poll(() => stored(bot.threadId).sends.find(row => row.send_id === id)?.status, { timeout: 20000 }).toBe("queued");
      expect(handed(bot.threadId)).toBe(1);
      const waiting = stored(bot.threadId);
      if (stopWhileWaiting) {
        expect(await api("POST", `/api/bots/${bot.id}/interrupt`, { threadId: bot.threadId })).toMatchObject({ status: 200, body: { ok: true } });
      }
      await crashAndRestart();
      writeFileSync(gate, "");
      const current = () => stored(bot.threadId).sends.find(row => row.send_id === id);
      // "started" is not an end: the drain marks the re-run started when it takes it, and its reply may not have landed by the checks below
      await expect.poll(() => ["delivered", "failed", "refused"].includes(current()?.status ?? ""), { timeout: 30000 }).toBe(true);
      await expect.poll(() => busy(bot.id), { timeout: 20000 }).toBe(false);
      await signIn(); await settle();
      const all = await messages(bot.threadId);
      expect(all.filter(m => m.role === "user" && m.text === words).map(m => m.id), shape(all)).toEqual([line.id]);
      expect(handed(bot.threadId)).toBe(stopWhileWaiting ? 1 : 2);
      expect(current()).toMatchObject(stopWhileWaiting ? { status: "refused", existing_message_id: null } : { status: "delivered", message_id: line.id });
      expect(all.filter(m => m.tool?.name === TURN_INTERRUPTED_NOTE)).toEqual([]);
      if (!stopWhileWaiting) expect(waiting.sends.find(row => row.send_id === id)?.existing_message_id).toBe(line.id);
      expect(prompts(bot.threadId)).toHaveLength(stopWhileWaiting ? 0 : 1);
      expect(all.filter(m => m.role === "bot" && m.text === REPLY)).toHaveLength(stopWhileWaiting ? 0 : 1);
      // The 1.0.25 drain cannot take the line from another attempt on startup.
      const retry = waiting.attempts.find(a => a.send_id === id)!;
      expect(retry).toMatchObject({ phase: "queued", message_id: line.id });
      expect(waiting.attempts.find(a => a.send_id !== id)).toMatchObject({ phase: "terminal", terminal_outcome: "failed", message_id: null });
      expect(waiting.exclusions).toEqual([{ message_id: line.id, attempt_id: retry.attempt_id }]);
      expect(stored(bot.threadId).exclusions).toEqual(stopWhileWaiting ? waiting.exclusions : []);
      expect(shape(all)).not.toContain("UNIQUE constraint");
    } finally { writeFileSync(gate, ""); rmSync(out, { force: true }); }
  }, 120000);

  it.each([false, true])("W8: a crashed re-run is marked once across two boots (partial answer: %s)", async partial => {
    const instanceId = partial ? "latep" : "lateg";
    const dir = fixture.info.dataDir, gate = join(dir, "gate-g"), out = join(dir, "signedout-g");
    rmSync(`${gate}.waiting`, { force: true });
    writeFileSync(gate, ""); writeFileSync(out, "");
    const bot = await newBot("Killed", instanceId, "late-1");
    const words = "say hello once (killed)";
    await ok("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: words });
    await stopped(bot);
    const line = (await messages(bot.threadId)).find(m => m.role === "user" && m.text === words);
    expect(line).toBeDefined();
    // setup: the signed-out engine was handed the line once; the sign-in's re-run is handed and held at the engine's gate
    expect(handed(bot.threadId)).toBe(1);
    rmSync(gate); rmSync(out);
    await ok("POST", "/api/engine-signin-probe", { instanceId, signedIn: true });
    await expect.poll(() => existsSync(`${gate}.waiting`), { timeout: 20000 }).toBe(true);
    const held = handed(bot.threadId);
    expect(held).toBe(2);
    const live = await messages(bot.threadId);
    expect(live.filter(m => m.tool?.name === TURN_INTERRUPTED_NOTE)).toEqual([]);
    const answer = live.find(m => m.text === "First part of the answer");
    if (partial) expect(answer).toBeDefined();
    // the server is killed (no graceful close), then starts again on the same data dir
    await crashAndRestart();
    writeFileSync(gate, "");
    await settle(3000);
    await ok("POST", "/api/engine-signin-probe", { instanceId, signedIn: true });
    await settle(4000);
    await expect.poll(() => busy(bot.id), { timeout: 20000 }).toBe(false);
    const all = await messages(bot.threadId);
    expect(all.filter(m => m.role === "user" && m.text === words).length, shape(all)).toBe(1);
    // the re-run was Murage's one re-run of the line: neither the boot nor the second sign-in hands it to the engine again
    expect(handed(bot.threadId) - held, shape(all)).toBe(0);
    expect(prompts(bot.threadId)).toHaveLength(partial ? 1 : 0);
    expect(all.find(m => m.role === "user" && m.text === words)?.id).toBe(line.id);
    await crashAndRestart();
    await settle(3000);
    const again = await messages(bot.threadId);
    const interrupted = all.filter(m => m.tool?.name === TURN_INTERRUPTED_NOTE);
    expect(interrupted, shape(all)).toHaveLength(1);
    expect(again.filter(m => m.tool?.name === TURN_INTERRUPTED_NOTE).map(m => m.id)).toEqual([interrupted[0].id]);
    if (partial) {
      expect(again.find(m => m.id === answer.id)?.text).toBe(answer.text);
      expect(again.findIndex(m => m.id === answer.id)).toBeLessThan(again.findIndex(m => m.id === interrupted[0].id));
    }
    expect(again.filter(m => m.role === "user" && m.text === words).map(m => m.id)).toEqual([line.id]);
    expect(handed(bot.threadId)).toBe(held);
    expect(prompts(bot.threadId)).toHaveLength(partial ? 1 : 0);
    // H223: the restart sweep withheld the interrupted re-run's line in the write that marked it (store.ts markInterruptedDirectTurn),
    // so the next turn's prompt never carries it again. The follow-up's own words are the control. With the line withheld no owner
    // turn is left to replay (turn-context.ts engineIsFresh needs one), so the prompt is the follow-up alone; with the line kept the
    // partial row replays the conversation and the line is in it (the store.ts mutants). The no-partial row replays nothing either way,
    // so only the partial row proves the withhold.
    const followUp = "a follow-up after the crashed re-run";
    await ok("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: followUp });
    await expect.poll(() => prompts(bot.threadId).length, { timeout: 20000 }).toBe(partial ? 2 : 1);
    const next = prompts(bot.threadId).at(-1)?.frame ?? "";
    expect(count(next, followUp), next.slice(-800)).toBeGreaterThan(0);
    expect(count(next, words), next.slice(-800)).toBe(0);
    // H223 recall half (store.ts hideTurnRecord), memory at its shipped default: a later line that shares the crashed line's words recalls
    // the owner's captured lines as remembered context. Control: the follow-up is recalled (its checkpoint, written when its turn ended).
    // With only the recall half dropped the partial row recalls the crashed line as "the owner said" (the store.ts mutant); the history
    // mark alone does not withhold that source (deny-rule.ts anchorRevokesSql skips hide-reply marks).
    await expect.poll(() => busy(bot.id), { timeout: 20000 }).toBe(false);
    const capture = new DatabaseSync(join(dir, "messages.db"), { readOnly: true });
    try {
      const saved = capture.prepare(`SELECT 1 FROM memory_records r JOIN memory_scopes s ON s.id=r.scope_id
        WHERE s.owner_key=? AND r.state='active' AND instr(r.text,?)>0 LIMIT 1`);
      await expect.poll(() => Boolean(saved.get(bot.threadId, followUp)), { timeout: 20000 }).toBe(true);
    } finally { capture.close(); }
    await ok("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "say hello once more" });
    await expect.poll(() => prompts(bot.threadId).length, { timeout: 20000 }).toBe(partial ? 3 : 2);
    const later = prompts(bot.threadId).at(-1)?.frame ?? "";
    const memory = later.slice(later.lastIndexOf("<remembered-context>"), later.lastIndexOf("</remembered-context>"));
    expect(count(memory, followUp), later.slice(-1500)).toBeGreaterThan(0);
    expect(count(memory, words), memory).toBe(0);
  }, 120000);

  /** W9: a re-run partly answers, a follow-up queues behind it, one real kill; `down` changes the stored file while the server is down. */
  async function queuedBehind(name: string, down: (db: DatabaseSync, threadId: string) => void = () => {}) {
    const dir = fixture.info.dataDir, gate = join(dir, "gate-g"), out = join(dir, "signedout-g");
    rmSync(`${gate}.waiting`, { force: true });
    writeFileSync(gate, ""); writeFileSync(out, "");
    const bot = await newBot(`Queued ${name}`, "latep", "late-1");
    const words = `say hello once (queued behind ${name})`;
    await ok("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: words });
    await stopped(bot);
    const line = (await messages(bot.threadId)).find(m => m.role === "user" && m.text === words);
    expect(line).toBeDefined();
    // setup: the sign-in's re-run writes a partial answer and is held at the engine's gate; a follow-up is queued behind it
    rmSync(gate); rmSync(out);
    await ok("POST", "/api/engine-signin-probe", { instanceId: "latep", signedIn: true });
    await expect.poll(() => existsSync(`${gate}.waiting`), { timeout: 20000 }).toBe(true);
    expect(prompts(bot.threadId)).toHaveLength(1);
    expect((await messages(bot.threadId)).some(m => m.text === "First part of the answer")).toBe(true);
    const followUp = "a follow-up queued behind the re-run";
    await ok("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: followUp });
    await settle(500);
    expect(stored(bot.threadId).sends.filter(s => s.status === "queued")).toHaveLength(1);
    // one real kill and ONE start: the boot drain starts the queued follow-up before the after-listen sweep
    const child = fixture.child;
    const exited = new Promise(resolve => child.once("exit", resolve));
    expect(child.kill("SIGKILL")).toBe(true);
    await exited;
    const db = new DatabaseSync(join(dir, "messages.db"));
    try { down(db, bot.threadId); } finally { db.close(); }
    writeFileSync(gate, "");
    await fixture.restart();
    await refreshHeaders();
    await expect.poll(() => prompts(bot.threadId).length, { timeout: 20000 }).toBe(2);
    await expect.poll(() => busy(bot.id), { timeout: 20000 }).toBe(false);
    await settle();
    const next = prompts(bot.threadId).at(-1)?.frame ?? "";
    expect(count(next, followUp), next.slice(-800)).toBeGreaterThan(0);
    // the history the prompt replays (hideReplyLine) and what it recalls (hideTurnRecord) are read apart
    const from = next.lastIndexOf("<remembered-context>"), to = next.lastIndexOf("</remembered-context>");
    const recalled = from < 0 || to < from ? "" : next.slice(from, to), replayed = recalled ? next.slice(0, from) + next.slice(to) : next;
    expect(count(replayed, words), replayed.slice(-800)).toBe(0);
    expect(count(recalled, words), recalled).toBe(0);
    const all = await messages(bot.threadId);
    // the follow-up runs once and the owner sees one interrupted note
    expect(all.filter(m => m.role === "user" && m.text === followUp), shape(all)).toHaveLength(1);
    expect(all.filter(m => m.tool?.name === TURN_INTERRUPTED_NOTE), shape(all)).toHaveLength(1);
    expect(all.filter(m => m.role === "user" && m.text === words).map(m => m.id)).toEqual([line.id]);
    // recall: a later line recalls the follow-up (control), never the crashed line
    await ok("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: `say hello once more (queued behind ${name})` });
    await expect.poll(() => prompts(bot.threadId).length, { timeout: 20000 }).toBe(3);
    const later = prompts(bot.threadId).at(-1)?.frame ?? "";
    const memory = later.slice(later.lastIndexOf("<remembered-context>"), later.lastIndexOf("</remembered-context>"));
    expect(count(memory, followUp), later.slice(-1500)).toBeGreaterThan(0);
    expect(count(memory, words), memory).toBe(0);
    await expect.poll(() => busy(bot.id), { timeout: 20000 }).toBe(false);
    const end = await messages(bot.threadId);
    expect(end.filter(m => m.tool?.name === TURN_INTERRUPTED_NOTE), shape(end)).toHaveLength(1);
    expect(end.filter(m => m.role === "user" && m.text === followUp), shape(end)).toHaveLength(1);
    return bot;
  }
  const DAY = 24 * 60 * 60 * 1000;
  /** The chat's rows as if the start came 31 days after the crash: past the 30-day retention (TERMINAL_RETENTION_MS). */
  const aged = (db: DatabaseSync, threadId: string) => {
    for (const table of ["owner_sends", "send_attempts"]) db.prepare(`UPDATE ${table} SET created_at=created_at-?, updated_at=updated_at-? WHERE thread_id=?`).run(31 * DAY, 31 * DAY, threadId);
  };
  /** 5,001 finished rows newer than the re-run's: past the row cap (TERMINAL_RETENTION_ROWS), the oldest go. */
  const capped = (db: DatabaseSync, threadId: string) => {
    const rerun = db.prepare("SELECT seq FROM owner_sends WHERE thread_id=? AND status='started'").get(threadId) as { seq: number };
    db.prepare(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<5001)
      INSERT INTO owner_sends (kind, owner_id, thread_id, queue_id, fingerprint, text, status, created_at, updated_at)
      SELECT s.kind, s.owner_id, s.thread_id, 'cap-fixture-' || n.i, s.fingerprint, '', 'delivered', s.updated_at, s.updated_at FROM owner_sends s, n WHERE s.seq=?`).run(rerun.seq);
  };

  it("W9: a follow-up queued behind a partly answered re-run starts at boot without the crashed line", async () => {
    await queuedBehind("now");
  }, 120000);

  it("W9-aged: the start comes past the retention; the re-run's row is kept while its attempt is open", async () => {
    const bot = await queuedBehind("aged", aged);
    expect(stored(bot.threadId).sends.filter(s => s.status === "started")).toHaveLength(1);
  }, 120000);

  it("W9-cap: the start comes past the row cap; the re-run's row is kept while its attempt is open", async () => {
    const bot = await queuedBehind("cap", capped);
    expect(stored(bot.threadId).sends.filter(s => s.status === "started")).toHaveLength(1);
  }, 120000);

  it("W10: a crash before sign-in preserves the stopped line and forgets the in-memory re-run", async () => {
    const words = "stopped before the server crash";
    writeFileSync(flag(), "");
    const bot = await newBot("Before sign-in", "late", "late-1");
    await ok("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: words });
    await stopped(bot);
    const before = await messages(bot.threadId);
    expect(before.filter(m => m.role === "user" && m.text === words)).toHaveLength(1);
    expect(handed(bot.threadId)).toBe(1);
    await crashAndRestart();
    rmSync(flag());
    await probe();
    await settle();
    const after = await messages(bot.threadId);
    expect(after.filter(m => m.role === "user" && m.text === words).map(m => m.id)).toEqual(before.filter(m => m.role === "user").map(m => m.id));
    expect(after.filter(m => String(m.tool?.name ?? "").startsWith("error:")).map(m => m.id)).toEqual(before.filter(m => String(m.tool?.name ?? "").startsWith("error:")).map(m => m.id));
    expect(handed(bot.threadId)).toBe(1);
    expect(notes(after)).toBe(0);
  }, 120000);

  it("W1 long history: the newest of a thousand owner lines runs once", async () => {
    const bot = await newBot("Long history", "late", "late-1");
    writeFileSync(join(fixture.info.dataDir, "long-history-thread"), bot.threadId);
    await fixture.restart();
    await refreshHeaders();
    writeFileSync(flag(), "");
    const words = "the thousandth owner line";
    await ok("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: words });
    await stopped(bot);
    const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true });
    const total = () => db.prepare("SELECT count(*) AS n FROM messages WHERE thread_id=? AND json_extract(json,'$.role')='user'").get(bot.threadId)?.n;
    try {
      expect(total()).toBe(1000);
      const writes = prompts(bot.threadId).length;
      rmSync(flag());
      await probe();
      await expect.poll(async () => (await messages(bot.threadId)).filter(m => m.role === "bot" && m.text === REPLY).length, { timeout: 30000 }).toBe(1);
      expect(total()).toBe(1000);
      expect(handed(bot.threadId)).toBe(2);
      expect(prompts(bot.threadId).length - writes).toBe(1);
    } finally { db.close(); }
  }, 180000);

  it("W14: one sign-in runs ten stopped chats once each", async () => {
    const words = "one stopped line per chat";
    writeFileSync(flag(), "");
    const bots: Array<{ id: string; threadId: string }> = [];
    for (let i = 0; i < 10; i++) {
      const bot = await newBot(`Chat ${i + 1}`, "late", "late-1");
      await ok("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: words });
      bots.push(bot);
    }
    await Promise.all(bots.map(stopped));
    rmSync(flag());
    await probe();
    for (const bot of bots) {
      await expect.poll(async () => (await messages(bot.threadId)).filter(m => m.role === "bot" && m.text === REPLY).length, { timeout: 30000 }).toBe(1);
    }
    const all = await Promise.all(bots.map(bot => messages(bot.threadId)));
    expect(all.map(chat => chat.filter(m => m.role === "user" && m.text === words).length)).toEqual(Array(10).fill(1));
    expect(bots.map(bot => handed(bot.threadId))).toEqual(Array(10).fill(2));
  }, 120000);

  // Item 2 (MAIN r3; STORE LEVEL): the sign-in runs the stopped line again with replayed:true (server/index.ts sign-in resume), so the
  // re-run is never an owner reply: an owner question that opened after the stopped line, with no newer owner line, is not answered by
  // it, and the engine is still handed the line. No route opens a question in this window, so the fixture opens it through the decision
  // store (records.insertRecord). Mutant: drop replayed:true at the sign-in resume.
  it("item 2: the sign-in re-run never answers an owner question opened after the stopped line", async () => {
    const bot = await newBot("Asks while signed out", "late", "late-1");
    writeFileSync(flag(), "");
    const words = "signed out then a question-okapi";
    await ok("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: words });
    await stopped(bot);
    writeWhole(join(fixture.info.dataDir, "open-question"), JSON.stringify({ threadId: bot.threadId, botId: bot.id }));
    await expect.poll(() => existsSync(join(fixture.info.dataDir, "open-question")), { timeout: 10000 }).toBe(false);
    rmSync(flag());
    await probe();
    await expect.poll(() => handed(bot.threadId), { timeout: 30000 }).toBeGreaterThanOrEqual(2);
    await expect.poll(() => busy(bot.id), { timeout: 30000 }).toBe(false);
    const all = await messages(bot.threadId);
    // the engine is handed the stopped line again (it ran, it did not go into the question)
    expect(handed(bot.threadId), shape(all)).toBe(2);
    const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true });
    try {
      const question = db.prepare("SELECT state, answer, answer_id FROM approval_records WHERE id=?").get(`w-question-${bot.threadId}`);
      expect(question, "the re-run line answered nothing").toEqual({ state: "open", answer: null, answer_id: null });
    } finally { db.close(); }
    expect(all.filter(m => m.role === "user" && m.text === words).length, shape(all)).toBe(1);
  }, 120000);
});
