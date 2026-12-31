// SPDX-License-Identifier: AGPL-3.0-or-later
//
// One message is one model request, and its answer is shown, also when another writer takes the database's write lock as the message goes over
// to its engine: as the engine hands its turn id back, or as the prompt's delivery is noted. Two engines that ask a model themselves (Claude,
// which has the prompt by its hand-back, and Fuigo, which hands back first), in a chat and in a room. The model service is this test's own: it
// counts every request and sees whether the engine stayed for the reply or was ended first. The row without a lock is the same count undisturbed.
// Real server, real routes, real drivers; the engines are the fixture commands.
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";

let fixture: VerificationServer, headers: Record<string, string>;
const at = (name: string) => join(fixture.info.dataDir, name);
const api = async (method: string, path: string, body?: unknown) => {
  const response = await fetch(`${fixture.info.url}${path}`, { method, headers: { "content-type": "application/json", ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
  const json = await response.json() as any;
  if (response.status > 299) throw new Error(`${method} ${path} answered ${response.status}: ${JSON.stringify(json).slice(0, 300)}`);
  return json;
};
const signIn = async () => {
  const proof = await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string };
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
};
const pause = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
const rows = async (threadId: string) => (await api("GET", `/api/threads/${threadId}/messages?limit=200`)).messages as any[];
const answers = (list: any[]) => list.filter(row => row.role === "bot" && row.kind === "text").map(row => row.text);
const failures = (list: any[]) => list.filter(row => row.kind === "activity" && row.tool?.ok === false && !String(row.tool.name).startsWith("engine limit:") && !String(row.tool.name).startsWith("Loading ")).map(row => row.tool.name);
const HELD_MS = Number(process.env.HAND_OVER_HELD_MS ?? 3_000);
const ANSWER = { claude: "The engine's answer.", fuigo: "hello from fake acp" } as const;
type Engine = keyof typeof ANSWER;

/** The model both engines ask. A reply takes 300 ms, and never comes while `silent`. */
let silent = false;
const requests: Array<{ body: string; at: number; done: boolean; cut: boolean }> = [];
const service = createServer((request, response) => {
  let body = "";
  request.on("data", chunk => { body += chunk; });
  request.on("end", () => {
    const entry = { body, at: Date.now(), done: false, cut: false };
    requests.push(entry);
    response.on("close", () => { if (!entry.done) entry.cut = true; });
    if (!silent) setTimeout(() => { if (entry.cut) return; response.end("{}", () => { entry.done = true; }); }, 300);
  });
});

describe.skipIf(process.platform === "win32")("one message is one model request, whatever holds the write lock at its hand-over", () => {
  const models = {} as Record<Engine, string>;
  beforeAll(async () => {
    await new Promise<void>(done => service.listen(0, "127.0.0.1", done));
    fixture = await launchVerificationServer(process.env, undefined, { turnLog: { replies: Array.from({ length: 40 }, () => ANSWER.claude) }, instrumentationSource: `
      const fs=await import('node:fs'); const path=await import('node:path');
      const at=name=>path.join(process.env.MURAGE_DATA_DIR,name);
      fs.writeFileSync(at('model-port'),${JSON.stringify(String((service.address() as AddressInfo).port))});
      process.env.FAKE_ENGINE_MODEL_PORT_FILE=at('model-port');
      const file=at('config.json');const cfg=JSON.parse(fs.readFileSync(file,'utf8'));
      globalThis[Symbol.for('murage.hostPower.testUnwrapped')]=true;
      process.env.MURAGE_ENGINE_EXCLUSION_PATH=${JSON.stringify(resolve("server/testing/engine-exclusion-stub.cjs"))};process.env.NODE_ENV='test';
      // Fuigo's tools start and answer, as on a home
      process.env.FAKE_ACP_MCP_CONNECT='1';process.env.FAKE_ACP_MCP_READY='1';
      const cli=at('stand-in-fuigo.mjs');fs.writeFileSync(cli,'#!/usr/bin/env -S node --experimental-strip-types\\nawait import('+JSON.stringify('file://'+${JSON.stringify(resolve("server/testing/fake-acp-cli.ts"))})+');',{mode:0o755});
      fs.mkdirSync(path.join(process.env.HOME,'.fuigo'),{recursive:true});fs.writeFileSync(path.join(process.env.HOME,'.fuigo','auth.json'),'{}');
      cfg.instances={...cfg.instances,fuigo:{driver:'fuigoAgent',config:{cli}}};
      fs.writeFileSync(file,JSON.stringify(cfg));
      // the armed moment stops the server's loop until this test holds the lock, so that the very next write meets it
      const nap=ms=>Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,ms);
      globalThis.lockHere=name=>{
        let armed='';try{armed=fs.readFileSync(at('lock-arm'),'utf8')}catch{}
        if(armed!==name)return;
        fs.rmSync(at('lock-arm'));fs.writeFileSync(at('lock-ready'),'1');
        for(const end=Date.now()+15000;!fs.existsSync(at('lock-held'))&&Date.now()<end;)nap(3);
      };
      const {registerHooks}=await import('node:module');
      registerHooks({load(url,context,next){
        const loaded=next(url,context);
        if(url.endsWith('/server/harness/bus.ts'))return {...loaded,source:String(loaded.source).replace('this.deliver(event);', "if(event.type==='item.completed' && event.itemType==='assistant_text')globalThis.lockHere('answer'); this.deliver(event);")};
        if(!url.endsWith('/server/index.ts'))return loaded;
        let source=String(loaded.source);
        const put=(anchor,text)=>{if(source.split(anchor).length!==2)throw new Error('lock anchor missing: '+anchor);source=source.replace(anchor,()=>text);};
        const direct='{ ...directFence, providerRouteCurrent: routeCurrent })',room='{ ...roomFence, providerRouteCurrent: routeCurrent }, stopRoomTurn)';
        put(direct,direct+".then(value=>{globalThis.lockHere('hand-back');return value;})");
        put(room,room+".then(value=>{globalThis.lockHere('hand-back');return value;})");
        const mark='onEngineWrite: () => { submissionBoundary.noteEngineWrite();';
        if(source.split(mark).length!==3)throw new Error('lock anchor missing: '+mark);
        source=source.replaceAll(mark,()=>mark+" globalThis.lockHere('delivery');");
        return {...loaded,source};
      }});
    ` });
    await signIn();
    const instances = (await api("GET", "/api/instances")).instances as any[];
    models.claude = instances.find(engine => engine.instanceId === "verification").models.options[0].id;
    models.fuigo = instances.find(engine => engine.instanceId === "fuigo").models.default || "default";
  }, 120_000);
  afterAll(async () => { await fixture?.close(); service.close(); });

  let made = 0;
  const chat = async (engine: Engine, room: boolean) => {
    const name = `Helper ${++made}`;
    const bot = (await api("POST", "/api/bots", { name, modelSelection: { instanceId: "verification", model: models.claude } })).bot as { id: string; threadId: string };
    await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false });
    if (engine === "fuigo") await api("PATCH", `/api/bots/${bot.id}`, { modelSelection: { instanceId: "fuigo", model: models.fuigo }, autoApprove: false, fullAccess: false });
    const talk = (threadId: string, path: string, scope: object) => ({ threadId, send: (text: string) => api("POST", `${path}/messages`, { ...scope, text }), stop: () => api("POST", `${path}/interrupt`, { threadId }) });
    if (!room) return talk(bot.threadId, `/api/bots/${bot.id}`, { threadId: bot.threadId });
    const group = (await api("POST", "/api/groups", { name, memberIds: [bot.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: bot.id } } })).group as { id: string; threadId: string };
    return talk(group.threadId, `/api/groups/${group.id}`, {});
  };
  /** Sends the words and holds the write lock from the armed moment of their hand-over; `during` runs under it. */
  const underLock = async (moment: string, send: () => Promise<unknown>, heldMs: number, during: () => Promise<void> = async () => {}) => {
    for (const name of ["lock-ready", "lock-held"]) rmSync(at(name), { force: true });
    writeFileSync(at("lock-arm"), moment);
    const sending = send(); sending.catch(() => {});
    for (const end = Date.now() + 30_000; !existsSync(at("lock-ready")) && Date.now() < end;) await pause(5);
    expect(existsSync(at("lock-ready"))).toBe(true);
    const holder = new DatabaseSync(at("messages.db"), { timeout: 10_000 });
    try {
      holder.exec("BEGIN IMMEDIATE");
      const held = Date.now();
      writeFileSync(at("lock-held"), "1");
      const work = during(); work.catch(() => {});
      await pause(heldMs);
      holder.exec("COMMIT");
      await work;
      return { held, sending };
    } finally { holder.close(); }
  };
  const count = (words: string) => { const mine = requests.filter(request => request.body.includes(words)); return { requests: mine.length, completed: mine.filter(request => request.done).length, cut: mine.filter(request => request.cut).length, at: mine.map(request => request.at) }; };

  for (const room of [false, true]) for (const engine of ["claude", "fuigo"] as const) for (const moment of ["no lock", "hand-back", "delivery", "answer"] as const)
    it(`${room ? "room" : "chat"}, ${engine}, ${moment === "no lock" ? moment : `a lock at the ${moment}`}: one request, answered, and the next message is answered`, async () => {
      const words = `zq${room ? "r" : "c"}-${engine}-${moment.replace(" ", "")}-zq`;
      const where = await chat(engine, room);
      const had = (await rows(where.threadId)).length, since = async () => (await rows(where.threadId)).slice(had);
      const { held, sending } = moment === "no lock" ? { held: 0, sending: where.send(words) } : await underLock(moment, () => where.send(words), HELD_MS);
      await sending;
      for (const end = Date.now() + 25_000; !answers(await since()).length && !failures(await since()).length && Date.now() < end;) await pause(100);
      await pause(2_500); // a second request would come now
      const first = await since(), { at: asked, ...counted } = count(words);
      const seen = { answers: answers(first), failures: failures(first), ...counted };
      if (process.env.HAND_OVER_REPORT) process.stdout.write(`ONCE ${JSON.stringify({ room, engine, moment, heldMs: held ? HELD_MS : 0, askedMs: asked.map(time => held ? time - held : null), ...seen })}\n`);
      expect(seen).toEqual({ answers: [ANSWER[engine]], failures: [], requests: 1, completed: 1, cut: 0 });
      await where.send("and the next one");
      await expect.poll(async () => answers(await since()).length, { timeout: 25_000 }).toBe(2);
    }, 120_000);

  for (const room of [false, true]) for (const engine of ["claude", "fuigo"] as const) for (const moment of ["hand-back", "delivery"] as const)
    it(`${room ? "room" : "chat"}, ${engine}, a Stop during a lock at the ${moment}: answered at once, nothing comes of the message, the next one runs once`, async () => {
      const words = `zs${room ? "r" : "c"}-${engine}-${moment}-zs`, where = await chat(engine, room);
      const had = (await rows(where.threadId)).length, since = async () => (await rows(where.threadId)).slice(had);
      let stopMs = -1;
      silent = true;
      try {
        const { sending } = await underLock(moment, () => where.send(words), 4_000, async () => { await pause(1_000); const began = Date.now(); const stopped = await where.stop().catch(() => undefined); stopMs = Date.now() - began; expect(stopped?.ok).toBe(true); });
        await sending;
        await pause(3_000);
      } finally { silent = false; }
      const stopped = await since(), { at: _asked, ...counted } = count(words);
      if (process.env.HAND_OVER_REPORT) process.stdout.write(`ONCE-STOP ${JSON.stringify({ room, engine, moment, stopMs, ...counted, answers: answers(stopped), failures: failures(stopped) })}\n`);
      expect({ answers: answers(stopped), failures: failures(stopped), completed: counted.completed }).toEqual({ answers: [], failures: [], completed: 0 });
      expect(counted.requests).toBeLessThanOrEqual(1);
      expect(stopMs, "the Stop does not wait for the lock").toBeGreaterThanOrEqual(0);
      expect(stopMs, "the Stop does not wait for the lock").toBeLessThan(2_500);
      const next = `zn${words}`.replaceAll("zs", "zm");
      await where.send(next);
      await expect.poll(async () => answers(await since()), { timeout: 25_000 }).toEqual([ANSWER[engine]]);
      expect(count(next).requests).toBe(1);
    }, 120_000);

  for (const engine of ["claude", "fuigo"] as const) it(`${engine}: a server that dies during a lock at the delivery does not send the message again after its start, says so, and the next message runs`, async () => {
    for (const room of [false, true]) {
      const words = `zk${room ? "r" : "c"}-${engine}-zk`, where = await chat(engine, room);
      const had = (await rows(where.threadId)).length, since = async () => (await rows(where.threadId)).slice(had);
      silent = true;
      let before = 0;
      try { await underLock("delivery", () => where.send(words), 1_500, async () => { await pause(1_000); process.kill(fixture.info.pid, "SIGKILL"); }); await pause(500); before = count(words).requests; }
      finally { silent = false; }
      await fixture.restart();
      await signIn();
      await pause(8_000);
      const said = await since();
      if (process.env.HAND_OVER_REPORT) process.stdout.write(`ONCE-KILL ${JSON.stringify({ room, engine, before, after: count(words).requests, answers: answers(said), failures: failures(said) })}\n`);
      expect([count(words).requests, answers(said), failures(said).length]).toEqual([before, [], 1]);
      expect(failures(said)[0]).toContain("Murage closed while this was running");
      await where.send("and the next one");
      await expect.poll(async () => answers(await since()), { timeout: 30_000 }).toEqual([ANSWER[engine]]);
    }
  }, 180_000);
});
