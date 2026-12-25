// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// HELD-PARK-BEFORE-SEND (q1025-heldcard, fd-heldcard3-ARB C2/C4; Sean Rooms OK: nothing re-dispatches). A held item is consumed only when the
// engine accepts the turn that carries it. Before the fix, a process that died after the engine write and before that acceptance left the
// item runnable, and the restarted server sent it a second time. Now the item is parked as authority by the turn's submission check, before
// the write, so after the restart nothing runs it again and only the owner's retry offers it (once).
// One row per production site that carries a held item to an engine (SITES.md): the room turn (startCardContinuation -> runGroupMemberTurn,
// dispatcher "room"), the direct turn (startTurn with heldContinuationId, dispatcher "direct"), and the room dispatcher's request start
// (startRoomRequestTurn -> runGroupMemberTurn, dispatcher "room-request"), whose parked row offers no retry (C4). The room request is held
// by production itself (ASTRA :17177): a project routine's Run now (the API) while the bot's engine has no tools is held by
// holdQueuedRoomContinuation (the only holder of a room request: a wake or a routine); once the engine has tools again the held walk hands
// it back to the room dispatcher (roomDispatcher.tick), which starts it with the held item.
// PARK-WRITE-FAILS: the roster file cannot be written while the engine write is asked for (on v6a the held queue lives in bots.json /
// groups.json, written by atomic rename, so a SQLite lock cannot reach it; a failing write is the reachable form): the check refuses the
// send (no prompt reaches the engine) instead of sending an item that was never parked, and the server outlives the refusal (the held
// drain that follows it, drainHeldContinuations, logs a walk that meets the unwritable roster). Its room request row is the C2 witness of the
// request dispatch (startRoomRequestTurn -> runGroupMemberTurn): v6a writes the prompt with the item unparked. In KILL-IN-FLIGHT the room
// request row is the C4 witness: v6a already ends a request cut by a restart at boot, so its send count is a guard there, and its parked
// row must offer no retry.
// STOP-LOCK-RESTART (fd-heldcard3-ARB W3, the double budget): the owner stops the turn through its real interrupt route while the engine
// holds it, and another writer holds the messages.db lock for 75 s from the interrupt: past the owner line's 30 s for the failure handling
// and past the next 30 s its writes wait outside it. Then Murage dies and restarts. Before the fix the item was put back only by that failure
// handling, which lost the lock and put the item back for an automatic retry ("database is locked"), so it ran again after the restart.
// Owner of the parking: server/index.ts (parkHeldContinuation, the room and direct submissionBoundary checks; noteHeldQueue for C4).
// Real server, real engine boundary (the fixture engine calls the harness fence before its prompt write), real SIGKILL and restart; the seam
// only seeds the room and direct held items in the shape their holders write (no plain API seeds one) and calls the production drain.
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { CLOSE_1025_INSTRUMENTATION } from "./testing/project-close-1025.ts";
import { armLockAfterCommit, LOCK_AFTER_COMMIT_SOURCE, lockAfterCommitLog, releaseLockAfterCommit } from "./testing/lock-after-commit.ts";
import { writeWhole } from "./testing/whole-file.ts";

let fixture: VerificationServer, headers: Record<string, string>;
const at = (name: string) => join(fixture.info.dataDir, name);
const href = (file: string) => JSON.stringify(pathToFileURL(join(process.cwd(), file)).href);
const lines = (name: string) => existsSync(at(name)) ? readFileSync(at(name), "utf8").split("\n").filter(Boolean) : [];
const api = async (method: string, path: string, body?: unknown) => {
  const response = await fetch(`${fixture.info.url}${path}`, { method, headers: { "content-type": "application/json", ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: response.status, body: await response.json().catch(() => null) as any };
};
const signIn = async () => {
  const proof = await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string };
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
};
const dump = () => lines("dump").map(line => JSON.parse(line));
// a send is the engine being handed a turn (its first dump row); a written prompt is the engine's write once the fence passed
const sends = (threadId: string) => dump().filter(row => row.threadId === threadId && row.turnId && !row.prompt && !row.tool && !row.refused).length;
const written = (threadId: string) => dump().filter(row => row.threadId === threadId && row.turnId && row.prompt).length;
let seq = 0;
/** One seam call in the server process; resolves with its answer once the call settles. */
const seam = async (op: string, ...args: unknown[]): Promise<any> => {
  const id = `${op}-${++seq}`;
  writeWhole(at(`seam-cmd-${id}`), JSON.stringify({ id, op, args }));
  let answer: any;
  for (const end = Date.now() + 30000; !(answer = lines("seam-out").map(line => JSON.parse(line)).find(row => row.id === id)); ) {
    if (Date.now() > end) throw new Error(`seam ${op}: no answer in 30 s`);
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  if (!answer.ok) throw new Error(`seam ${op}: ${answer.error}`);
  return answer.value;
};
const clearGate = () => { for (const name of ["gate", "gate.waiting", "no-tools"]) rmSync(at(name), { force: true }); };
/** The process dies where it stands: no close handler, no failure path runs (a power cut or a crash). */
const killAndRestart = async () => {
  const child = fixture.child;
  const exited = new Promise(resolve => { if (child.exitCode !== null || child.signalCode !== null) resolve(null); else child.once("exit", resolve); });
  process.kill(fixture.info.pid, "SIGKILL");
  await exited;
  await fixture.restart();
  await signIn();
  await expect.poll(() => seam("ready"), { timeout: 30000 }).toBe(true);
};
type Made = { botId: string; threadId: string; heldId: string; groupId?: string };
const makeBot = async (name: string) => {
  const bot = (await api("POST", "/api/bots", { name, modelSelection: { instanceId: "twofence", model: "late-1" } })).body.bot as { id: string; threadId: string };
  expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false })).status).toBe(200);
  return bot;
};
const makeRoom = async (name: string, botId: string) => (await api("POST", "/api/groups", { name, memberIds: [botId], setup: { bulletin: "", defaultResponder: { kind: "member", botId } } })).body.group as { id: string; threadId: string };
/** Each production site, seeded in the shape its holder writes, then started by the production entry (the drain, or the room dispatcher). */
const SITES: Array<{ site: string; start: (tag: string, beforeDispatch?: (heldId: string) => void) => Promise<Made>; ownerRetry: boolean }> = [
  { site: "room turn (dispatcher room)", ownerRetry: true, start: async (tag) => {
    const bot = await makeBot(`Room ${tag}`); const room = await makeRoom(`Room ${tag}`, bot.id);
    await seam("holdRoom", bot.id, room.threadId, `room-${tag}`, `ROOM_${tag}_CANARY`);
    await seam("drainStart", bot.id);
    return { botId: bot.id, threadId: room.threadId, heldId: `room-${tag}`, groupId: room.id };
  } },
  { site: "direct turn (dispatcher direct)", ownerRetry: true, start: async (tag) => {
    const bot = await makeBot(`Direct ${tag}`);
    await seam("holdDirect", bot.id, bot.threadId, `direct-${tag}`, `DIRECT_${tag}_CANARY`);
    await seam("drainStart", bot.id);
    return { botId: bot.id, threadId: bot.threadId, heldId: `direct-${tag}` };
  } },
  { site: "room request (dispatcher room-request)", ownerRetry: false, start: async (tag, beforeDispatch) => {
    // the bot's engine has no tools while the routine runs: production holds the routine's request (holdQueuedRoomContinuation)
    writeFileSync(at("no-tools"), "");
    const bot = await makeBot(`Request ${tag}`);
    const project = await api("POST", "/api/projects", { clientId: `held-park-${tag}`, purpose: "Held notes", mode: "bots", members: [bot.id], leadBotId: bot.id });
    expect(project.status, JSON.stringify(project.body)).toBe(200);
    const group = project.body.group as { id: string; threadId: string };
    const routine = await api("POST", "/api/routines", { botId: bot.id, name: `Notes ${tag}`, prompt: `REQUEST_${tag}_CANARY`, target: "room-goal", groupId: group.id, enabled: false, schedule: { type: "interval", everyMinutes: 60, anchorAt: Date.now() } });
    expect(routine.status, JSON.stringify(routine.body)).toBe(201);
    expect((await api("POST", `/api/routines/${routine.body.routine.id}/run`, {})).status).toBe(201);
    let held: any[] = [];
    await expect.poll(async () => (held = await seam("held", bot.id, group.threadId)).map((entry: any) => entry.dispatcher), { timeout: 30000 }).toEqual(["room-request"]);
    expect(sends(group.threadId), "a request held for a tool-capable engine reached the engine").toBe(0);
    // the engine has tools again: the held walk hands the request to the room dispatcher, which starts it with its held item
    beforeDispatch?.(held[0].id);
    rmSync(at("no-tools"), { force: true });
    await seam("drainStart", bot.id);
    return { botId: bot.id, threadId: group.threadId, heldId: held[0].id, groupId: group.id };
  } },
];

describe.skipIf(process.platform === "win32")("HELD-PARK-BEFORE-SEND", () => {
  beforeAll(async () => {
    fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: `${CLOSE_1025_INSTRUMENTATION}
      ${LOCK_AFTER_COMMIT_SOURCE}
      const fs=await import('node:fs'); const path=await import('node:path');
      const {BUILT_IN_DRIVERS}=await import(${href("server/drivers/builtIn.ts")});
      const {makeLateTerminalDriver}=await import(${href("server/testing/fake-late-terminal-driver.ts")});
      const dir=process.env.MURAGE_DATA_DIR; const at=name=>path.join(dir,name);
      const {registerHooks}=await import('node:module');
      // the seam: production functions of index.ts, called from command files (no plain API seeds a held item)
      registerHooks({load(url,context,next){
        const out=next(url,context);
        if(!url.endsWith('/server/index.ts'))return out;
        const anchor='const heldDispatches = new Set<string>();';
        const authorize='authorize: request => authorizeWork({ edge: "dispatch",';
        if(String(out.source).split(authorize).length!==2)throw new Error('missing room authorize anchor');
        const source=String(out.source).replace(authorize,'authorize: request => globalThis.__heldParkRefusal?.(request.id) ?? authorizeWork({ edge: "dispatch",');
        if(source.split(anchor).length!==2)throw new Error('missing held dispatch anchor');
        return {...out,shortCircuit:true,source:source.replace(anchor,anchor+\`
          globalThis.__heldParkSeam={
            holdRoom:(botId,threadId,id,text)=>{store.holdTaskContinuation(botId,threadId,text,{id,dispatcher:"room",principal:JSON.stringify(threadHumanPrincipal(threadId)),
              options:{continuationPermissionMode:botPermissionMode(store.bot(botId)),roomAudience:turnSessionAudience(threadId,{origin:latestRoomUserMessage(threadId)?.origin})}});noteHeldQueue(botId,threadId);},
            holdDirect:(botId,threadId,id,text)=>{store.holdTaskContinuation(botId,threadId,text,{id,dispatcher:"direct",principal:JSON.stringify(threadHumanPrincipal(threadId)),
              options:{continuationPermissionMode:botPermissionMode(store.bot(botId))}});noteHeldQueue(botId,threadId);},
            ready:()=>roomEngine.ready,
            roomBusy:(groupId,threadId)=>roomTurnBusy(groupId,threadId),
            pump:()=>pumpRoomDispatcher(),
            drain:botId=>walkHeldContinuations(botId),
            drainStart:botId=>{void walkHeldContinuations(botId);},
            held:(botId,threadId)=>store.continuationHolder(botId,threadId)?.heldContinuations??[],
            queueRow:(botId,threadId)=>{const id=store.continuationHolder(botId,threadId)?.heldQueueRowId;return id?store.messageById(threadId,id)?.murage?.held??null:null;},
          };\`)};
      }});
      globalThis.__heldParkRefusal=id=>{
        if(!fs.existsSync(at('dispatch-refusal'))||fs.existsSync(at('engine-refusal')))return;
        const [requestId,retry]=fs.readFileSync(at('dispatch-refusal'),'utf8').split(':');
        if(requestId===id)return {ok:false,retry,code:retry==='queue'?'shared_paused':'archived',line:'Fixture dispatch refusal'};
      };
      setInterval(()=>{
        const seam=globalThis.__heldParkSeam; if(!seam)return;
        for(const name of fs.readdirSync(dir).filter(name=>name.startsWith('seam-cmd-'))){
          const cmd=JSON.parse(fs.readFileSync(at(name),'utf8')); fs.rmSync(at(name),{force:true});
          const out=row=>fs.appendFileSync(at('seam-out'),JSON.stringify({id:cmd.id,...row})+'\\n');
          Promise.resolve().then(()=>seam[cmd.op](...cmd.args)).then(value=>out({ok:true,value:value??null}),error=>out({ok:false,error:String(error?.message??error)}));
        }
      },25).unref();
      // PARK-WRITE-FAILS: with 'break-park-at-send' present, the engine's sendTurn first makes the roster file unwritable for 3 s (a
      // directory where bots.json is replaced, as a full or failing disk refuses the write); 'restored' marks the file back
      // 'no-tools' present: the engine declares no acting tool (a text-only route), so a routine's room request is held for a tool engine
      const late=makeLateTerminalDriver();const create=late.create.bind(late);
      late.create=async input=>{const instance=await create(input);const send=instance.adapter.sendTurn.bind(instance.adapter);
        const caps=instance.adapter.capabilities;instance.adapter.capabilities=new Proxy(caps,{get:(target,key)=>fs.existsSync(at('no-tools'))&&(key==='agentsMcp'||key==='browserMcp')?false:target[key]});
        instance.adapter.sendTurn=async(...args)=>{
          if(fs.existsSync(at('engine-refusal'))){fs.rmSync(at('engine-refusal'));throw Object.assign(new Error('Fixture engine refusal'),{status:403});}
          if(fs.existsSync(at('break-park-at-send'))){fs.rmSync(at('break-park-at-send'));fs.renameSync(at('bots.json'),at('bots.json.saved'));
            fs.mkdirSync(at('bots.json'));fs.writeFileSync(path.join(at('bots.json'),'keep'),'');fs.writeFileSync(at('broken'),'');
            setTimeout(()=>{fs.rmSync(at('bots.json'),{recursive:true,force:true});fs.renameSync(at('bots.json.saved'),at('bots.json'));fs.writeFileSync(at('restored'),'');},3000);}
          return send(...args);};
        return instance;};
      BUILT_IN_DRIVERS.push(late);
      const file=at('config.json');const cfg=JSON.parse(fs.readFileSync(file,'utf8'));
      // the Claude shape: the launch fence is asked first (the turn goes to the engine), then the engine waits on 'gate' before it hands
      // the turn back, then its prompt's own fence and write ({prompt:true}); the acceptance (which consumes a held item) comes after
      cfg.instances.twofence={driver:'fakeLateTerminal',environment:{FAKE_LATE_DUMP:at('dump'),FAKE_LATE_TWO_FENCES:'1',FAKE_LATE_SESSION_GATE:at('gate')}};
      fs.writeFileSync(file,JSON.stringify(cfg));
    ` });
    await signIn();
    for (const end = Date.now() + 30000; !(await seam("ready")); ) { if (Date.now() > end) throw new Error("room engine not ready"); await new Promise(resolve => setTimeout(resolve, 100)); }
  }, 90000);
  afterAll(async () => { await fixture?.close(); });

  const request = (id: string) => {
    const db = new DatabaseSync(at("messages.db"), { readOnly: true });
    try { return db.prepare("SELECT state, refusal, dispatched_at FROM room_requests WHERE id = ?").get(id); }
    finally { db.close(); }
  };
  const roomRequestSite = SITES[2]!;
  const parkRequest = async (tag: string, refusal?: string) => {
    const made = await roomRequestSite.start(tag, id => {
      writeFileSync(at("engine-refusal"), "");
      if (refusal) writeFileSync(at("dispatch-refusal"), `${id}:${refusal}`);
    });
    await expect.poll(async () => (await seam("held", made.botId, made.threadId))[0]?.state, { timeout: 15_000 }).toBe("authority");
    return made;
  };

  it("offers Retry only while the parked room request can still run", async () => {
    const made = await parkRequest("park-retry");
    expect(request(made.heldId)).toMatchObject({ state: "queued" });
    const queue = await seam("queueRow", made.botId, made.threadId);
    expect(queue?.items?.find((item: { id: string }) => item.id === made.heldId)?.state).toBe("authority");
  }, 60_000);

  it.each(["queue", "never"])("a %s dispatch refusal leaves an authority-parked request for the owner", async retry => {
    const made = await parkRequest(`park-${retry}`, retry);
    try { await seam("pump"); }
    finally { rmSync(at("dispatch-refusal"), { force: true }); }
    expect(request(made.heldId), "the pump must preserve the owner's parked request")
      .toEqual({ state: "queued", refusal: "engine_dispatch", dispatched_at: null });
    expect(sends(made.threadId)).toBe(0);
    await expect.poll(() => seam("roomBusy", made.groupId, made.threadId), { timeout: 15_000 }).toBe(false);
    writeFileSync(at("gate"), "");
    expect((await api("POST", `/api/bots/${made.botId}/held-continuations/${made.heldId}/retry`, { threadId: made.threadId })).status).toBe(200);
    await expect.poll(() => written(made.threadId), { timeout: 15_000 }).toBe(1);
    await seam("pump");
    expect(sends(made.threadId)).toBe(1);
  }, 60_000);

  it("a writer lock immediately after the routine dispatch returns its request to the queue", async () => {
    clearGate();
    writeFileSync(at("no-tools"), "");
    const bot = await makeBot("Request lock fixture");
    const project = await api("POST", "/api/projects", { clientId: "dispatch-lock", purpose: "Held notes", mode: "bots", members: [bot.id], leadBotId: bot.id });
    expect(project.status).toBe(200);
    const group = project.body.group as { id: string; threadId: string };
    const routine = await api("POST", "/api/routines", { botId: bot.id, name: "Notes", prompt: "Write fixture notes.", target: "room-goal", groupId: group.id, enabled: false, schedule: { type: "interval", everyMinutes: 60, anchorAt: Date.now() } });
    expect(routine.status).toBe(201);
    const row = () => {
      const db = new DatabaseSync(at("messages.db"), { readOnly: true });
      try { return db.prepare("SELECT id, state, refusal FROM room_requests WHERE group_id = ? AND verb = 'routine'").get(group.id); }
      finally { db.close(); }
    };
    const id = "routine-dispatch";
    armLockAfterCommit(fixture.info.dataDir, "SET state='running', dispatched_at=", 0, id, "room-dispatcher");
    await new Promise(resolve => setTimeout(resolve, 100));
    const run = api("POST", `/api/routines/${routine.body.routine.id}/run`, {}).catch(() => undefined);
    try {
      await expect.poll(() => lockAfterCommitLog(fixture.info.dataDir), { timeout: 10_000 }).toContain(`taken ${id}`);
      expect(row()).toMatchObject({ state: "running" });
      await new Promise(resolve => setTimeout(resolve, 2_500));
    } finally { releaseLockAfterCommit(fixture.info.dataDir, id); }
    await run;
    const end = Date.now() + 8_000;
    while (Date.now() < end && row()?.refusal !== "engine_tools" && fixture.child.exitCode === null) {
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    expect(row(), "the routine must be dispatched again and held for a tool engine").toMatchObject({ state: "queued", refusal: "engine_tools" });
    expect(sends(group.threadId)).toBe(0);
    rmSync(at("no-tools"), { force: true });
    writeFileSync(at("gate"), "");
    await seam("drain", bot.id);
    await expect.poll(() => written(group.threadId), { timeout: 15_000 }).toBe(1);
    await seam("pump");
    expect(sends(group.threadId)).toBe(1);
  }, 60_000);

  for (const row of SITES) {
    it(`KILL-IN-FLIGHT ${row.site}: a held item the engine was handed before the process died is parked, and the restart does not send it again`, async () => {
      clearGate();
      const made = await row.start("kill");
      // the engine has the turn (its launch fence passed) and has not handed it back: nothing has accepted it yet
      await expect.poll(() => existsSync(at("gate.waiting")), { timeout: 30000 }).toBe(true);
      expect(sends(made.threadId)).toBe(1);
      await killAndRestart();
      clearGate();
      writeFileSync(at("gate"), "");
      let drained = false;
      void seam("drain", made.botId).then(() => { drained = true; }, () => {});
      // a base that left the item runnable sends it again; either outcome ends the wait (the room dispatcher runs a request on its own)
      await expect.poll(() => sends(made.threadId) > 1 || drained, { timeout: 30000 }).toBe(true);
      await new Promise(resolve => setTimeout(resolve, 2000));
      expect(sends(made.threadId), "the held item was sent a second time after the restart").toBe(1);
      expect(await seam("held", made.botId, made.threadId)).toEqual([expect.objectContaining({ id: made.heldId, state: "authority",
        // a room request is ended at boot (its own reason); the room and direct items carry the park's
        ...(row.ownerRetry ? { error: expect.stringContaining("sent to the engine once") } : {}) })]);
      const queue = await seam("queueRow", made.botId, made.threadId);
      const item = queue?.items?.find((entry: any) => entry.id === made.heldId);
      if (row.ownerRetry) {
        // the owner's row offers the retry, and the owner's continue runs it exactly once more
        expect(item?.state).toBe("authority");
        expect((await api("POST", `/api/bots/${made.botId}/held-continuations/${made.heldId}/retry`, { threadId: made.threadId })).status).toBe(200);
        await expect.poll(() => written(made.threadId), { timeout: 30000 }).toBe(1);
        await expect.poll(() => seam("held", made.botId, made.threadId), { timeout: 30000 }).toEqual([]);
        await seam("drain", made.botId);
        expect(sends(made.threadId), "the owner's continue ran the item more than once").toBe(2);
      } else {
        // C4: a parked room request offers no retry (its row carries no state, so no Retry button)
        expect(item, "the parked request is listed in its queue row").toBeTruthy();
        expect(item.state, "a parked room request offers a retry").toBeUndefined();
      }
    }, 180000);
  }

  // the room turn only: a Stop of the direct turn already parks its item on v6a (its stopped dispatch is not retryable), so it is no witness
  for (const row of SITES.filter(entry => entry.site.startsWith("room turn"))) {
    it(`STOP-LOCK-RESTART ${row.site}: a Stop, a database lock held past both owner budgets, then a restart: the held item is not sent again`, async () => {
      clearGate();
      const made = await row.start("stoplock");
      await expect.poll(() => existsSync(at("gate.waiting")), { timeout: 30000 }).toBe(true);
      expect(sends(made.threadId)).toBe(1);
      // the owner's Stop on its real route (answered once the cut turn settles, so it is not awaited here)
      const stopping = api("POST", made.groupId ? `/api/groups/${made.groupId}/interrupt` : `/api/bots/${made.botId}/interrupt`, { threadId: made.threadId }).catch(() => null);
      await new Promise(resolve => setTimeout(resolve, 1000));
      // another writer (a second process) takes the database lock and holds it 75 s from the interrupt; the engine hands back meanwhile
      const holder = new DatabaseSync(at("messages.db"));
      try {
        holder.exec("PRAGMA busy_timeout=10000"); holder.exec("BEGIN IMMEDIATE");
        writeFileSync(at("gate"), "");
        await new Promise(resolve => setTimeout(resolve, 75000));
        holder.exec("COMMIT");
      } finally { holder.close(); }
      await stopping;
      await new Promise(resolve => setTimeout(resolve, 3000));
      // the restart the cut turn asks for, as a hard stop: only what is on disk survives it
      await killAndRestart();
      // an item put back for an automatic retry runs again once its retryAt comes due: wait that out, then walk the queue
      const due = Math.max(0, ...(await seam("held", made.botId, made.threadId)).map((entry: any) => (entry.retryAt ?? 0) - Date.now()));
      await new Promise(resolve => setTimeout(resolve, due + 1000));
      let drained = false;
      void seam("drain", made.botId).then(() => { drained = true; }, () => {});
      await expect.poll(() => sends(made.threadId) > 1 || drained, { timeout: 30000 }).toBe(true);
      await new Promise(resolve => setTimeout(resolve, 2000));
      expect(sends(made.threadId), "the held item was sent again after the Stop, the lock and the restart").toBe(1);
      expect(await seam("held", made.botId, made.threadId)).toEqual([expect.objectContaining({ id: made.heldId, state: "authority" })]);
    }, 240000);
  }

  // every site, the room request too: no restart, so v6a's boot end of a cut request cannot stand in for the park (its own dispatch path)
  for (const row of SITES) {
    it(`PARK-WRITE-FAILS ${row.site}: a park that cannot be written refuses the send, so no prompt reaches the engine unparked`, async () => {
      clearGate();
      for (const name of ["broken", "restored"]) rmSync(at(name), { force: true });
      writeFileSync(at("gate"), "");
      writeFileSync(at("break-park-at-send"), "");
      const made = await row.start("park");
      await expect.poll(() => existsSync(at("broken")), { timeout: 30000 }).toBe(true);
      await new Promise(resolve => setTimeout(resolve, 4000));
      // read first (the engine's own dump, readable whatever the server did next): v6a writes the prompt with the item unparked
      expect(written(made.threadId), "a prompt reached the engine while its held item could not be parked").toBe(0);
      // the refused turn ends while the roster is still unwritable: its follow-up walk is logged, the server does not end on it
      expect(fixture.child.exitCode, "the server ended while the roster could not be written").toBeNull();
      await expect.poll(() => existsSync(at("restored")), { timeout: 30000 }).toBe(true);
      await new Promise(resolve => setTimeout(resolve, 2000));
      expect(sends(made.threadId)).toBeGreaterThanOrEqual(1);
      expect(written(made.threadId), "a prompt reached the engine once the roster could be written again").toBe(0);
      // the item is not lost: it is still held for a later turn or the owner
      expect((await seam("held", made.botId, made.threadId)).map((entry: any) => entry.id)).toContain(made.heldId);
    }, 120000);
  }

  // the held drain (drainHeldContinuations, which a turn's end pumps without awaiting it) walks while the roster cannot be written: a
  // production-held routine request whose project the owner closed is rewritten by the walk ("The original request has ended"), the write
  // fails, and the walk's failure is logged; v6a has no catch there, so its unhandled rejection ends the server
  it("WALK-WRITE-FAILS room request (dispatcher room-request): a held walk whose write fails is logged, the server does not end", async () => {
    clearGate();
    writeFileSync(at("no-tools"), "");
    const bot = await makeBot("Walk fails");
    const project = await api("POST", "/api/projects", { clientId: "held-park-walk", purpose: "Held notes", mode: "bots", members: [bot.id], leadBotId: bot.id });
    expect(project.status, JSON.stringify(project.body)).toBe(200);
    const group = project.body.group as { id: string; threadId: string };
    const routine = await api("POST", "/api/routines", { botId: bot.id, name: "Notes walk", prompt: "WALK_CANARY", target: "room-goal", groupId: group.id, enabled: false, schedule: { type: "interval", everyMinutes: 60, anchorAt: Date.now() } });
    expect(routine.status, JSON.stringify(routine.body)).toBe(201);
    expect((await api("POST", `/api/routines/${routine.body.routine.id}/run`, {})).status).toBe(201);
    await expect.poll(async () => (await seam("held", bot.id, group.threadId)).map((entry: any) => entry.dispatcher), { timeout: 30000 }).toEqual(["room-request"]);
    rmSync(at("no-tools"), { force: true });
    // the owner closes the project: its held request ends, and the close's own turn for the bot waits in the engine
    expect((await api("POST", `/api/groups/${group.id}/project/close`, {})).status).toBe(200);
    await expect.poll(() => existsSync(at("gate.waiting")), { timeout: 30000 }).toBe(true);
    // the roster cannot be written (a directory where bots.json is replaced); the turn ends, and its pump walks the held queue
    rmSync(at("bots.json.saved"), { force: true });
    renameSync(at("bots.json"), at("bots.json.saved")); mkdirSync(at("bots.json")); writeFileSync(join(at("bots.json"), "keep"), "");
    try {
      writeFileSync(at("gate"), "");
      await expect.poll(() => written(group.threadId), { timeout: 30000 }).toBeGreaterThanOrEqual(1);
      await new Promise(resolve => setTimeout(resolve, 4000));
      expect(fixture.child.exitCode, "the server ended on a held walk whose write failed").toBeNull();
    } finally {
      rmSync(at("bots.json"), { recursive: true, force: true }); renameSync(at("bots.json.saved"), at("bots.json"));
    }
    // nothing was lost: with the roster back, a walk settles the ended request's item for the owner (no retry, C4)
    await seam("drain", bot.id);
    await expect.poll(() => seam("held", bot.id, group.threadId), { timeout: 30000 }).toEqual([expect.objectContaining({ dispatcher: "room-request", state: "authority" })]);
  }, 120000);
});
