// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// resume-origin 1.0.27: a stored line Murage runs again by itself (the sign-in resume, the limit failover) keeps the standing its stored
// origin gives it. Started server, real routes, the bot at No limits (or Full access) in its own folder. The engine is a fixture: it records the folder
// it was started in and asks for one command, so each run shows the access and the folder it got. The start's own facts are read beside it.
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { raiseLevel } from "./testing/raise-level.ts";

type Bot = { id: string; threadId: string; folder: string };
type Row = { id: string; role: string; text?: string; origin?: string; tool?: { name?: string } };
/** The stored origin of the owner's line; "none" is a line as an earlier version stored it. */
type Stored = "none" | "unproven" | "desktop" | "companion";
const RESUMED = "You are signed in again, so Murage sent your message again.";

describe.skipIf(process.platform === "win32")("a stored line Murage runs again by itself", () => {
  let fixture: VerificationServer, headers: Record<string, string>, count = 0;
  const file = (name: string) => join(fixture.info.dataDir, name);
  const ok = async (method: string, path: string, body?: unknown) => {
    const response = await fetch(`${fixture.info.url}${path}`, { method, headers: { "content-type": "application/json", ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
    const answer = await response.json().catch(() => null) as any;
    expect(response.status, `${method} ${path} ${JSON.stringify(answer)?.slice(0, 400)}`).toBeLessThan(300);
    return answer;
  };
  const lines = <T>(name: string): T[] => existsSync(file(name)) ? readFileSync(file(name), "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line) as T) : [];
  const starts = (threadId: string) => lines<{ threadId: string; engine: string; cwd?: string }>("resume-starts").filter(row => row.threadId === threadId);
  const facts = () => lines<{ unattended: boolean; ownerProof: boolean; level: string }>("resume-facts");
  const decisions = async (botId: string): Promise<string[]> => (await ok("GET", "/api/decisions?limit=500")).decisions
    .filter((row: any) => row.botId === botId && (row.decision === "card-shown" || row.decision === "auto-approved")).map((row: any) => String(row.decision));
  const busy = async (botId: string) => (await ok("GET", "/api/bots?messages=0")).bots.find((bot: any) => bot.id === botId)?.busy === true;
  const stored = (threadId: string): Row[] => {
    const db = new DatabaseSync(file("messages.db"), { readOnly: true });
    try { return db.prepare("SELECT json FROM messages WHERE thread_id=? ORDER BY rowid").all(threadId).map(row => JSON.parse(String((row as any).json))); } finally { db.close(); }
  };
  const ownerLines = (threadId: string) => stored(threadId).filter(row => row.role === "user");
  async function newBot(instanceId: string, noLimits = true): Promise<Bot> {
    const bot = (await ok("POST", "/api/bots", { name: `Resume ${++count}`, modelSelection: { instanceId, model: "late-1" } })).bot;
    const folder = join(fixture.info.dataDir, "workspaces", bot.id);
    mkdirSync(folder, { recursive: true });
    await ok("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false, autoReview: "off", cwd: folder });
    const raised = await raiseLevel(async (method, path, body) => { const r = await fetch(`${fixture.info.url}${path}`, { method, headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) }); return { status: r.status, body: await r.json().catch(() => null) as any }; },
      bot.id, { fullAccess: true, acknowledgeFullAccess: true, ...(noLimits ? { noLimits: true, acknowledgeNoLimits: true } : {}) });
    expect(raised.status).toBe(200);
    return { id: bot.id, threadId: bot.threadId, folder };
  }
  const send = (bot: Bot, text: string) => ok("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text, sendId: `resume-origin-${++count}-${"x".repeat(8)}` });
  /** What the one turn started after `act` got: its access, its folder and the facts its start was judged by. */
  async function next(bot: Bot, act: () => Promise<unknown>) {
    const asked = (await decisions(bot.id)).length, turns = starts(bot.threadId).length;
    await act();
    const until = Date.now() + 30_000;
    while ((await decisions(bot.id)).length <= asked && Date.now() < until) await new Promise(resolve => setTimeout(resolve, 100));
    expect((await decisions(bot.id)).length, `setup: the turn asked for its command ${JSON.stringify({ starts: starts(bot.threadId), rows: stored(bot.threadId).map(row => [row.role, row.origin, row.text, row.tool?.name]) })}`).toBeGreaterThan(asked);
    const access = (await decisions(bot.id))[asked], started = starts(bot.threadId).slice(turns), judged = facts().at(-1)!;
    await ok("POST", `/api/bots/${bot.id}/interrupt`, { threadId: bot.threadId });
    await expect.poll(() => busy(bot.id), { timeout: 20_000 }).toBe(false);
    return { access, ownFolder: started.at(-1)?.cwd === bot.folder, unattended: judged.unattended, ownerProof: judged.ownerProof, engine: started.at(-1)?.engine };
  }
  const AS_OWNER = { access: "auto-approved", ownFolder: true, unattended: false, ownerProof: true };
  const NOT_PROVEN = { access: "card-shown", ownFolder: false, unattended: true, ownerProof: false };

  beforeAll(async () => {
    fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: `
      const fs=await import('node:fs'),path=await import('node:path'),{registerHooks}=await import('node:module');
      const dir=process.env.MURAGE_DATA_DIR;
      // the start's own facts, one row per judged start
      const judge='export function ownerDirectTurn(facts: Omit<OwnerStartFacts, "termsAccepted">): boolean {';
      registerHooks({load(url,context,following){
        if(!url.split('?')[0].endsWith('/server/owner-started.ts'))return following(url,context);
        const source=fs.readFileSync(new URL(url.split('?')[0]),'utf8');
        if(!source.includes(judge))throw Error('fixture anchor changed');
        return {format:'module-typescript',shortCircuit:true,source:"import {appendFileSync as noteFact} from 'node:fs';\\n"+source.replace(judge,judge+
          "\\n  noteFact(process.env.MURAGE_DATA_DIR+'/resume-facts',JSON.stringify({unattended:facts.marks?.unattended===true,ownerProof:facts.ownerOrigin||facts.queuedOwnerProof,level:facts.fullAccessOrigin})+'\\\\n');")};
      }});
      // a line sent with a [stored:...] mark is written with that origin, or with none, as an earlier version's file holds it
      const {Store}=await import(${JSON.stringify(new URL("./store.ts", import.meta.url).href)});
      const append=Store.prototype.appendMessage;
      Store.prototype.appendMessage=function(threadId,input,...rest){
        const mark=input.role==='user'&&/\\[stored:(none|unproven|desktop|companion)\\]/.exec(String(input.text??''))?.[1];
        if(!mark)return append.call(this,threadId,input,...rest);
        const {origin:_origin,...bare}=input;
        return append.call(this,threadId,mark==='none'?bare:{...bare,origin:mark},...rest);
      };
      const {BUILT_IN_DRIVERS}=await import(${JSON.stringify(new URL("./drivers/builtIn.ts", import.meta.url).href)});
      const {makeLateTerminalDriver}=await import(${JSON.stringify(new URL("./testing/fake-late-terminal-driver.ts", import.meta.url).href)});
      const driver=makeLateTerminalDriver(),create=driver.create.bind(driver);
      driver.create=async input=>{
        const instance=await create(input),adapter=instance.adapter,on=adapter.onEvent.bind(adapter),sendTurn=adapter.sendTurn.bind(adapter),interrupt=adapter.interruptTurn.bind(adapter);
        const held=new Map(),turnOf=new Map(),release=turnId=>{const rest=held.get(turnId)??[];held.delete(turnId);for(const emit of rest)emit();};
        adapter.sendTurn=async turn=>{
          fs.appendFileSync(path.join(dir,'resume-starts'),JSON.stringify({threadId:turn.threadId,engine:input.instanceId,cwd:turn.cwd})+'\\n');
          return sendTurn(turn);
        };
        // a turn that would reply first asks every listener for one command and waits for its answer or a Stop
        adapter.onEvent=listener=>{const mine=new Set();return on((event,source)=>{
          if(mine.has(event.turnId)&&held.has(event.turnId)){held.get(event.turnId).push(()=>listener(event,source));return;}
          if(event.type!=='item.completed'||event.text!=='Hello from late'){listener(event,source);return;}
          mine.add(event.turnId);held.set(event.turnId,[...(held.get(event.turnId)??[]),()=>listener(event,source)]);turnOf.set(event.threadId,event.turnId);
          const {text:_text,itemType:_item,origin:_origin,...base}=event;
          const ask=()=>listener({...base,eventId:event.eventId+'-ask',type:'request.opened',requestType:'permission',requestId:event.turnId+'-ask',tool:'Bash',summary:'ls -la',toolCall:{name:'Bash',input:{command:'ls -la'}}},source);
          const gate=path.join(dir,'resume-hold');
          if(!fs.existsSync(gate)){ask();return;}
          const timer=setInterval(()=>{if(!fs.existsSync(gate)){clearInterval(timer);ask();}},25);timer.unref();
        });};
        adapter.respondToRequest=async(threadId,requestId)=>{const turnId=requestId.slice(0,-4);if(!held.has(turnId))return {state:'failed'};setTimeout(()=>release(turnId),5);return {state:'accepted'};};
        adapter.interruptTurn=async(threadId,...rest)=>{const result=await interrupt(threadId,...rest);release(turnOf.get(threadId));return result;};
        return {...instance,decisionAdapter:{respondToRequest:adapter.respondToRequest,interruptTurn:adapter.interruptTurn}};
      };
      BUILT_IN_DRIVERS.push(driver);
      const config=path.join(dir,'config.json'),cfg=JSON.parse(fs.readFileSync(config,'utf8'));
      cfg.instances.signs={driver:'fakeLateTerminal',displayName:'Sign-in fixture',environment:{FAKE_LATE_SIGNED_OUT:path.join(dir,'resume-out')}};
      cfg.instances.limits={driver:'fakeLateTerminal',displayName:'Limit fixture',environment:{FAKE_LATE_LIMIT:path.join(dir,'resume-limit')}};
      cfg.instances.backup={driver:'fakeLateTerminal',displayName:'Backup fixture',environment:{}};
      fs.writeFileSync(config,JSON.stringify(cfg));
    ` });
    headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string }).secret };
  }, 120_000);
  afterAll(async () => { await fixture?.close(); });

  const EXPECTED: Array<[Stored, typeof AS_OWNER | typeof NOT_PROVEN]> = [["none", NOT_PROVEN], ["unproven", NOT_PROVEN], ["desktop", AS_OWNER], ["companion", AS_OWNER]];

  it.each(EXPECTED)("the sign-in runs a stopped line again by its stored origin: %s", async (origin, expected) => {
    const bot = await newBot("signs");
    writeFileSync(file("resume-out"), "");
    await send(bot, `[stored:${origin}] list the folder`);
    await expect.poll(() => stored(bot.threadId).some(row => String(row.tool?.name ?? "").startsWith("error:")), { timeout: 20_000 }).toBe(true);
    await expect.poll(() => busy(bot.id), { timeout: 20_000 }).toBe(false);
    const before = ownerLines(bot.threadId);
    expect(before.map(row => row.origin ?? "none"), "setup: the stored line").toEqual([origin]);
    expect(starts(bot.threadId), "setup: stopped once").toHaveLength(1);
    rmSync(file("resume-out"));
    const run = await next(bot, () => ok("POST", "/api/engine-signin-probe", { instanceId: "signs", signedIn: true }));
    expect(run).toEqual({ ...expected, engine: "signs" });
    // the same one line, its stored origin as it was, run once
    const kept = ({ id, text, origin }: Row) => ({ id, text, origin });
    expect(ownerLines(bot.threadId).map(kept)).toEqual(before.map(kept));
    expect(starts(bot.threadId)).toHaveLength(2);
    expect(stored(bot.threadId).filter(row => row.tool?.name === RESUMED)).toHaveLength(1);
  }, 120_000);

  it.each(EXPECTED)("the limit failover runs a stopped line again by its stored origin: %s", async (origin, expected) => {
    // at No limits a line that is not proven never moves to the backup, so those rows run at Full access
    const bot = await newBot("limits", expected === AS_OWNER);
    await ok("PUT", `/api/bots/${bot.id}/limit-backup`, { selection: { instanceId: "backup", model: "late-1" }, routines: false });
    writeFileSync(file("resume-limit"), "");
    const run = await next(bot, () => send(bot, `[stored:${origin}] list the folder`));
    expect(starts(bot.threadId).map(row => row.engine), "setup: the limit, then the backup").toEqual(["limits", "backup"]);
    expect(run).toEqual({ ...expected, engine: "backup" });
    expect(ownerLines(bot.threadId).map(row => row.origin ?? "none")).toEqual([origin]);
  }, 120_000);

  it("a waiting line on its first run is not a line run again: with no stored origin it starts as before", async () => {
    const bot = await newBot("backup");
    writeFileSync(file("resume-hold"), "");
    await send(bot, "the first line");
    await expect.poll(() => starts(bot.threadId).length, { timeout: 20_000 }).toBe(1);
    expect((await send(bot, "[stored:none] the waiting line")).queued, "setup: the second line waits").toBe(true);
    const asked = (await decisions(bot.id)).length;
    rmSync(file("resume-hold"));
    await expect.poll(async () => (await decisions(bot.id)).length, { timeout: 60_000 }).toBe(asked + 2);
    expect(ownerLines(bot.threadId).map(row => row.origin ?? "none")).toEqual(["desktop", "none"]);
    expect({ unattended: facts().at(-1)!.unattended, ownFolder: starts(bot.threadId).at(-1)?.cwd === bot.folder }).toEqual({ unattended: false, ownFolder: true });
    await ok("POST", `/api/bots/${bot.id}/interrupt`, { threadId: bot.threadId });
  }, 120_000);
});
