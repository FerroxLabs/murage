// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// roomsend8 item 1 (roomsend7 arbiter table, Astra item 1): turn A takes steer S, and A ends before S's acknowledgement is recorded. The owner
// edits a message, which starts turn B. S's line then lands after B's line, stamped with A's turn (dispatchedIn). B's setup fails before the
// engine accepts it, so the setup catch scans with no turn id; the scan skipped the dispatchedIn check without one and put A's delivered S
// back in line, and the drain sent S to the engine a second time. Fix: with no turn id, a line that already names its turn is never put back.
//
// Real server, fake ACP engine (Fuigo's interject). A load hook holds the steer route right after the engine took S (before its line is
// written), and holds the edit turn's setup inside the setup try, where it then throws. Expected: S's row stays delivered and no engine
// prompt carries S (the interject was its one delivery).
import { chmodSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";

const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
const FAKE_ACP = join(SERVER_DIR, "testing", "fake-acp-cli.ts");
const posixOnly = describe.skipIf(process.platform === "win32");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

let fixture: VerificationServer, headers: Record<string, string>;
const data = () => fixture.info.dataDir;
const turnGate = () => join(data(), "turn-gate");
const rpcLog = () => join(data(), "steer-rpc.jsonl");
const hold = (name: string) => join(data(), `rs8-${name}`);
const signIn = async () => {
  const proof = await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string };
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
};
const api = async (method: string, path: string, body?: unknown) => {
  const response = await fetch(`${fixture.info.url}${path}`, { method, headers: { "content-type": "application/json", ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: response.status, body: await response.json().catch(() => null) as any };
};
const messages = async (threadId: string) => (await api("GET", `/api/threads/${threadId}/messages?limit=200`)).body.messages as any[];
const dump = async (threadId: string) => (await messages(threadId)).map((m) => `${m.role}/${m.kind}${m.steered ? "/steered" : ""}${m.queued ? "/queued" : ""} ${String(m.text ?? "").slice(0, 90)}`).join("\n");
const createBot = async (name: string, instanceId: string) => {
  // the steering fixture lists no model options until its first session: its fixed model id, as roomsend6c switches to it
  const created = await api("POST", "/api/bots", { name, modelSelection: { instanceId, model: "fake-acp-model" } });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  const bot = created.body.bot as { id: string; threadId: string };
  expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false })).status).toBe(200);
  return bot;
};
const onlyThese = async (...ids: string[]) => {
  for (const bot of (await api("GET", "/api/bots?messages=0")).body.bots) await api("PATCH", `/api/bots/${bot.id}`, { hidden: !ids.includes(bot.id) });
};
const busy = async (id: string) => (await api("GET", "/api/bots?messages=0")).body.bots.find((bot: any) => bot.id === id)?.busy === true;
/** idle for a whole second (a drain may start right after a turn ends) */
const settled = async (id: string) => { for (let quiet = 0; quiet < 10; quiet++) { if (await busy(id)) return false; await sleep(100); } return true; };
const sendRow = (sendId: string) => {
  const db = new DatabaseSync(join(data(), "messages.db"), { readOnly: true });
  try { return db.prepare("SELECT status FROM owner_sends WHERE send_id=?").get(sendId) as { status: string } | undefined; } finally { db.close(); }
};
const rpc = () => (existsSync(rpcLog()) ? readFileSync(rpcLog(), "utf8") : "").split("\n").filter(Boolean).map((l) => JSON.parse(l) as { method: string; params: unknown });
const carrying = (method: RegExp, text: string) => rpc().filter((r) => method.test(r.method) && JSON.stringify(r.params ?? null).includes(text)).length;

posixOnly("roomsend8 item 1: a steer recorded after its turn ended is never put back by a later turn's failed setup", () => {
  beforeAll(async () => {
    chmodSync(FAKE_ACP, 0o755);
    fixture = await launchVerificationServer(process.env, undefined, {
      portRange: { from: 47_300, span: 900 }, readyTimeoutMs: 90_000,
      instrumentationSource: `
      process.env.NODE_ENV='test';globalThis[Symbol.for('murage.hostPower.testUnwrapped')]=true;
      const fs=await import('node:fs');const path=await import('node:path');
      const data=process.env.MURAGE_DATA_DIR;const file=path.join(data,'config.json');const cfg=JSON.parse(fs.readFileSync(file,'utf8'));
      const ready={FAKE_ACP_MCP_LIST:'all:ready',FAKE_ACP_MCP_READY:'1',FAKE_ACP_MCP_READY_METHOD:'_fuigo/mcp_initialized'};
      const cli=${JSON.stringify(FAKE_ACP)};
      cfg.instances.steer={driver:'fuigoAgent',displayName:'Steering fixture',environment:{...ready,FAKE_ACP_MODE:'echo-gated',FAKE_ACP_GATE_FILE:path.join(data,'turn-gate'),FAKE_ACP_INTERJECT:'fallback',FAKE_ACP_RPC_FULL_LOG:path.join(data,'steer-rpc.jsonl')},config:{cli,fullAuto:false}};
      fs.writeFileSync(file,JSON.stringify(cfg));
      const fuigoHome=path.join(process.env.HOME,'.fuigo');fs.mkdirSync(fuigoHome,{recursive:true});fs.writeFileSync(path.join(fuigoHome,'auth.json'),'{}');
      // a held step waits while its gate exists; a release reading "fail" makes that step throw
      globalThis.__rs8Hold=async name=>{
        const gate=path.join(data,'rs8-'+name);
        if(!fs.existsSync(gate))return;
        fs.writeFileSync(gate+'.waiting','');
        while(!fs.existsSync(gate+'.released'))await new Promise(resolve=>setTimeout(resolve,10));
        fs.rmSync(gate,{force:true});
        if(fs.readFileSync(gate+'.released','utf8')==='fail')throw new Error('rs8: the edit turn setup failed');
      };
      const {registerHooks}=await import('node:module');
      registerHooks({load(url,context,next){
        if(!url.endsWith('/server/index.ts'))return next(url,context);
        let source=fs.readFileSync(new URL(url),'utf8');
        const setup='      releaseEngineStart = ownerFirstGate.beginStart(threadId);';
        const taken='            const steerAttempt = steerReceiver.attempt();';
        if(source.split(setup).length!==2||source.split(taken).length!==2)throw Error('rs8 fixture anchor moved');
        source=source.replace(setup,'      if (opts?.editedMessageId) await globalThis.__rs8Hold("edit");\\n'+setup);
        source=source.replace(taken,taken+'\\n            await globalThis.__rs8Hold("steer");');
        return {format:'module-typescript',shortCircuit:true,source};
      }});
    ` });
    await signIn();
  }, 120_000);
  afterAll(async () => { if (fixture) { writeFileSync(turnGate(), "go"); await fixture.close(); } });
  afterEach(async () => {
    await expect.poll(async () => (await api("GET", "/api/bots?messages=0")).body.bots.some((bot: any) => bot.busy), { timeout: 30_000 }).toBe(false);
    rmSync(turnGate(), { force: true });
  }, 40_000);

  it("A takes S and ends before S's line is written; an edit starts B, S's line lands after B's, B's setup throws: S stays delivered and is never sent again", async () => {
    const bot = await createBot("Rs8Edit", "steer");
    await onlyThese(bot.id);
    const route = `/api/bots/${bot.id}/messages`;
    const ownerText = "rs8 owner turn a", steerText = "rs8 steer words s", steerSend = "send-rs8-item1-steer";
    // turn A runs, held open at the turn gate; S is steered into it and the route holds right after the engine took S
    expect((await api("POST", route, { text: ownerText, sendId: "send-rs8-item1-owner" })).status).toBe(202);
    await expect.poll(() => carrying(/^session\/prompt$/, ownerText), { timeout: 30_000 }).toBe(1);
    writeFileSync(hold("steer"), "");
    const steered = api("POST", route, { text: steerText, sendId: steerSend });
    await expect.poll(() => existsSync(hold("steer") + ".waiting"), { timeout: 15_000 }).toBe(true);
    expect(carrying(/interject$/, steerText)).toBe(1);
    // A ends while S's acknowledgement is still unrecorded
    writeFileSync(turnGate(), "go");
    await expect.poll(() => settled(bot.id), { timeout: 30_000 }).toBe(true);
    rmSync(turnGate(), { force: true });
    // the owner edits A's line: turn B starts and its setup holds inside the setup try
    const source = (await messages(bot.threadId)).find((m) => m.role === "user" && m.text === ownerText);
    expect(source, await dump(bot.threadId)).toBeTruthy();
    writeFileSync(hold("edit"), "");
    const edited = api("POST", `${route}/${source.id}/edit`, { text: "rs8 edited turn b", sendId: "send-rs8-item1-edit" });
    await expect.poll(() => existsSync(hold("edit") + ".waiting"), { timeout: 15_000 }).toBe(true);
    // S's acknowledgement is recorded now: its line lands after B's line, naming turn A
    writeFileSync(hold("steer") + ".released", "go");
    expect((await steered).body, await dump(bot.threadId)).toMatchObject({ ok: true, steered: true });
    await expect.poll(() => sendRow(steerSend)?.status, { timeout: 15_000 }).toBe("delivered");
    const promptsBefore = carrying(/^session\/prompt$/, steerText);
    // B's setup throws before the engine accepts B; the engine gate is open, so any turn that carries S again runs to its end
    writeFileSync(turnGate(), "go");
    const seen = new Set<string>();
    writeFileSync(hold("edit") + ".released", "fail");
    const editStatus = (await edited).status;
    for (const end = Date.now() + 8_000; Date.now() < end; await sleep(25)) seen.add(String(sendRow(steerSend)?.status));
    await expect.poll(() => settled(bot.id), { timeout: 30_000 }).toBe(true);
    for (let i = 0; i < 20; i++, await sleep(100)) seen.add(String(sendRow(steerSend)?.status));
    const outcome = { statuses: [...seen], promptsBefore, promptsAfter: carrying(/^session\/prompt$/, steerText) - promptsBefore, interjects: carrying(/interject$/, steerText) };
    console.log(`RS8-ITEM1 edit=${editStatus} ${JSON.stringify(outcome)}`);
    expect(outcome, `${await dump(bot.threadId)}\n${rpc().map((r) => `${r.method} ${JSON.stringify(r.params ?? null).slice(0, 160)}`).join("\n")}`)
      .toEqual({ statuses: ["delivered"], promptsBefore: 0, promptsAfter: 0, interjects: 1 });
  }, 240_000);
});
