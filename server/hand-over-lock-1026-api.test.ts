// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Another writer takes the database's write lock at the moment a message goes over to its engine: as the engine hands its turn id back, as
// the prompt's delivery is noted, or right after the turn was accepted. The engine has the message by then, so its answer is kept and shown, and the message is sent once. Real
// server, real routes, two real drivers: the Claude one on the fixture command, and a model service one whose requests a stand-in answers and counts.
import { existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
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
const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const rows = async (threadId: string) => (await api("GET", `/api/threads/${threadId}/messages?limit=200`)).messages as any[];
const answers = (list: any[]) => list.filter(row => row.role === "bot" && row.kind === "text").map(row => row.text);
const failures = (list: any[]) => list.filter(row => row.kind === "activity" && row.tool?.ok === false && !String(row.tool.name).startsWith("engine limit:")).map(row => row.tool.name);
const lines = (file: string) => existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean) : [];
type Engine = "claude" | "service";
/** The requests the engine got whose newest words are these: for the service, each one is a call it would bill. */
const calls = (engine: Engine, words: string) => lines(engine === "claude" ? fixture.fixtureTurnLogPath : at("service-calls"))
  .filter(line => { const last = engine === "claude" ? String(JSON.parse(line).prompt) : String(JSON.parse(line).last); return last.includes(words) && !last.includes(`next after ${words}`); }).length;
const HELD_MS = 3_000;

describe.skipIf(process.platform === "win32")("the write lock is taken as a message goes over to its engine", () => {
  let model = "";
  beforeAll(async () => {
    fixture = await launchVerificationServer(process.env, undefined, { turnLog: { replies: Array.from({ length: 40 }, () => "The engine's answer.") }, instrumentationSource: `
      const fs=await import('node:fs'); const path=await import('node:path');
      const at=name=>path.join(process.env.MURAGE_DATA_DIR,name);
      const file=at('config.json');const cfg=JSON.parse(fs.readFileSync(file,'utf8'));
      cfg.instances={...cfg.instances,openaiCompat:{driver:'openai-compat'}};
      cfg.modelProviders={bank:JSON.stringify([{id:'stand-in',preset:'flux',label:'Flux',enabled:true,key:['sk','flux','stand','in'].join('-'),revision:'r1'}])};
      fs.writeFileSync(file,JSON.stringify(cfg));
      const network=globalThis.fetch;
      globalThis.fetch=async(input,init)=>{
        const url=typeof input==='string'?input:input instanceof URL?input.href:input.url;
        if(!/^https:[/][/]([a-z]+[.])?fluxrouter[.]ai[/]/.test(url))return network(input,init);
        const json=(status,body)=>new Response(JSON.stringify(body),{status,headers:{'content-type':'application/json'}});
        if(url.includes('/models'))return json(200,{data:[{id:'stand-in-model',name:'stand-in-model',architecture:{input_modalities:['text'],output_modalities:['text']},supported_parameters:['tools']}]});
        if(!url.includes('/chat/completions'))return json(404,{});
        const body=JSON.parse(String(init?.body??'{}'));
        fs.appendFileSync(at('service-calls'),JSON.stringify({last:JSON.stringify((body.messages??[]).at(-1)??null)})+String.fromCharCode(10));
        const usage={prompt_tokens:1,completion_tokens:1,total_tokens:2};
        await new Promise(resolve=>setTimeout(resolve,300));
        if(!body.stream)return json(200,{id:'s',object:'chat.completion',choices:[{index:0,message:{role:'assistant',content:"The engine's answer."},finish_reason:'stop'}],usage});
        const part=value=>'data: '+JSON.stringify(value)+'\\n\\n';
        return new Response(part({id:'s',object:'chat.completion.chunk',choices:[{index:0,delta:{role:'assistant',content:"The engine's answer."},finish_reason:null}]})
          +part({id:'s',object:'chat.completion.chunk',choices:[{index:0,delta:{},finish_reason:'stop'}],usage})+'data: [DONE]\\n\\n',{status:200,headers:{'content-type':'text/event-stream'}});
      };
      // the armed moment stops the server's loop until this test holds the lock, so that the very next write meets it
      const nap=ms=>Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,ms);
      globalThis.lockHere=name=>{
        let armed='';try{armed=fs.readFileSync(at('lock-arm'),'utf8')}catch{}
        if(armed!==name)return;
        fs.rmSync(at('lock-arm'));fs.writeFileSync(at('lock-ready'),'1');
        for(const end=Date.now()+15000;!fs.existsSync(at('lock-held'))&&Date.now()<end;)nap(3);
      };
      globalThis.finished=threadId=>fs.writeFileSync(at('finished-'+threadId),'1');
      const {registerHooks}=await import('node:module');
      registerHooks({load(url,context,next){
        const loaded=next(url,context);
        if(url.endsWith('/server/harness/bus.ts'))return {...loaded,source:String(loaded.source).replace('this.deliver(event);', \`
          if(event.type==='item.completed' && event.itemType==='assistant_text')globalThis.lockHere('answer');
          this.deliver(event);
          if(event.type==='turn.completed' && event.ok)globalThis.finished(event.threadId);
        \`)};
        if(!url.endsWith('/server/index.ts'))return loaded;
        let source=String(loaded.source);
        const put=(anchor,text)=>{if(source.split(anchor).length!==2)throw new Error('lock anchor missing: '+anchor);source=source.replace(anchor,()=>text);};
        const direct='{ ...directFence, providerRouteCurrent: routeCurrent })',room='{ ...roomFence, providerRouteCurrent: routeCurrent }, stopRoomTurn)';
        put(direct,direct+".then(value=>{globalThis.lockHere('hand-back');return value;})");
        put(room,room+".then(value=>{globalThis.lockHere('hand-back');return value;})");
        // the acceptance is recorded; what follows it still writes
        const after='// a turn can settle before dispatch returns', member='.then((dispatch) => {';
        put(after,"globalThis.lockHere('accepted');"+after);
        put(member,member+"globalThis.lockHere('accepted');");
        const mark='onEngineWrite: () => { submissionBoundary.noteEngineWrite();';
        if(source.split(mark).length!==3)throw new Error('lock anchor missing: '+mark);
        source=source.replaceAll(mark,()=>mark+" globalThis.lockHere('delivery');");
        return {...loaded,source};
      }});
    ` });
    const proof = await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string };
    headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
    model = (await api("GET", "/api/instances")).instances.find((engine: any) => engine.instanceId === "verification").models.options[0].id;
  }, 120_000);
  afterAll(async () => { await fixture?.close(); });

  const chat = async (name: string, engine: Engine, room: boolean) => {
    const bot = (await api("POST", "/api/bots", { name, modelSelection: { instanceId: "verification", model } })).bot as { id: string; threadId: string };
    await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false });
    if (engine === "service") await api("PATCH", `/api/bots/${bot.id}`, { modelSelection: { instanceId: "openaiCompat", model: "stand-in-model", connectionId: "stand-in" } });
    if (!room) return { bot, threadId: bot.threadId, stop: () => api("POST", `/api/bots/${bot.id}/interrupt`, { threadId: bot.threadId }), send: (text: string) => api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text }) };
    const group = (await api("POST", "/api/groups", { name, memberIds: [bot.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: bot.id } } })).group as { id: string; threadId: string };
    return { bot, threadId: group.threadId, stop: () => api("POST", `/api/groups/${group.id}/interrupt`, { threadId: group.threadId }), send: (text: string) => api("POST", `/api/groups/${group.id}/messages`, { text }) };
  };

  for (const action of ["delete chat", "delete bot", "forget", "room"] as const) it(`retires a saved reply before restart: ${action}`, async () => {
    const room = action === "room", words = `finished before ${action}`;
    const where = await chat(words, "claude", room);
    const dir = at("tmp/waiting-replies");
    const waiting = async () => (await rows(where.threadId)).some(row => row.tool?.name?.includes("waiting to save this reply"));
    const opening = answers(await rows(where.threadId));
    for (const name of ["lock-ready", "lock-held", `finished-${where.threadId}`]) rmSync(at(name), { force: true });
    writeFileSync(at("lock-arm"), "hand-back");
    await where.send(words);
    await expect.poll(() => existsSync(at("lock-ready")), { timeout: 30_000 }).toBe(true);
    const holder = new DatabaseSync(at("messages.db"), { timeout: 10_000 });
    const key = () => holder.prepare("SELECT name FROM transcript_index_state WHERE name GLOB 'waiting_reply:*'").get()?.name;
    const original = key();
    expect(typeof original).toBe("string");
    let saved, removed;
    try {
      holder.exec("BEGIN IMMEDIATE");
      writeFileSync(at("lock-held"), "1");
      await expect.poll(() => existsSync(at(`finished-${where.threadId}`)), { timeout: 15_000 }).toBe(true);
      expect(readdirSync(dir)).toHaveLength(1);
      if (action === "delete chat") await expect.poll(waiting, { timeout: 10_000 }).toBe(true);
      holder.exec("COMMIT");
      await expect.poll(async () => answers(await rows(where.threadId)), { timeout: 20_000 }).toEqual([...opening, "The engine's answer."]);
      saved = { copies: readdirSync(dir).length, waiting: await waiting() };
      if (action === "delete bot") { await pause(6_000); expect.soft(await waiting()).toBe(false); }
      await expect.poll(async () => (await api("GET", "/api/bots?messages=0")).bots.find((b: any) => b.id === where.bot.id)?.busy, { timeout: 20_000 }).not.toBe(true);
      if (action === "delete bot") await api("DELETE", `/api/bots/${where.bot.id}`, {});
      if (action === "delete chat") await api("DELETE", `/api/bots/${where.bot.id}/tasks/${where.threadId}`);
      if (action === "forget") {
        const answer = (await rows(where.threadId)).findLast(row => row.kind === "text" && row.role === "bot");
        await api("POST", "/api/memory/action", { action: "forget", kind: "source", id: `message:${where.threadId}:${answer.id}` });
      }
      removed = { copies: readdirSync(dir).length, oldKey: key() === original };
    } finally { holder.close(); }
    const exited = new Promise(resolve => fixture.child.once("exit", resolve));
    fixture.child.kill("SIGKILL");
    await exited;
    await fixture.restart();
    const proof = await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string };
    headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
    const after = await rows(where.threadId).catch(error => { if (!String(error).includes("answered 404")) throw error; return []; });
    expect({ saved, removed, replies: answers(after).filter(text => text === "The engine's answer.").length, calls: calls("claude", words) })
      .toEqual({ saved: { copies: 0, waiting: false }, removed: { copies: 0, oldKey: false }, replies: room || action === "forget" ? 1 : 0, calls: 1 });
  }, 120_000);

  it("explains a persistent write lock while the owner can still press Stop", async () => {
    const where = await chat("Waiting", "claude", false);
    const opening = answers(await rows(where.threadId));
    for (const name of ["lock-ready", "lock-held"]) rmSync(at(name), { force: true });
    writeFileSync(at("lock-arm"), "hand-back");
    await where.send("wait for the writer");
    await expect.poll(() => existsSync(at("lock-ready")), { timeout: 30_000 }).toBe(true);
    const holder = new DatabaseSync(at("messages.db"), { timeout: 10_000 });
    try {
      holder.exec("BEGIN IMMEDIATE");
      writeFileSync(at("lock-held"), "1");
      await pause(7_000);
      expect((await rows(where.threadId)).map(row => row.tool?.name)).toContain("The database is busy. I’m waiting to save this reply. You don’t need to send it again.");
    } finally { holder.close(); }
    await expect.poll(async () => answers(await rows(where.threadId)), { timeout: 20_000 }).toEqual([...opening, "The engine's answer."]);
  }, 120_000);

  for (const room of [false, true]) for (const engine of ["service", "claude"] as const) it(`${room ? "room" : "chat"} ${engine} keeps a finished answer across two restarts while its write is locked`, async () => {
    const words = `completed-${room ? "room" : "chat"}-${engine}`;
    const where = await chat(words, engine, room);
    const had = (await rows(where.threadId)).length;
    for (const name of ["lock-ready", "lock-held", `finished-${where.threadId}`]) rmSync(at(name), { force: true });
    writeFileSync(at("lock-arm"), engine === "claude" ? "hand-back" : "answer");
    await where.send(words);
    await expect.poll(() => existsSync(at("lock-ready")), { timeout: 30_000 }).toBe(true);
    const holder = new DatabaseSync(at("messages.db"), { timeout: 10_000 });
    try {
      holder.exec("BEGIN IMMEDIATE");
      writeFileSync(at("lock-held"), "1");
      await expect.poll(() => existsSync(at(`finished-${where.threadId}`)), { timeout: 15_000 }).toBe(true);
      process.kill(fixture.info.pid, "SIGKILL");
      await pause(500);
    } finally { holder.close(); }
    for (let boot = 0; boot < 2; boot++) {
      await fixture.restart();
      const proof = await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string };
      headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
      await pause(2_000);
      const said = (await rows(where.threadId)).slice(had);
      expect([answers(said), failures(said), calls(engine, words)]).toEqual([["The engine's answer."], [], 1]);
    }
    await where.send(`next after ${words}`);
    await expect.poll(async () => answers((await rows(where.threadId)).slice(had)).length, { timeout: 20_000 }).toBe(2);
  }, 120_000);

  for (const room of [false, true]) for (const engine of ["claude", "service"] as const) for (const moment of ["hand-back", "delivery", "accepted"] as const)
    it(`${room ? "room" : "chat"}, ${engine}, at the ${moment}: the answer is kept, or nothing was asked and the chat says so, and the next message is answered`, async () => {
      const words = `words-${room ? "room" : "chat"}-${engine}-${moment}`;
      const where = await chat(words, engine, room);
      const had = (await rows(where.threadId)).length;
      for (const name of ["lock-ready", "lock-held"]) rmSync(at(name), { force: true });
      writeFileSync(at("lock-arm"), moment);
      const sending = where.send(words);
      for (const end = Date.now() + 30_000; !existsSync(at("lock-ready")) && Date.now() < end;) await pause(5);
      expect(existsSync(at("lock-ready"))).toBe(true);
      const holder = new DatabaseSync(at("messages.db"), { timeout: 10_000 });
      try {
        holder.exec("BEGIN IMMEDIATE");
        writeFileSync(at("lock-held"), "1");
        await pause(HELD_MS);
        holder.exec("COMMIT");
      } finally { holder.close(); }
      await sending;
      const since = async () => (await rows(where.threadId)).slice(had);
      for (const end = Date.now() + 15_000; !answers(await since()).length && !failures(await since()).length && Date.now() < end;) await pause(100);
      await pause(1_500);
      const first = await since();
      const seen = { answers: answers(first), failures: failures(first), calls: calls(engine, words) };
      if (process.env.HAND_OVER_REPORT) process.stdout.write(`LOCK ${JSON.stringify({ room, engine, moment, ...seen })}\n`);
      // a lock taken between the acceptance and the service's request meets its tools as they start: nothing is asked, nothing is paid, and the
      // chat says so (a room may say it in two lines). At the hand-back and at the delivery the answer is kept, as for every engine.
      if (engine === "service" && moment === "accepted" && seen.calls === 0) expect([seen.answers.length + seen.failures.length > 0, seen.answers.includes("The engine's answer.")]).toEqual([true, false]);
      else expect(seen).toEqual({ answers: ["The engine's answer."], failures: [], calls: 1 });
      await where.send(`next after ${words}`);
      await expect.poll(async () => answers(await since()).length, { timeout: 20_000 }).toBe(seen.answers.length + 1);
    }, 120_000);

  for (const room of [false, true]) it(`${room ? "room" : "chat"} stops a service during hand-back before any paid request`, async () => {
    const words = room ? "stop-in-room" : "stop-in-chat";
    const where = await chat(words, "service", room);
    const had = (await rows(where.threadId)).length;
    for (const name of ["lock-ready", "lock-held"]) rmSync(at(name), { force: true });
    writeFileSync(at("lock-arm"), "hand-back");
    await where.send(words);
    await expect.poll(() => existsSync(at("lock-ready")), { timeout: 30_000 }).toBe(true);
    const holder = new DatabaseSync(at("messages.db"), { timeout: 10_000 });
    let stopped: Promise<any>;
    try {
      holder.exec("BEGIN IMMEDIATE");
      writeFileSync(at("lock-held"), "1");
      await pause(500);
      stopped = where.stop().catch(() => undefined);
      await pause(HELD_MS);
    } finally { holder.close(); }
    expect((await stopped)?.ok).toBe(true);
    await pause(1_500);
    const said = (await rows(where.threadId)).slice(had);
    expect([answers(said), failures(said), calls("service", words)]).toEqual([[], [], 0]);
    await where.send(`next after ${words}`);
    await expect.poll(async () => answers((await rows(where.threadId)).slice(had)), { timeout: 20_000 }).toEqual(["The engine's answer."]);
  }, 120_000);
});
