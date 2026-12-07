// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// ROOM-CLOSING-DROP (ruling roomdrop1-ARB items 5-8): the owner's room send (POST /api/groups/:id/messages) that reaches its route
// after the server's close began is kept through the queue a busy room already uses: answered 202 queued with no line on the closing
// server, and run once by the next start. Nothing on the closing server starts a queued owner send (the room dispatcher is shut while
// the app closes), and with the room queue flag off a closing send is refused (503 notRecorded): that queue is in memory only.
// Real server process, real HTTP routes, a real SIGTERM (the graceful close) and a real second start on the same data folder. The only
// fixture hooks hold the room's request until the close began (or until messages.db is sealed), and hold one engine's submit so a room
// stays busy; every hook calls the real method.
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";

const INSTANCE = "roomdrop";
const HELD = "roomdropheld"; // each submit is held while the hold file exists (let go at once when the close begins)
// a coordinator's engine: every submit is written to the turns file; held while its own hold file exists (let go when the close begins)
const COORD = "roomdropcoord";
const REPLY = "Hello from late";
let fixture: VerificationServer, headers: Record<string, string>;
const raw = async (method: string, path: string, body?: unknown) => {
  const response = await fetch(`${fixture.info.url}${path}`, { method, headers: { "content-type": "application/json", ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: response.status, body: await response.json().catch(() => ({})) as any };
};
const api = async (method: string, path: string, body?: unknown) => {
  const response = await raw(method, path, body);
  expect(response.status, JSON.stringify(response.body)).toBeLessThan(300);
  return response.body;
};
/** A client-made send id (16 to 80 of [A-Za-z0-9_-]). */
const sid = (tag: string) => `roomdrop-${tag}`.padEnd(24, "0");
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const file = (name: string) => join(fixture.info.dataDir, `${INSTANCE}-${name}`);
const lines = async (threadId: string) => (await api("GET", `/api/threads/${threadId}/messages?limit=200`)).messages as any[];
/** The member replies written after the owner line with `text` (by member id), and how many owner lines carry that text. */
const afterLine = async (threadId: string, text: string) => {
  const all = await lines(threadId);
  const at = all.findIndex(message => message.role === "user" && message.text === text);
  const later = at < 0 ? [] : all.slice(at + 1);
  return {
    ownerLines: all.filter(message => message.role === "user" && message.text === text).length,
    repliesBy: later.filter(message => message.role === "bot" && message.kind === "text" && message.text === REPLY).map(message => String(message.from?.botId ?? "")),
    notes: later.filter(message => message.role === "bot" && message.kind !== "text").map(message => String(message.text ?? message.tool?.name ?? message.kind)),
    goalCards: later.filter(message => message.kind === "goal.run").length,
  };
};
/** How many submits the coordinator engine (COORD) took on this thread so far. */
const coordTurns = (threadId: string) => {
  const dump = file("coord-turns");
  return existsSync(dump) ? readFileSync(dump, "utf8").split("\n").filter(Boolean).filter(line => JSON.parse(line).threadId === threadId).length : 0;
};
const login = async () => {
  const proof = await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string };
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
};
const exited = (child: VerificationServer["child"]) => child.exitCode !== null || child.signalCode !== null;

describe.skipIf(process.platform === "win32")("an owner's room send as the server closes", () => {
  beforeAll(async () => {
    fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: `
      const fs=await import('node:fs'); const path=await import('node:path');
      const {BUILT_IN_DRIVERS}=await import(${JSON.stringify(pathToFileURL(join(process.cwd(), "server/drivers/builtIn.ts")).href)});
      const {makeLateTerminalDriver}=await import(${JSON.stringify(pathToFileURL(join(process.cwd(), "server/testing/fake-late-terminal-driver.ts")).href)});
      const dir=process.env.MURAGE_DATA_DIR;
      const arm=name=>{const f=path.join(dir,'${INSTANCE}-arm-'+name);if(!fs.existsSync(f))return false;fs.rmSync(f,{force:true});return true;};
      // registered before the server's own SIGTERM listener: when it ran, the server's close begins in the same signal delivery
      // (a submit held below is let go right there, in the same delivery: its room's turn ends after the close began)
      let closeBegun=false;const held=new Set();
      process.on('SIGTERM',()=>{closeBegun=true;if(held.size)console.warn('[fixture] the held submit is let go as the close begins');for(const go of held)go();held.clear();});
      const driver=makeLateTerminalDriver({fencedDefaults:true});
      const create=driver.create.bind(driver);
      driver.create=async input=>{
        const instance=await create(input);
        if(!input.environment.HOLD_PREFIX)return instance;
        const send=instance.adapter.sendTurn.bind(instance.adapter);
        instance.adapter.sendTurn=async turn=>{
          const hold=path.join(dir,input.environment.HOLD_PREFIX+'on');
          if(fs.existsSync(hold)&&!closeBegun){
            fs.writeFileSync(path.join(dir,input.environment.HOLD_PREFIX+'waiting'),turn.threadId);
            await new Promise(resolve=>{held.add(resolve);const poll=setInterval(()=>{if(fs.existsSync(hold)&&!closeBegun)return;clearInterval(poll);held.delete(resolve);resolve();},20);});
          }
          return send(turn);
        };
        return instance;
      };
      BUILT_IN_DRIVERS.push(driver);
      const cfgFile=path.join(dir,'config.json');const cfg=JSON.parse(fs.readFileSync(cfgFile,'utf8'));
      cfg.computer={...cfg.computer,defaultForNewBots:'off'};
      cfg.instances.${INSTANCE}={driver:'fakeLateTerminal',environment:{FAKE_LATE_PLAIN_SESSION:'1'}};
      cfg.instances.${HELD}={driver:'fakeLateTerminal',environment:{HOLD_PREFIX:'${INSTANCE}-hold-',FAKE_LATE_PLAIN_SESSION:'1'}};
      cfg.instances.${COORD}={driver:'fakeLateTerminal',environment:{HOLD_PREFIX:'${INSTANCE}-coordhold-',FAKE_LATE_PLAIN_SESSION:'1',FAKE_LATE_DUMP:path.join(dir,'${INSTANCE}-coord-turns')}};
      // "rooms-queue-off": the room queue flag is off for this server start (the in-memory fallback queue)
      if(fs.existsSync(path.join(dir,'${INSTANCE}-rooms-queue-off')))cfg.features={...cfg.features,roomsQueue:false};
      else if(cfg.features)delete cfg.features.roomsQueue;
      fs.writeFileSync(cfgFile,JSON.stringify(cfg));
      let exitedNow=false;process.on('exit',()=>{exitedNow=true;});
      // "idle-close": the close begins (the server's own SIGTERM listeners, in this very call) as the armed room's turn clears its busy
      // member, so the room goes idle after the close began; the real patchGroup runs right after
      const {Store}=await import(${JSON.stringify(pathToFileURL(join(process.cwd(), "server/store.ts")).href)});
      const patchGroup=Store.prototype.patchGroup;
      Store.prototype.patchGroup=function(id,patch,...rest){
        const f=path.join(dir,'${INSTANCE}-arm-idle-close');
        if(patch&&patch.busyBotId===null&&!closeBegun&&fs.existsSync(f)&&fs.readFileSync(f,'utf8')===id){fs.rmSync(f,{force:true});console.warn('[fixture] the close begins as the room turn ends');process.emit('SIGTERM','SIGTERM');}
        return patchGroup.call(this,id,patch,...rest);
      };
      // "setup": the armed room's member turn is held in its setup (the room transcript's prepareThread, before the member claims its
      // row) until the close begins; the real prepareThread runs then
      const prepareThread=Store.prototype.prepareThread;
      Store.prototype.prepareThread=async function(threadId,...rest){
        const f=path.join(dir,'${INSTANCE}-arm-setup');
        if(!closeBegun&&fs.existsSync(f)&&fs.readFileSync(f,'utf8')===threadId&&String(new Error().stack).includes('runGroupMemberTurnDispatch')){
          fs.rmSync(f,{force:true});fs.writeFileSync(path.join(dir,'${INSTANCE}-setup-waiting'),threadId);
          while(!closeBegun)await new Promise(resolve=>setTimeout(resolve,20));
          console.warn('[fixture] the held member setup goes on after the close began');
          // "setup-reject": the held setup's read fails during the close instead (its catch writes the room's failure row)
          if(fs.existsSync(path.join(dir,'${INSTANCE}-setup-reject'))){fs.rmSync(path.join(dir,'${INSTANCE}-setup-reject'),{force:true});throw new Error('the room transcript could not be read');}
        }
        return prepareThread.call(this,threadId,...rest);
      };
      const db=await import(${JSON.stringify(pathToFileURL(join(process.cwd(), "server/database.ts")).href)});
      const http=await import('node:http');
      let answerWatched=false,answered=()=>{},sealHeld=null;
      const writeHead=http.ServerResponse.prototype.writeHead;
      http.ServerResponse.prototype.writeHead=function(status,...rest){
        if(answerWatched&&this.req?.method==='POST'&&(at=>at.startsWith('/api/groups/')&&at.endsWith('/messages'))(String(this.req.url).split('?')[0])){answerWatched=false;console.warn('[fixture] the room send was answered '+status+' (sealed: '+db.databaseSealedForShutdown()+')');answered();}
        return writeHead.call(this,status,...rest);
      };
      // "room-closing": the writer gate's seal of messages.db waits for the room send's answer (the gate seals as soon as the memory helper
      // is gone, which takes no time at all when it is idle); the real haltHelper runs then
      const {MemoryWorkerController}=await import(${JSON.stringify(pathToFileURL(join(process.cwd(), "server/memory/worker-controller.ts")).href)});
      const haltHelper=MemoryWorkerController.prototype.haltHelper;
      MemoryWorkerController.prototype.haltHelper=async function(...rest){if(sealHeld)await sealHeld;return haltHelper.apply(this,rest);};
      // "room-closing" / "room-sealed": the owner's room send reaches its route only once the close began ("room-closing": the next
      // macrotask after the close began, before the seal) or once messages.db is sealed ("room-sealed")
      const emitServer=http.Server.prototype.emit;
      http.Server.prototype.emit=function(event,req,...rest){
        const at=event==='request'&&req?.method==='POST'?String(req.url).split('?')[0]:'';
        const moment=at.startsWith('/api/groups/')&&at.endsWith('/messages')?(arm('room-sealed')?'sealed':arm('room-closing')?'closing':''):'';
        if(!moment)return emitServer.call(this,event,req,...rest);
        answerWatched=true;
        if(moment==='closing')sealHeld=new Promise(resolve=>{answered=resolve;});
        void (async()=>{
          process.kill(process.pid,'SIGTERM');
          while(!closeBegun)await new Promise(resolve=>setImmediate(resolve));
          if(moment==='sealed')while(!db.databaseSealedForShutdown()&&!exitedNow)await new Promise(resolve=>setTimeout(resolve,5));
          else await new Promise(resolve=>setImmediate(resolve));
          console.warn('[fixture] the room send reaches its route (sealed: '+db.databaseSealedForShutdown()+')');
          emitServer.call(this,event,req,...rest);
        })();
        return true;
      };
    ` });
    await login();
  }, 180_000);
  afterAll(async () => { await fixture?.close(); });

  const newBot = async (name: string, instanceId = INSTANCE) => {
    const bot = (await api("POST", "/api/bots", { name, modelSelection: { instanceId, model: "late-1" } })).bot as { id: string; threadId: string };
    await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false });
    return bot;
  };
  const newRoom = async (name: string, members: Array<{ id: string }>) =>
    (await api("POST", "/api/groups", { name, memberIds: members.map(member => member.id), setup: { bulletin: "", defaultResponder: { kind: "member", botId: members[0]!.id } } })).group as { id: string; threadId: string };
  /** One answered owner question in the room (the room is idle again after it). */
  const warm = async (room: { id: string; threadId: string }, tag: string) => {
    await api("POST", `/api/groups/${room.id}/messages`, { text: `an earlier question ${tag}`, sendId: sid(`${tag}-early`) });
    await expect.poll(async () => (await afterLine(room.threadId, `an earlier question ${tag}`)).repliesBy.length, { timeout: 60_000 }).toBe(1);
    // the member's turn ends right after its reply is written
    await sleep(1_500);
  };
  /** What the closing server left in its room tables for this room (read from its data folder once it exited): which drop path a lost line took. */
  const roomTables = (groupId: string) => {
    const database = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true });
    try {
      const requests = (database.prepare("SELECT verb, state FROM room_requests WHERE group_id=? ORDER BY created_at").all(groupId) as Array<{ verb: string; state: string }>).map(row => `${row.verb}:${row.state}`);
      const owed = (database.prepare("SELECT count(*) AS n FROM room_request_owed o JOIN room_requests r ON r.id=o.request_id WHERE r.group_id=? AND o.kind='fanout'").get(groupId) as { n: number }).n;
      return { requests, owed };
    } finally { database.close(); }
  };
  const fixtureLines = (log: string) => existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(line => line.includes("[fixture] ")).map(line => line.slice(line.indexOf("[fixture] "))) : [];
  /** The closing server exits, its room tables are read, the next server starts; then whatever the owner reads after `text`. */
  const restartAndRead = async (room: { id: string; threadId: string }, text: string, closing: VerificationServer["child"], closingLog: string, wantReplies: number) => {
    for (let waited = 0; waited < 20_000 && !exited(closing); waited += 50) await sleep(50);
    const closed = { exited: exited(closing), forced: fixtureLines(closingLog), tables: exited(closing) ? roomTables(room.id) : null };
    await fixture.restart();
    await login();
    // a line the next server runs is answered well inside this bound (the warm-up question took one turn)
    for (let waited = 0; waited < 20_000 && (await afterLine(room.threadId, text)).repliesBy.length < wantReplies; waited += 200) await sleep(200);
    // and a second run would land inside this one
    await sleep(1_500);
    return { ...closed, ...(await afterLine(room.threadId, text)) };
  };
  /** The owner's room send reaching its route with the close armed at `moment`; `body` adds to the send. */
  const lateRoomSend = async (room: { id: string; threadId: string }, moment: "room-closing" | "room-sealed", text: string, sendId: string, body: Record<string, unknown> = {}) => {
    const closing = fixture.child, closingLog = fixture.info.logPath;
    writeFileSync(file(`arm-${moment}`), "");
    const sent = await raw("POST", `/api/groups/${room.id}/messages`, { text, sendId: sid(sendId), ...body }).catch(() => ({ status: 0, body: {} as any }));
    const result = await restartAndRead(room, text, closing, closingLog, 1);
    // the drop paths of ruling items 2/3: the owed fan-out row was deleted by a claimed member turn (the next start then writes the
    // "interrupted by a restart" row), or it survived and a later row on the thread voided it at boot
    console.warn(`[ROOM-CELL] ${text}: ${JSON.stringify({ status: sent.status, body: sent.body, ...result, path: result.repliesBy.length ? "ran" : result.notes.some(note => note.includes("interrupted by a restart")) ? "item2-owed-row-claimed (interrupted row)" : result.tables?.owed ? "item3-owed-row-voided-at-boot" : "item2-owed-row-claimed (no interrupted row)" })}`);
    return { status: sent.status, body: sent.body, queued: sent.body?.queued === true, ...result };
  };

  it("ROOM-LATE: a room send reaching its route after the close began is answered 202 queued with no line, and the next start runs it once", async () => {
    const bot = await newBot("Room late");
    const room = await newRoom("Room late", [bot]);
    await warm(room, "late");
    const result = await lateRoomSend(room, "room-closing", "the room question sent as the server closes", "late-1");
    expect({ exited: result.exited, status: result.status, queued: result.queued, ownerLines: result.ownerLines, replies: result.repliesBy, forced: result.forced }, JSON.stringify(result))
      .toEqual({ exited: true, status: 202, queued: true, ownerLines: 1, replies: [bot.id], forced: ["[fixture] the room send reaches its route (sealed: false)", "[fixture] the room send was answered 202 (sealed: false)"] });
  }, 240_000);

  it("ROOM-LATE-SEALED: a room send reaching its route only after messages.db is sealed is refused, writes no line and never runs", async () => {
    const bot = await newBot("Room late sealed");
    const room = await newRoom("Room late sealed", [bot]);
    await warm(room, "sealed");
    const result = await lateRoomSend(room, "room-sealed", "the room question after the seal", "sealed-1");
    expect(result.status === 202 || result.queued, JSON.stringify(result)).toBe(false);
    expect({ exited: result.exited, ownerLines: result.ownerLines, replies: result.repliesBy, reached: result.forced[0] }, JSON.stringify(result))
      .toEqual({ exited: true, ownerLines: 0, replies: [], reached: "[fixture] the room send reaches its route (sealed: true)" });
  }, 240_000);

  it("ROOM-LATE-RETRY: the same sendId sent again to the next server answers the kept row: one line, one reply", async () => {
    const bot = await newBot("Room late retry");
    const room = await newRoom("Room late retry", [bot]);
    await warm(room, "retry");
    const text = "the room question retried after the restart";
    const first = await lateRoomSend(room, "room-closing", text, "retry-1");
    const again = await raw("POST", `/api/groups/${room.id}/messages`, { text, sendId: sid("retry-1") });
    await sleep(3_000);
    const after = await afterLine(room.threadId, text);
    expect({ first: [first.status, first.queued], again: again.status < 300, ownerLines: after.ownerLines, replies: after.repliesBy }, JSON.stringify({ first, again, after }))
      .toEqual({ first: [202, true], again: true, ownerLines: 1, replies: [bot.id] });
  }, 240_000);

  it("ROOM-LATE-HANDDOWN: a hand-down (responderId) reaching its route after the close began keeps its pin: only the pinned member answers, once", async () => {
    const lead = await newBot("Handdown lead"), pinned = await newBot("Handdown pinned");
    const room = await newRoom("Room late handdown", [lead, pinned]);
    await warm(room, "handdown");
    const result = await lateRoomSend(room, "room-closing", "the handed-down question as the server closes", "handdown-1", { responderId: pinned.id, mode: "chat" });
    expect({ status: result.status, queued: result.queued, ownerLines: result.ownerLines, replies: result.repliesBy }, JSON.stringify(result))
      .toEqual({ status: 202, queued: true, ownerLines: 1, replies: [pinned.id] });
  }, 240_000);

  it("ROOM-BEFORE-CLOSE: a room send committed and answered before the close is unchanged: one line, one reply, nothing run again", async () => {
    const bot = await newBot("Room before close");
    const room = await newRoom("Room before close", [bot]);
    await warm(room, "before");
    const text = "an earlier question before";
    const closing = fixture.child, closingLog = fixture.info.logPath;
    closing.kill("SIGTERM");
    const result = await restartAndRead(room, text, closing, closingLog, 2);
    expect({ exited: result.exited, ownerLines: result.ownerLines, replies: result.repliesBy }, JSON.stringify(result)).toEqual({ exited: true, ownerLines: 1, replies: [bot.id] });
  }, 240_000);

  // (observed: the close's own turnDispatchClosed is already set when the room's dispatcher is first pumped after the close began, on 86731da1f2
  // too, so this cell guards the queued row's fate; the room dispatcher's appClosing test is the same rule stated where the row is started)
  it("ROOM-QUEUED-WINDOW: an owner send queued in a busy room whose turn ends after the close began is not started by the closing server; the next start runs it once", async () => {
    const bot = await newBot("Room queued window", HELD);
    const room = await newRoom("Room queued window", [bot]);
    rmSync(file("hold-waiting"), { force: true });
    writeFileSync(file("hold-on"), "");
    await api("POST", `/api/groups/${room.id}/messages`, { text: "the held question", sendId: sid("window-held") });
    await expect.poll(() => existsSync(file("hold-waiting")), { timeout: 30_000 }).toBe(true);
    const text = "the question queued behind the held turn";
    const queued = await raw("POST", `/api/groups/${room.id}/messages`, { text, sendId: sid("window-queued") });
    expect({ status: queued.status, queued: queued.body?.queued }, JSON.stringify(queued.body)).toEqual({ status: 202, queued: true });
    const closing = fixture.child, closingLog = fixture.info.logPath;
    writeFileSync(file("arm-idle-close"), room.id);
    rmSync(file("hold-on"), { force: true });
    const result = await restartAndRead(room, text, closing, closingLog, 1);
    console.warn(`[ROOM-CELL] ${text}: ${JSON.stringify(result)}`);
    expect({ exited: result.exited, ownerLines: result.ownerLines, replies: result.repliesBy, closeAt: result.forced.filter(line => line.includes("the close begins")).length }, JSON.stringify(result))
      .toEqual({ exited: true, ownerLines: 1, replies: [bot.id], closeAt: 1 });
  }, 240_000);

  // P1, STOPPED for MC63 (outside the ruling's three edits: the line is committed while the server is not yet closing): this cell pins what
  // the owner reads today, so a later fix flips it on purpose. The committed line's member turn is stopped by the close and never run again.
  // v6a (1.0.25 desktop): the closing server leaves the room_turn row running (MurageCloud leaves it failed) and the next start writes the
  // "interrupted by a restart" row for it; both show the close, neither runs the line again.
  it("ROOM-COMMITTED-AT-CLOSE (P1, stopped for MC63): a room line committed just before the close, its member turn at the engine when the close begins, is never run by the next start; the owner reads the close line and the failure row", async () => {
    const bot = await newBot("Room committed at close", HELD);
    const room = await newRoom("Room committed at close", [bot]);
    rmSync(file("hold-waiting"), { force: true });
    writeFileSync(file("hold-on"), "");
    const text = "the room question committed just before the close";
    const sent = await raw("POST", `/api/groups/${room.id}/messages`, { text, sendId: sid("committed-1") });
    await expect.poll(() => existsSync(file("hold-waiting")), { timeout: 30_000 }).toBe(true);
    const closing = fixture.child, closingLog = fixture.info.logPath;
    closing.kill("SIGTERM");
    for (let waited = 0; waited < 20_000 && !exited(closing); waited += 50) await sleep(50);
    rmSync(file("hold-on"), { force: true });
    const result = await restartAndRead(room, text, closing, closingLog, 1);
    console.warn(`[ROOM-CELL] ${text}: ${JSON.stringify({ status: sent.status, body: sent.body, ...result })}`);
    expect({ status: sent.status, ownerLines: result.ownerLines, replies: result.repliesBy, closeLine: result.notes.includes("stopped: Murage closed while this was running"), interrupted: result.notes.some(note => note.includes("was interrupted by a restart")), tables: result.tables }, JSON.stringify(result))
      .toEqual({ status: 202, ownerLines: 1, replies: [], closeLine: true, interrupted: true, tables: { requests: ["owner_send:done", "room_turn:running"], owed: 0 } });
  }, 240_000);

  it("ROOM-LATE-GOAL (P2): in a project room with a started goal, a room send reaching its route after the close began is answered 202 queued and the next start runs it once", async () => {
    const lead = await newBot("Goal lead");
    const room = await newRoom("Room late goal", [lead]);
    await api("PATCH", `/api/groups/${room.id}`, { channelProject: { goal: "Ship the plan" } });
    const created = await api("POST", `/api/groups/${room.id}/project/goals`, { title: "Launch plan", description: "Write the launch plan.", criteria: ["PLAN.md exists"], planFirst: false });
    await api("PATCH", `/api/groups/${room.id}/project/goals/${created.goal.id}`, { expectedRevision: created.goal.revision, action: "start" });
    // the lead's Start wake runs and ends first
    await expect.poll(async () => (await lines(room.threadId)).filter(message => message.role === "bot" && message.kind === "text" && message.text === REPLY).length, { timeout: 60_000 }).toBeGreaterThan(0);
    await sleep(3_000);
    // the late send is a goal-mode send (MAIN-RULING STAGE 2 (2)); the owner line the room shows carries that mode
    const text = "the goal room question as the server closes";
    const result = await lateRoomSend(room, "room-closing", text, "goal-1", { mode: "goal" });
    const mode = (await lines(room.threadId)).find(message => message.role === "user" && message.text === text)?.channelMode;
    expect({ status: result.status, queued: result.queued, ownerLines: result.ownerLines, replies: result.repliesBy, mode }, JSON.stringify({ ...result, mode }))
      .toEqual({ status: 202, queued: true, ownerLines: 1, replies: [lead.id], mode: "goal" });
  }, 240_000);

  // Astra roomdrop2 item 1: the flag-off queue's drain runs when the active room turn ends; once the close began it claims nothing
  it("ROOM-QUEUED-FALLBACK-CLOSE: with the room queue flag off, a goal queued while another member answers (its coordinator busy in another room) and whose room turn ends during the close is not claimed by the closing server; the next start runs it once: one goal card, one coordinator turn", async () => {
    writeFileSync(file("rooms-queue-off"), "");
    try {
      await fixture.restart();
      await login();
      const coordinator = await newBot("Fallback coordinator", COORD), member = await newBot("Fallback member", HELD);
      const room = await newRoom("Room queued fallback", [coordinator, member]), elsewhere = await newRoom("Room fallback elsewhere", [coordinator]);
      rmSync(file("hold-waiting"), { force: true });
      rmSync(file("coordhold-waiting"), { force: true });
      writeFileSync(file("coordhold-on"), "");
      writeFileSync(file("hold-on"), "");
      // the coordinator is busy elsewhere (another room's turn, held at its engine until the close begins: the close stops it, the next
      // start does not run it again, as ROOM-COMMITTED-AT-CLOSE pins)
      await api("POST", `/api/groups/${elsewhere.id}/messages`, { text: "the coordinator's question elsewhere", sendId: sid("fallback-elsewhere") });
      await expect.poll(() => existsSync(file("coordhold-waiting")) && readFileSync(file("coordhold-waiting"), "utf8"), { timeout: 30_000 }).toBe(elsewhere.threadId);
      // another member answers in the room (held)
      await api("POST", `/api/groups/${room.id}/messages`, { text: "the member's held question", sendId: sid("fallback-held"), responderId: member.id, mode: "chat" });
      await expect.poll(() => existsSync(file("hold-waiting")) && readFileSync(file("hold-waiting"), "utf8"), { timeout: 30_000 }).toBe(room.threadId);
      const text = "the goal queued behind the member's turn";
      const queued = await raw("POST", `/api/groups/${room.id}/messages`, { text, sendId: sid("fallback-goal"), mode: "goal" });
      expect({ status: queued.status, queued: queued.body?.queued }, JSON.stringify(queued.body)).toEqual({ status: 202, queued: true });
      const before = coordTurns(room.threadId);
      const closing = fixture.child, closingLog = fixture.info.logPath;
      writeFileSync(file("arm-idle-close"), room.id);
      rmSync(file("hold-on"), { force: true });
      // the coordinator's hold ends with this server (the next one must not hold its goal turn)
      for (let waited = 0; waited < 20_000 && !exited(closing); waited += 50) await sleep(50);
      rmSync(file("coordhold-on"), { force: true });
      const result = await restartAndRead(room, text, closing, closingLog, 1);
      const turns = coordTurns(room.threadId) - before;
      const thread = (await lines(room.threadId)).map(message => [message.role, message.kind, message.from?.name ?? "", String(message.text ?? message.tool?.name ?? "").slice(0, 80), message.goalRun?.status ?? "", message.channelMode ?? ""]);
      console.warn(`[ROOM-CELL] ${text}: ${JSON.stringify({ ...result, turns, thread })}`);
      expect({ exited: result.exited, ownerLines: result.ownerLines, goalCards: result.goalCards, coordinatorTurns: turns, closeAt: result.forced.filter(line => line === "[fixture] the close begins as the room turn ends").length }, JSON.stringify({ ...result, turns }))
        .toEqual({ exited: true, ownerLines: 1, goalCards: 1, coordinatorTurns: 1, closeAt: 1 });
    } finally {
      rmSync(file("coordhold-on"), { force: true });
      rmSync(file("hold-on"), { force: true });
      rmSync(file("rooms-queue-off"), { force: true });
      await fixture.restart();
      await login();
    }
  }, 300_000);

  // Fable roomdrop2 item 3 caveat: a member turn still in setup at the close is kept as a 1:1 owner turn in setup is (keepPreparingOwnerTurn)
  it("ROOM-SETUP-AT-CLOSE: a room line whose member turn is still in setup (before its claim) when the close begins gets no close line; the next start runs it once: one reply, no MEMORY_UNAUTHORIZED row", async () => {
    const bot = await newBot("Room setup at close");
    const room = await newRoom("Room setup at close", [bot]);
    await warm(room, "setup");
    rmSync(file("setup-waiting"), { force: true });
    writeFileSync(file("arm-setup"), room.threadId);
    const text = "the room question whose member is in setup at the close";
    const sent = await raw("POST", `/api/groups/${room.id}/messages`, { text, sendId: sid("setup-1") });
    await expect.poll(() => existsSync(file("setup-waiting")), { timeout: 30_000 }).toBe(true);
    const closing = fixture.child, closingLog = fixture.info.logPath;
    closing.kill("SIGTERM");
    const result = await restartAndRead(room, text, closing, closingLog, 1);
    console.warn(`[ROOM-CELL] ${text}: ${JSON.stringify({ status: sent.status, body: sent.body, ...result })}`);
    expect({ status: sent.status < 300, ownerLines: result.ownerLines, replies: result.repliesBy, closeLine: result.notes.includes("stopped: Murage closed while this was running"),
      memoryUnauthorized: result.notes.filter(note => note.includes("MEMORY_UNAUTHORIZED")).length, held: result.forced.includes("[fixture] the held member setup goes on after the close began") }, JSON.stringify(result))
      .toEqual({ status: true, ownerLines: 1, replies: [bot.id], closeLine: false, memoryUnauthorized: 0, held: true });
  }, 240_000);

  // Astra precheck r5 (High, STAGE 2 (3)): a kept setup whose await fails during the close writes no failure row (that row, the newest
  // line, would make the next start drop the owed fan-out: a failure shown and the line never run)
  it("ROOM-SETUP-AT-CLOSE-REJECT: a room member turn kept in setup at the close whose setup then fails writes no failure row; the next start runs it once: one reply", async () => {
    const bot = await newBot("Room setup reject");
    const room = await newRoom("Room setup reject", [bot]);
    await warm(room, "setupreject");
    rmSync(file("setup-waiting"), { force: true });
    writeFileSync(file("setup-reject"), "");
    writeFileSync(file("arm-setup"), room.threadId);
    const text = "the room question whose member setup fails at the close";
    const sent = await raw("POST", `/api/groups/${room.id}/messages`, { text, sendId: sid("setupreject-1") });
    await expect.poll(() => existsSync(file("setup-waiting")), { timeout: 30_000 }).toBe(true);
    const closing = fixture.child, closingLog = fixture.info.logPath;
    closing.kill("SIGTERM");
    const result = await restartAndRead(room, text, closing, closingLog, 1);
    rmSync(file("setup-reject"), { force: true });
    console.warn(`[ROOM-CELL] ${text}: ${JSON.stringify({ status: sent.status, body: sent.body, ...result })}`);
    expect({ status: sent.status < 300, ownerLines: result.ownerLines, replies: result.repliesBy, notes: result.notes, held: result.forced.includes("[fixture] the held member setup goes on after the close began") }, JSON.stringify(result))
      .toEqual({ status: true, ownerLines: 1, replies: [bot.id], notes: [], held: true });
  }, 240_000);

  it("ROOM-LATE-QUEUE-OFF: with the room queue flag off a room send reaching its route after the close began is refused 503 notRecorded (that queue is in memory only): no line, never run", async () => {
    writeFileSync(file("rooms-queue-off"), "");
    try {
      await fixture.restart();
      await login();
      const bot = await newBot("Room late queue off");
      const room = await newRoom("Room late queue off", [bot]);
      await warm(room, "queueoff");
      const result = await lateRoomSend(room, "room-closing", "the room question with the queue off", "queueoff-1");
      expect({ status: result.status, notice: result.body?.noticeCode, ownerLines: result.ownerLines, replies: result.repliesBy }, JSON.stringify(result))
        .toEqual({ status: 503, notice: "notRecorded", ownerLines: 0, replies: [] });
    } finally {
      rmSync(file("rooms-queue-off"), { force: true });
      await fixture.restart();
      await login();
    }
  }, 300_000);
});
