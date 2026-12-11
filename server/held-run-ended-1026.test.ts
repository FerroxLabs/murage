// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// SWEEP-1210 SE03 (1.0.26): a held item whose routine run has ended (its event budget closed or gone) used to tell the owner "Ask the
// owner to start it again" and offer Retry continuation, which re-ran the same check forever. Now the held walk parks it as ended: no
// Retry (the retry route refuses it), no automatic retry, the plain line says to run the routine again, and the owner's Dismiss clears
// the row. Real server (launchVerificationServer), real held walk (walkHeldContinuations), real retry and dismiss routes over HTTP; the
// seam only seeds the held item in the shape its holder writes (no plain API seeds one) and reads the queue row back.
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";

let fixture: VerificationServer, headers: Record<string, string>;
const at = (name: string) => join(fixture.info.dataDir, name);
const href = (file: string) => JSON.stringify(pathToFileURL(join(process.cwd(), file)).href);
const lines = (name: string) => existsSync(at(name)) ? readFileSync(at(name), "utf8").split("\n").filter(Boolean) : [];
const api = async (method: string, path: string, body?: unknown) => {
  const response = await fetch(`${fixture.info.url}${path}`, { method, headers: { "content-type": "application/json", ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: response.status, body: await response.json().catch(() => null) as any };
};
let seq = 0;
const seam = async (op: string, ...args: unknown[]): Promise<any> => {
  const id = `${op}-${++seq}`;
  writeFileSync(at(`seam-cmd-${id}`), JSON.stringify({ id, op, args }));
  let answer: any;
  for (const end = Date.now() + 30000; !(answer = lines("seam-out").map(line => JSON.parse(line)).find(row => row.id === id)); ) {
    if (Date.now() > end) throw new Error(`seam ${op}: no answer in 30 s`);
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  if (!answer.ok) throw new Error(`seam ${op}: ${answer.error}`);
  return answer.value;
};

describe.skipIf(process.platform === "win32")("SE03 held item of an ended routine run", () => {
  beforeAll(async () => {
    fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: `
      const fs=await import('node:fs'); const path=await import('node:path');
      const {BUILT_IN_DRIVERS}=await import(${href("server/drivers/builtIn.ts")});
      const {makeLateTerminalDriver}=await import(${href("server/testing/fake-late-terminal-driver.ts")});
      const dir=process.env.MURAGE_DATA_DIR; const at=name=>path.join(dir,name);
      const {registerHooks}=await import('node:module');
      registerHooks({load(url,context,next){
        const out=next(url,context);
        if(!url.endsWith('/server/index.ts'))return out;
        const anchor='const heldDispatches = new Set<string>();';
        const source=String(out.source);
        if(source.split(anchor).length!==2)throw new Error('missing held dispatch anchor');
        return {...out,shortCircuit:true,source:source.replace(anchor,anchor+\`
          globalThis.__se03Seam={
            holdEnded:(botId,threadId,id,text,runId,eventId)=>{store.holdTaskContinuation(botId,threadId,text,{id,botId,dispatcher:"direct",principal:JSON.stringify(threadHumanPrincipal(threadId)),
              ...(runId?{runId}:{}),options:{continuationPermissionMode:botPermissionMode(store.bot(botId)),...(eventId===null?{}:{eventId:"se03-ended-event"})}});noteHeldQueue(botId,threadId);},
            holdLegacy:(botId,threadId,id,text)=>{store.holdTaskContinuation(botId,threadId,text,{id,botId,dispatcher:"direct",principal:JSON.stringify(threadHumanPrincipal(threadId)),
              state:"authority",error:"The run this item belongs to has ended, so it can't continue. Ask the owner to start it again.",options:{eventId:"se03-ended-event"}});noteHeldQueue(botId,threadId);},
            holdRun:(botId,threadId,id,text,runId,error)=>{store.holdTaskContinuation(botId,threadId,text,{id,botId,dispatcher:"direct",principal:JSON.stringify(threadHumanPrincipal(threadId)),
              runId,...(error?{state:"authority",error}:{}),options:{continuationPermissionMode:botPermissionMode(store.bot(botId))}});noteHeldQueue(botId,threadId);},
            holdDirect:(botId,threadId,id,text)=>{store.holdTaskContinuation(botId,threadId,text,{id,botId,dispatcher:"direct",principal:JSON.stringify(threadHumanPrincipal(threadId)),
              options:{continuationPermissionMode:botPermissionMode(store.bot(botId))}});noteHeldQueue(botId,threadId);},
            runOn:(runId,threadId,status)=>{const run=routines.indexes.runsById.get(runId);run.threadId=threadId;run.status=status;},
            restoreHold:(botId,threadId,id,on)=>{const item=store.continuationHolder(botId,threadId).heldContinuations.find(item=>item.id===id);
              store.holdTaskContinuation(botId,threadId,item.text,{...item,restoreHeld:on,restoreGen:on?"se03-restore":undefined});noteHeldQueue(botId,threadId);},
            recoveryHold:(botId,threadId,id)=>{const item=store.continuationHolder(botId,threadId).heldContinuations.find(item=>item.id===id);
              store.holdTaskContinuation(botId,threadId,item.text,{...item,state:"recovery",error:"Authorize this saved continuation before it can run."});noteHeldQueue(botId,threadId);},
            taskEvent:(botId,threadId,eventId)=>store.setTaskAutomationEvent(botId,threadId,eventId),
            closeRun:runId=>routines.closeEventBudget(routines.runById(runId).event.id),
            ready:()=>roomEngine.ready,
            request:id=>roomRequest(database(),id)?.state??null,
            tick:()=>roomDispatcher.tick(),
            drain:botId=>walkHeldContinuations(botId),
            held:(botId,threadId)=>store.continuationHolder(botId,threadId)?.heldContinuations??[],
            queueRow:(botId,threadId)=>{const id=store.continuationHolder(botId,threadId)?.heldQueueRowId;return id?store.messageById(threadId,id)?.murage?.held??null:null;},
          };\`)};
      }});
      setInterval(()=>{
        const seam=globalThis.__se03Seam; if(!seam)return;
        for(const name of fs.readdirSync(dir).filter(name=>name.startsWith('seam-cmd-'))){
          const cmd=JSON.parse(fs.readFileSync(at(name),'utf8')); fs.rmSync(at(name),{force:true});
          const out=row=>fs.appendFileSync(at('seam-out'),JSON.stringify({id:cmd.id,...row})+'\\n');
          Promise.resolve().then(()=>seam[cmd.op](...cmd.args)).then(value=>out({ok:true,value:value??null}),error=>out({ok:false,error:String(error?.message??error)}));
        }
      },25).unref();
      // 'no-tools' present: the engine declares no acting tool, so a routine's room request is held for a tool engine (holdQueuedRoomContinuation)
      const late=makeLateTerminalDriver();const create=late.create.bind(late);
      late.create=async input=>{const instance=await create(input);const caps=instance.adapter.capabilities;
        instance.adapter.capabilities=new Proxy(caps,{get:(target,key)=>fs.existsSync(at('no-tools'))&&(key==='agentsMcp'||key==='browserMcp')?false:target[key]});return instance;};
      BUILT_IN_DRIVERS.push(late);
      const file=at('config.json');const cfg=JSON.parse(fs.readFileSync(file,'utf8'));
      cfg.instances.se03={driver:'fakeLateTerminal',environment:{FAKE_LATE_DUMP:at('dump')}};
      fs.writeFileSync(file,JSON.stringify(cfg));
    ` });
    const proof = await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string };
    headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
    for (const end = Date.now() + 30000; !(await seam("ready")); ) { if (Date.now() > end) throw new Error("server not ready"); await new Promise(resolve => setTimeout(resolve, 100)); }
  }, 90000);
  afterAll(async () => { await fixture?.close(); });

  it("SE03 the walk parks it as ended (no Retry, no automatic retry, no 'Ask the owner'); Retry is refused; Dismiss clears the row", async () => {
    const created = await api("POST", "/api/bots", { name: "Routine helper", modelSelection: { instanceId: "se03", model: "late-1" } });
    expect(created.status).toBe(201);
    const bot = created.body.bot as { id: string; threadId: string };
    // a real routine and one real run of it, on a second bot (its run keeps that bot busy, not this one): the held item names that
    // run, so the row's Run again names that routine through the production lookup (endedRoutine -> routines.runById)
    const runner = (await api("POST", "/api/bots", { name: "Routine runner", modelSelection: { instanceId: "se03", model: "late-1" } })).body.bot as { id: string };
    const routine = await api("POST", "/api/routines", { botId: runner.id, name: "Weekly summary", prompt: "Summarize the week", enabled: false, schedule: { type: "interval", everyMinutes: 60, anchorAt: Date.now() } });
    expect(routine.status, JSON.stringify(routine.body)).toBe(201);
    const run = await api("POST", `/api/routines/${routine.body.routine.id}/run`, {});
    expect(run.status, JSON.stringify(run.body)).toBe(201);
    await seam("holdEnded", bot.id, bot.threadId, "se03-item", "Carry on with the weekly summary", run.body.run.id);
    await seam("drain", bot.id);
    const row = await seam("queueRow", bot.id, bot.threadId);
    expect(row?.items?.[0], JSON.stringify(row)).toMatchObject({ id: "se03-item", ended: true });
    expect(row.items[0].routineId, "Run again names the item's own routine").toBe(routine.body.routine.id);
    expect(row.items[0].state, "an ended run offers no Retry continuation").toBeUndefined();
    expect(row.items[0].error).toBe("This run has ended, so this item can't continue. Run the routine again to start a new run.");
    const [held] = await seam("held", bot.id, bot.threadId);
    expect(held).toMatchObject({ state: "authority", runEnded: true });
    expect(held.retryAt, "an ended run is never retried by itself").toBeUndefined();
    const retried = await api("POST", `/api/bots/${bot.id}/held-continuations/se03-item/retry`, { threadId: bot.threadId });
    expect(retried.status).toBe(409);
    const dismissed = await api("POST", `/api/bots/${bot.id}/held-continuations/se03-item/dismiss`, { threadId: bot.threadId });
    expect(dismissed.status, JSON.stringify(dismissed.body)).toBe(200);
    expect(await seam("held", bot.id, bot.threadId)).toEqual([]);
    expect(await seam("queueRow", bot.id, bot.threadId), "the row clears").toBeNull();
  }, 60000);

  it("SE03 a held item whose routine run is gone (no event) is ended too, not 'no longer available' with a looping Retry", async () => {
    const bot = (await api("POST", "/api/bots", { name: "Gone run", modelSelection: { instanceId: "se03", model: "late-1" } })).body.bot as { id: string; threadId: string };
    await seam("holdEnded", bot.id, bot.threadId, "se03-gone", "Carry on", "se03-no-such-run", null);
    await seam("drain", bot.id);
    const row = await seam("queueRow", bot.id, bot.threadId);
    expect(row?.items?.[0], JSON.stringify(row)).toMatchObject({ id: "se03-gone", ended: true, error: "This run has ended, so this item can't continue. Run the routine again to start a new run." });
  }, 60000);

  it("SE03 upgrade: an item an earlier version already parked with 'Ask the owner' is ended too; Retry refused, Dismiss clears it", async () => {
    const bot = (await api("POST", "/api/bots", { name: "Upgraded", modelSelection: { instanceId: "se03", model: "late-1" } })).body.bot as { id: string; threadId: string };
    await seam("holdLegacy", bot.id, bot.threadId, "se03-legacy", "Carry on");
    const row = await seam("queueRow", bot.id, bot.threadId);
    expect(row?.items?.[0], JSON.stringify(row)).toMatchObject({ id: "se03-legacy", ended: true });
    expect(row.items[0].state, "no Retry continuation on an upgraded item").toBeUndefined();
    expect((await api("POST", `/api/bots/${bot.id}/held-continuations/se03-legacy/retry`, { threadId: bot.threadId })).status).toBe(409);
    expect((await api("POST", `/api/bots/${bot.id}/held-continuations/se03-legacy/dismiss`, { threadId: bot.threadId })).status).toBe(200);
    expect(await seam("held", bot.id, bot.threadId)).toEqual([]);
  }, 60000);
  // FABLE f61b5e8152 H1: a queued run (requeued after a restart or a database wait) or one waiting on you is still OPEN; its item is not
  // ended, it waits for the owner's Retry (the base park), with a line that says why. One row per open-but-not-live status.
  for (const status of ["queued", "needs-you"] as const) it(`SE03 H1 a held item whose run is ${status} (open, not live) is not ended: Retry stays`, async () => {
    const bot = (await api("POST", "/api/bots", { name: `Open ${status}`, modelSelection: { instanceId: "se03", model: "late-1" } })).body.bot as { id: string; threadId: string };
    const runner = (await api("POST", "/api/bots", { name: `Runner ${status}`, modelSelection: { instanceId: "se03", model: "late-1" } })).body.bot as { id: string };
    const routine = await api("POST", "/api/routines", { botId: runner.id, name: `Open ${status}`, prompt: "Summarize", enabled: false, schedule: { type: "interval", everyMinutes: 60, anchorAt: Date.now() } });
    const run = await api("POST", `/api/routines/${routine.body.routine.id}/run`, {});
    expect(run.status, JSON.stringify(run.body)).toBe(201);
    await seam("runOn", run.body.run.id, bot.threadId, status);
    await seam("holdRun", bot.id, bot.threadId, `se03-${status}`, "Carry on", run.body.run.id);
    await seam("drain", bot.id);
    const row = await seam("queueRow", bot.id, bot.threadId);
    expect(row?.items?.[0]?.ended, `${status}: an open run's item is not ended (${JSON.stringify(row)})`).toBeUndefined();
    expect(row.items[0].state, `${status}: Retry continuation stays offered`).toBe("authority");
    expect(row.items[0].error).toBe("This item's run isn't going right now. Use Retry continuation once the run is going again.");
    // the legacy line an earlier version wrote for the same open run is not ended either; once the run settles it is
    await seam("holdRun", bot.id, bot.threadId, `se03-${status}`, "Carry on", run.body.run.id, "The original routine run is no longer available.");
    expect((await seam("queueRow", bot.id, bot.threadId))?.items?.[0]?.ended, `${status}: legacy line on an open run`).toBeUndefined();
    await seam("runOn", run.body.run.id, bot.threadId, "completed");
    await seam("holdRun", bot.id, bot.threadId, `se03-${status}`, "Carry on", run.body.run.id, "The original routine run is no longer available.");
    expect((await seam("queueRow", bot.id, bot.threadId))?.items?.[0]?.ended, `${status}: legacy line once the run settled`).toBe(true);
  }, 60000);

  // FABLE f61b5e8152 H2 row 1: the startTurn budget check (server/index.ts startTurn, eventId from the task's automation event on a card
  // continuation), reached by the held walk's direct start: the item is ended, never retried every 30 s.
  it("SE03 H2 startTurn: a direct held item whose task's routine event has ended is parked ended, not retried", async () => {
    const bot = (await api("POST", "/api/bots", { name: "Start turn", modelSelection: { instanceId: "se03", model: "late-1" } })).body.bot as { id: string; threadId: string };
    await seam("holdDirect", bot.id, bot.threadId, "se03-start", "Carry on");
    await seam("taskEvent", bot.id, bot.threadId, "se03-ended-event");
    // the walk may pass over a bot it finds busy: walk again (at most 3 times) until the item has been tried once
    for (let walk = 0; walk < 3 && !(await seam("held", bot.id, bot.threadId))[0]?.error; walk++) {
      await seam("drain", bot.id);
      for (const end = Date.now() + 5000; !(await seam("held", bot.id, bot.threadId))[0]?.error && Date.now() < end; ) await new Promise(resolve => setTimeout(resolve, 100));
    }
    const [held] = await seam("held", bot.id, bot.threadId);
    expect(held, JSON.stringify(held)).toMatchObject({ id: "se03-start", runEnded: true, error: "This run has ended, so this item can't continue. Run the routine again to start a new run." });
    expect(held.retryAt, "an ended run is never retried by itself").toBeUndefined();
    expect((await seam("queueRow", bot.id, bot.threadId))?.items?.[0]).toMatchObject({ id: "se03-start", ended: true });
  }, 60000);

  // FABLE f61b5e8152 H2 room half (ASTRA 037b6714b9): production holds a project routine's room request while the engine has no tools;
  // its run's event budget closes; the engine gets tools back and the held walk hands the request to the room dispatcher. The request of
  // an ended run is never delivered: its item is parked ended (no Retry, no 30 s retry), Dismiss clears it and ends the request, and a
  // later dispatcher tick starts nothing.
  // a project routine's room request, held while the engine has no tools (holdQueuedRoomContinuation)
  const heldRoomRequest = async (name: string) => {
    writeFileSync(at("no-tools"), "");
    const bot = (await api("POST", "/api/bots", { name, modelSelection: { instanceId: "se03", model: "late-1" } })).body.bot as { id: string; threadId: string };
    expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false })).status).toBe(200);
    const project = await api("POST", "/api/projects", { clientId: `se03-${name.replace(/\W/g, "")}`, purpose: "Held notes", mode: "bots", members: [bot.id], leadBotId: bot.id });
    expect(project.status, JSON.stringify(project.body)).toBe(200);
    const group = project.body.group as { id: string; threadId: string };
    const routine = await api("POST", "/api/routines", { botId: bot.id, name: "Room notes", prompt: "Write notes", target: "room-goal", groupId: group.id, enabled: false, schedule: { type: "interval", everyMinutes: 60, anchorAt: Date.now() } });
    expect(routine.status, JSON.stringify(routine.body)).toBe(201);
    const run = await api("POST", `/api/routines/${routine.body.routine.id}/run`, {});
    expect(run.status).toBe(201);
    await expect.poll(async () => (await seam("held", bot.id, group.threadId)).map((entry: any) => entry.dispatcher), { timeout: 30000 }).toEqual(["room-request"]);
    const [{ id: itemId, requestId }] = await seam("held", bot.id, group.threadId);
    return { bot, group, routine, run, itemId: itemId as string, requestId: requestId as string };
  };
  // control: the run's event is still open (the run itself reads "completed" once its request is handed to the room): delivered as before
  it("SE03 H2 room request: a held room request whose run is still open is delivered when tools come back", async () => {
    const { bot, group, requestId } = await heldRoomRequest("Room open");
    rmSync(at("no-tools"), { force: true });
    await seam("drain", bot.id);
    await expect.poll(() => seam("held", bot.id, group.threadId), { timeout: 30000 }).toEqual([]);
    expect(await seam("request", requestId), "an open run's request is delivered").not.toBe("queued");
  }, 90000);
  it("SE03 H2 room request: a held room request whose run has ended is parked ended, not delivered; Dismiss ends the request", async () => {
    const { bot, group, routine, run, itemId, requestId } = await heldRoomRequest("Room request");
    expect(await seam("closeRun", run.body.run.id)).toBe(true);
    rmSync(at("no-tools"), { force: true });
    await seam("drain", bot.id);
    await expect.poll(async () => (await seam("held", bot.id, group.threadId))[0]?.runEnded ?? (await seam("request", requestId)), { timeout: 30000 }).toBe(true);
    const [held] = await seam("held", bot.id, group.threadId);
    expect(held, JSON.stringify(held)).toMatchObject({ id: itemId, runEnded: true, state: "authority", error: "This run has ended, so this item can't continue. Run the routine again to start a new run." });
    expect(held.retryAt, "an ended run's request is never retried by itself").toBeUndefined();
    expect(await seam("request", requestId), "the ended run's request was not delivered").toBe("queued");
    const row = await seam("queueRow", bot.id, group.threadId);
    expect(row?.items?.[0], JSON.stringify(row)).toMatchObject({ id: itemId, ended: true, routineId: routine.body.routine.id });
    expect((await api("POST", `/api/bots/${bot.id}/held-continuations/${itemId}/retry`, { threadId: group.threadId })).status).toBe(409);
    expect((await api("POST", `/api/bots/${bot.id}/held-continuations/${itemId}/dismiss`, { threadId: group.threadId })).status).toBe(200);
    expect(await seam("held", bot.id, group.threadId)).toEqual([]);
    await seam("tick");
    expect(await seam("request", requestId), "Dismiss ends the request: nothing starts it later").toBe("cancelled");
  }, 90000);
  // FABLE/OPUS f33c75a6f4 Medium: the ready gate checked "ended" before the restore hold, so a restore-held item whose run was missing
  // while a restore settled was parked ended for good. It now waits for its release, and only then is it parked ended.
  it("SE03 room request: a restore-held item of an ended run stays restore-held at a dispatcher tick; parked ended once released", async () => {
    const { bot, group, run, itemId, requestId } = await heldRoomRequest("Room restore");
    await seam("restoreHold", bot.id, group.threadId, itemId, true);
    expect(await seam("closeRun", run.body.run.id)).toBe(true);
    rmSync(at("no-tools"), { force: true });
    await seam("tick");
    const [held] = await seam("held", bot.id, group.threadId);
    expect(held, JSON.stringify(held)).toMatchObject({ id: itemId, restoreHeld: true });
    expect(held.runEnded, "a restore-held item is not parked ended while its restore settles").toBeUndefined();
    expect(await seam("request", requestId)).toBe("queued");
    await seam("restoreHold", bot.id, group.threadId, itemId, false);
    await seam("drain", bot.id);
    // released: the held walk ticks the dispatcher (as production does); the ended run's item is parked ended, never delivered
    await expect.poll(async () => (await seam("held", bot.id, group.threadId))[0]?.runEnded ?? (await seam("request", requestId)), { timeout: 30000, message: "released: the ended run's item is parked ended" }).toBe(true);
    expect(await seam("request", requestId), "and its request was never delivered").toBe("queued");
  }, 90000);
  // OPUS/FABLE 04a7c489b4 Medium: the recovery clause of the ready gate (server/index.ts:27480) had no witness. A recovery item (it waits
  // for the owner's Authorize) of an ended run stays a recovery item at a dispatcher tick: not delivered, and not parked ended before the
  // owner has answered it (pre-fix f33c75a6 parked it ended).
  it("SE03 room request: a recovery item of an ended run stays recovery at a dispatcher tick; not delivered, not parked ended", async () => {
    const { bot, group, run, itemId, requestId } = await heldRoomRequest("Room recovery");
    await seam("recoveryHold", bot.id, group.threadId, itemId);
    expect(await seam("closeRun", run.body.run.id)).toBe(true);
    rmSync(at("no-tools"), { force: true });
    await seam("tick");
    const [held] = await seam("held", bot.id, group.threadId);
    expect(held.runEnded, "a recovery item is not parked ended before the owner authorizes it").toBeUndefined();
    expect(held, JSON.stringify(held)).toMatchObject({ id: itemId, state: "recovery" });
    expect(await seam("request", requestId), "a recovery item's request is not delivered").toBe("queued");
  }, 90000);
});
