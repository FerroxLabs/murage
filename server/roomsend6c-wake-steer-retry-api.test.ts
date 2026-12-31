// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// q1025-steerdup A1-R (self-review High on 84f6cffbb5): the same A1 class through the wake's one automatic re-preparation. A rebuild or re-run of a
// card continuation (setupRetry, memory rebuild, lock re-run) calls startTurn with { ...opts, userMessage }: the turn is labelled EXPLICIT while
// opts.cardContinuation is still set, so a guard on turnUserKind lets its failed setup put back the earlier owner turn's delivered steer.
// Here the wake's first setup throws a Murage setup code (instance_not_attached: murageSetupRetryable), the catch prepares it once more
// (setupRetried) and that second setup throws a plain error. Same expectation as A1. Copied from roomsend6c-wake-steer-api.test.ts (A1 text below).
//
// roomsend6 A1 (arbiter table roomsend5-ARB): a card continuation (here the asker wake, a SYNTHETIC turn) stores no user line of its own. When its
// setup fails, the setup catch put back "unanswered" steers by scanning the thread from its newest line down to the first owner line, so it reached
// the delivered steer of the owner turn before it and sent those words to the engine a second time. Fix 16b8effae7: the catch puts steers back
// only when no turn was accepted and the turn is not SYNTHETIC.
//
// Real server, fake ACP engines. The lead hands work to a teammate held at a file gate, then runs an owner turn on a steering engine (Fuigo's
// interject) and takes a steer S into it. The teammate finishes and its reply wakes the lead; a load hook holds the wake's setup inside the setup
// try (before the engine start gate) until the test lets it go, and that setup step then throws. Expected: S's send row stays delivered and no
// engine prompt carries S (the interject was its one delivery). An owner Stop during the held setup does not reach the put-back (measured
// at 86a00f66b9 and tip: S stays delivered on both), so it is not a row here.
import { chmodSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { transcriptReaders } from "./testing/transcript-readers.ts";

const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
const FAKE_ACP = join(SERVER_DIR, "testing", "fake-acp-cli.ts");
const posixOnly = describe.skipIf(process.platform === "win32");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

let fixture: VerificationServer, headers: Record<string, string>;
const data = () => fixture.info.dataDir;
const teammateGate = () => join(data(), "teammate-gate");
const leadGate = () => join(data(), "lead-gate");
const rpcLog = () => join(data(), "steer-rpc.jsonl");
const wakeGate = (threadId: string) => join(data(), `rs6c-wake-${threadId}`);
const secondSeen = (threadId: string) => wakeGate(threadId) + ".second-seen";
const signIn = async () => {
  const proof = await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string };
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
};
const api = async (method: string, path: string, body?: unknown) => {
  const response = await fetch(`${fixture.info.url}${path}`, { method, headers: { "content-type": "application/json", ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: response.status, body: await response.json().catch(() => null) as any };
};
const messages = async (threadId: string) => (await api("GET", `/api/threads/${threadId}/messages?limit=200`)).body.messages as any[];
const line = (message: any) => String(message.tool?.name ?? message.text ?? "");
const dump = async (threadId: string) => (await messages(threadId)).map((m) => `${m.role}/${m.kind}${m.steered ? "/steered" : ""}${m.queued ? "/queued" : ""} ${line(m).slice(0, 90)}`).join("\n");
const createBot = async (name: string, instanceId: string) => {
  const models = (await api("GET", "/api/instances")).body.instances.find((engine: any) => engine.instanceId === instanceId).models.options;
  const created = await api("POST", "/api/bots", { name, modelSelection: { instanceId, model: models[0].id } });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  const bot = created.body.bot as { id: string; threadId: string };
  expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false })).status).toBe(200);
  return bot;
};
const onlyThese = async (...ids: string[]) => {
  for (const bot of (await api("GET", "/api/bots?messages=0")).body.bots) await api("PATCH", `/api/bots/${bot.id}`, { hidden: !ids.includes(bot.id) });
};
const busy = async (id: string) => (await api("GET", "/api/bots?messages=0")).body.bots.find((bot: any) => bot.id === id)?.busy === true;
/** idle for a whole second (a fallback turn or a drain may start right after a turn ends) */
const settled = async (id: string) => { for (let quiet = 0; quiet < 10; quiet++) { if (await busy(id)) return false; await sleep(100); } return true; };
const sendRow = (sendId: string) => {
  const db = new DatabaseSync(join(data(), "messages.db"), { readOnly: true });
  try { return db.prepare("SELECT status, message_id AS messageId FROM owner_sends WHERE send_id=?").get(sendId) as { status: string; messageId: string | null } | undefined; } finally { db.close(); }
};
const rpc = () => (existsSync(rpcLog()) ? readFileSync(rpcLog(), "utf8") : "").split("\n").filter(Boolean).map((l) => JSON.parse(l) as { method: string; params: unknown });
const carrying = (method: RegExp, text: string) => rpc().filter((r) => method.test(r.method) && JSON.stringify(r.params ?? null).includes(text)).length;

posixOnly("A1-R: a delivered steer is never sent again when a card continuation's re-prepared setup fails", () => {
  beforeAll(async () => {
    chmodSync(FAKE_ACP, 0o755);
    fixture = await launchVerificationServer(process.env, undefined, {
      portRange: { from: 46_300, span: 900 }, readyTimeoutMs: 90_000,
      instrumentationSource: `
      process.env.NODE_ENV='test';globalThis[Symbol.for('murage.hostPower.testUnwrapped')]=true;
      const fs=await import('node:fs');const path=await import('node:path');
      const data=process.env.MURAGE_DATA_DIR;const file=path.join(data,'config.json');const cfg=JSON.parse(fs.readFileSync(file,'utf8'));
      const ready={FAKE_ACP_MCP_LIST:'all:ready',FAKE_ACP_MCP_READY:'1',FAKE_ACP_MCP_READY_METHOD:'_x.ai/mcp_initialized'};
      const cli=${JSON.stringify(FAKE_ACP)};
      cfg.instances.lead={driver:'grokAgent',displayName:'Lead fixture',environment:{...ready,FAKE_ACP_MODE:'delegate-peer'},config:{cli,fullAuto:true}};
      cfg.instances.reader={driver:'grokAgent',environment:{...ready,FAKE_ACP_SESSION_NEW_GATE:path.join(data,'session'),FAKE_ACP_PROMPT_DUMP:path.join(data,'prompt')},config:{cli,fullAuto:true}};
      cfg.instances.gated={driver:'grokAgent',displayName:'Gated fixture',environment:{...ready,FAKE_ACP_MODE:'echo-gated',FAKE_ACP_GATE_FILE:path.join(data,'teammate-gate')},config:{cli,fullAuto:true}};
      cfg.instances.steer={driver:'fuigoAgent',displayName:'Steering fixture',environment:{...ready,FAKE_ACP_MCP_READY_METHOD:'_fuigo/mcp_initialized',FAKE_ACP_MODE:'echo-gated',FAKE_ACP_GATE_FILE:path.join(data,'lead-gate'),FAKE_ACP_INTERJECT:'fallback',FAKE_ACP_RPC_FULL_LOG:path.join(data,'steer-rpc.jsonl')},config:{cli,fullAuto:false}};
      fs.writeFileSync(file,JSON.stringify(cfg));
      const fuigoHome=path.join(process.env.HOME,'.fuigo');fs.mkdirSync(fuigoHome,{recursive:true});fs.writeFileSync(path.join(fuigoHome,'auth.json'),'{}');
      // the wake's setup waits here, inside the setup try, while its gate exists; "fail" makes this step of the setup throw
      globalThis.__rs6cWakeHold=async threadId=>{
        const gate=path.join(data,'rs6c-wake-'+threadId);
        // the re-prepared wake (setupRetried) meets its own setup failure here, a plain error
        if(fs.existsSync(gate+'.second')){fs.rmSync(gate+'.second',{force:true});fs.writeFileSync(gate+'.second-seen','');throw new Error('rs6c: the re-prepared wake setup failed');}
        if(!fs.existsSync(gate))return;
        fs.writeFileSync(gate+'.waiting','');
        while(!fs.existsSync(gate+'.released'))await new Promise(resolve=>setTimeout(resolve,10));
        const how=fs.readFileSync(gate+'.released','utf8');
        fs.rmSync(gate,{force:true});
        if(how==='fail')throw new Error('rs6c: the wake setup failed');
        if(how==='retry'){fs.writeFileSync(gate+'.second','');throw new Error('instance_not_attached');}
      };
      const {registerHooks}=await import('node:module');
      registerHooks({load(url,context,next){
        if(!url.endsWith('/server/index.ts'))return next(url,context);
        const source=fs.readFileSync(new URL(url),'utf8');
        const anchor='      releaseEngineStart = ownerFirstGate.beginStart(threadId);';
        if(source.split(anchor).length!==2)throw Error('rs6c fixture anchor moved');
        return {format:'module-typescript',shortCircuit:true,source:source.replace(anchor,'      if (opts?.askerWakeId) await globalThis.__rs6cWakeHold(threadId);\\n'+anchor)};
      }});
    ` });
    await signIn();
  }, 120_000);
  afterAll(async () => { if (fixture) { writeFileSync(teammateGate(), "go"); writeFileSync(leadGate(), "go"); await fixture.close(); } });
  afterEach(async () => {
    await expect.poll(async () => (await api("GET", "/api/bots?messages=0")).body.bots.some((bot: any) => bot.busy), { timeout: 30_000 }).toBe(false);
    rmSync(teammateGate(), { force: true });
    rmSync(leadGate(), { force: true });
  }, 40_000);

  for (const how of ["retry"] as const) {
    it("the wake's setup is prepared once more and throws again: the earlier owner turn's delivered steer is not put back or sent again", async () => {
      const lead = await createBot(`Rs6rLead${how}`, "lead"), helper = await createBot(`Rs6rHelper${how}`, "gated");
      await onlyThese(lead.id, helper.id);
      const route = `/api/bots/${lead.id}/messages`;
      const steerText = `rs6c steer words ${how}`, steerSend = `send-rs6c-a1-${how}-steer`;
      const ownerText = `rs6c owner turn ${how}`;
      // the lead hands work to the teammate, whose turn holds at its gate (the hand-off registers the lead's wake)
      expect((await api("POST", route, { text: "please pick this up" })).status).toBe(202);
      await expect.poll(() => busy(helper.id), { timeout: 30_000 }).toBe(true);
      await expect.poll(() => settled(lead.id), { timeout: 30_000 }).toBe(true);
      // the lead moves to a steering engine and runs an owner turn, held open at the lead gate; S is steered into it
      const switched = await api("PATCH", `/api/bots/${lead.id}`, { modelSelection: { instanceId: "steer", model: "fake-acp-model" } });
      expect(switched.status, JSON.stringify(switched.body)).toBe(200);
      expect((await api("POST", route, { text: ownerText, sendId: `send-rs6c-a1-${how}-owner` })).status).toBe(202);
      await expect.poll(() => carrying(/^session\/prompt$/, ownerText), { timeout: 30_000 }).toBe(1);
      const steered = await api("POST", route, { text: steerText, sendId: steerSend });
      expect(steered.body, JSON.stringify(steered.body)).toMatchObject({ ok: true, steered: true });
      await expect.poll(() => sendRow(steerSend)?.status, { timeout: 15_000 }).toBe("delivered");
      expect(carrying(/interject$/, steerText)).toBe(1);
      writeFileSync(leadGate(), "go");
      await expect.poll(() => settled(lead.id), { timeout: 30_000 }).toBe(true);
      expect(sendRow(steerSend)?.status, await dump(lead.threadId)).toBe("delivered");
      const promptsBefore = carrying(/^session\/prompt$/, steerText);
      // the teammate finishes: its reply wakes the lead, and the wake's setup holds inside the setup try
      writeFileSync(wakeGate(lead.threadId), "");
      writeFileSync(teammateGate(), "go");
      await expect.poll(() => existsSync(wakeGate(lead.threadId) + ".waiting"), { timeout: 60_000 }).toBe(true);
      const seen = new Set<string>();
      writeFileSync(wakeGate(lead.threadId) + ".released", how);
      for (const end = Date.now() + 12_000; Date.now() < end; await sleep(25)) seen.add(String(sendRow(steerSend)?.status));
      await expect.poll(() => settled(lead.id), { timeout: 30_000 }).toBe(true);
      // precondition: the wake really was prepared a second time and that setup failed (else this row proves nothing)
      expect(existsSync(secondSeen(lead.threadId)), "the re-prepared wake never reached its setup").toBe(true);
      for (let i = 0; i < 20; i++, await sleep(100)) seen.add(String(sendRow(steerSend)?.status));
      const outcome = { statuses: [...seen], promptsBefore, promptsAfter: carrying(/^session\/prompt$/, steerText) - promptsBefore, interjects: carrying(/interject$/, steerText) };
      console.log(`RS6C-A1R ${how} ${JSON.stringify(outcome)}`);
      expect(outcome, `${await dump(lead.threadId)}\n${rpc().map((r) => `${r.method} ${JSON.stringify(r.params ?? null).slice(0, 160)}`).join("\n")}`)
        .toEqual({ statuses: ["delivered"], promptsBefore: 0, promptsAfter: 0, interjects: 1 });
    }, 240_000);
  }

  const ask = async (label: string) => {
    const lead = await createBot(`Lead${label}`, "lead"), helper = await createBot(`Helper${label}`, "gated");
    await onlyThese(lead.id, helper.id);
    expect((await api("POST", `/api/bots/${lead.id}/messages`, { text: "Check the blue notebook with a teammate" })).status).toBe(202);
    await expect.poll(() => busy(helper.id), { timeout: 30_000 }).toBe(true);
    await expect.poll(() => settled(lead.id), { timeout: 30_000 }).toBe(true);
    return lead;
  };

  it("unsigned task reads omit the pending signed delegation snapshot", async () => {
    try {
      const { id, threadId } = await ask("Tasks");
      const subject = JSON.parse(readFileSync(join(data(), "config.json"), "utf8")).profile.subject;
      const tasks = `/api/bots/${id}/tasks`;
      for (const path of [tasks, `${tasks}/${threadId}`, "/api/bots?messages=0"]) {
        const response = await fetch(fixture.info.url + path);
        expect(response.status).toBe(200);
        const body = await response.json() as any;
        const rows = body.bots?.find((bot: any) => bot.id === id)?.tasks ?? body.tasks ?? [body.task];
        const task = rows.find((row: any) => row.threadId === threadId);
        expect(task).toBeDefined();
        expect.soft({ snapshot: "askerWakes" in task, profile: JSON.stringify(task).includes(subject) }, path)
          .toEqual({ snapshot: false, profile: false });
      }
    } finally { writeFileSync(teammateGate(), "go"); }
  }, 90_000);

  it.each(["setup", "late"])("a direct wake rebuilt after a %s memory refusal replays only the asking sender", async stage => {
    const session = join(data(), "session"), prompt = join(data(), "prompt");
    const other = `The yellow notebook is private (${stage})`;
    let gate = session;
    try {
      const { id, threadId } = await ask(stage);
      writeFileSync(session, "go");
      expect((await api("PATCH", `/api/bots/${id}`, { modelSelection: { instanceId: "reader", model: "fake-acp-model" } })).status).toBe(200);
      const sent = await fetch(`${fixture.info.url}/api/bots/${id}/messages`, {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ threadId, text: other }),
      });
      expect(sent.status).toBe(202);
      await expect.poll(() => settled(id), { timeout: 30_000 }).toBe(true);
      expect(readFileSync(prompt, "utf8").includes(other)).toBe(true);
      const { signed, unsigned } = await transcriptReaders(fixture.info.url, threadId);
      expect(unsigned.some(row => row.text === other)).toBe(true);
      expect(signed.some(row => row.text === other)).toBe(false);
      // Change memory while the wake is preparing, or after ACP takes the turn but before the prompt write.
      if (stage === "setup") {
        gate = wakeGate(threadId);
        writeFileSync(gate, "");
      } else rmSync(session);
      // Looking up the engine's models opens a session too, so the wake's own dispatch must be seen as well.
      const dispatches = () => readFileSync(fixture.info.logPath, "utf8").split(`acp dispatch thread=${threadId} `).length;
      const before = dispatches();
      writeFileSync(teammateGate(), "go");
      await expect.poll(() => existsSync(gate + ".waiting") && (stage === "setup" || dispatches() > before), { timeout: 60_000 }).toBe(true);
      expect((await api("POST", "/api/memory/action", { action: "configure", mode: "off" })).status).toBe(200);
      writeFileSync(stage === "setup" ? gate + ".released" : session, "go");
      await expect.poll(() => readFileSync(prompt, "utf8"), { timeout: 60_000 }).toContain("replied to the task you handed off");
      await expect.poll(() => settled(id), { timeout: 30_000 }).toBe(true);
      const where = stage === "setup" ? "during dispatch" : "at a late submission";
      expect(readFileSync(fixture.info.logPath, "utf8").split("\n").filter(row => row.includes(threadId)).join("\n")).toContain(`context revoked ${where} on thread ${threadId}; re-preparing`);
      const replay = readFileSync(prompt, "utf8");
      expect(replay).toContain("blue notebook");
      expect(replay.includes(other)).toBe(false);
    } finally {
      writeFileSync(teammateGate(), "go");
      writeFileSync(session, "go");
      if (gate !== session) writeFileSync(gate + ".released", "go");
      await api("POST", "/api/memory/action", { action: "configure", mode: "active" });
    }
  }, 120_000);
});
