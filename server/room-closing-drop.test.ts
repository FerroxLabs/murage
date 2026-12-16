// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// ROOM-CLOSING-DROP (ruling roomdrop1-ARB items 5-8): the owner's room send (POST /api/groups/:id/messages) that reaches its route
// after the server's close began is kept through the queue a busy room already uses: answered 202 queued with no line on the closing
// server; the next start runs it once (MAIN-RULING 2026-12-07T11:15:57Z (3), reversing fd-roomclose3-ARB W10 for the room queue). Nothing on the closing server starts a queued owner send (the room dispatcher is shut while
// the app closes), and with the room queue flag off a closing send is refused (503 notRecorded): that queue is in memory only.
// Real server process, real HTTP routes, a real SIGTERM (the graceful close) and a real second start on the same data folder. The only
// fixture hooks hold the room's request until the close began (or until messages.db is sealed), and hold one engine's submit so a room
// stays busy; every hook calls the real method.
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { activateInstallation, reviewInstallation } from "./installation-activation.ts";
import { writeInstallationArchive } from "./installation-archive.ts";
import { restoreInstallation } from "./installation-restore.ts";

const INSTANCE = "roomdrop";
const HELD = "roomdropheld"; // each submit is held while the hold file exists (let go at once when the close begins)
// a coordinator's engine: every submit is written to the turns file; held while its own hold file exists (let go when the close begins)
const COORD = "roomdropcoord";
const GATED = "roomdropgated"; // the engine has the turn and holds it until the engine-gate file exists (fd-roomclose6-ARB S4)
const SELFSTOP = "roomdropselfstop"; // the engine has the turn, then ends it by itself as stopped once the self-stop file exists (S4)
const REPLY = "Hello from late";
const CLOSE_LINE = "stopped: Murage closed while this was running";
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
        if(input.environment.FAKE_LATE_RESEND_GATE){const stop=instance.adapter.interruptTurn.bind(instance.adapter);const sendG=instance.adapter.sendTurn.bind(instance.adapter);
          instance.adapter.sendTurn=async turn=>{const r=await sendG(turn);console.warn('[fixture] gated sendTurn '+turn.threadId+' -> '+r.turnId);return r;};
          instance.adapter.interruptTurn=async (threadId,...rest)=>{console.warn('[fixture] gated interruptTurn '+threadId);return stop(threadId,...rest);};}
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
      // "apps-reject": the armed member's connected-app step in a room owner turn (runGroupMemberTurnDispatch's connected-apps try) is
      // where the close begins (the server's own SIGTERM listeners, in this very call), and the step then throws into that try's catch;
      // unarmed, the engine has no connected apps, as before (the registry's instance is seen through a view for that one dispatch only:
      // its adapter builds capabilities afresh on each read)
      const {ProviderRegistry}=await import(${JSON.stringify(pathToFileURL(join(process.cwd(), "server/harness/registry.ts")).href)});
      // "apps-live" (owner Stop cells): the armed member's engine offers connected apps (capabilities.composioMcp reads true in that
      // dispatch), and the workspace's connected apps come from a loopback broker in this process whose readiness answer (/health) is
      // "not ready" until "apps-hold" exists: then each /health is held unanswered ("apps-waiting") until "apps-hold" is removed, and
      // answered ready (the real probe; a turn that mounts apps waits on it)
      const brokerHttp=await import('node:http');
      const brokerHeld=new Set();
      const broker=brokerHttp.createServer((req,res)=>{
        res.setHeader('content-type','application/json');
        if(!String(req.url).endsWith('/health'))return void res.end('{}');
        const hold=path.join(dir,'${INSTANCE}-apps-hold');
        if(!fs.existsSync(hold))return void res.end(JSON.stringify({ready:false}));
        fs.writeFileSync(path.join(dir,'${INSTANCE}-apps-waiting'),'');brokerHeld.add(res);
        const poll=setInterval(()=>{if(fs.existsSync(hold))return;clearInterval(poll);brokerHeld.delete(res);if(!res.destroyed)res.end(JSON.stringify({ready:true}));},20);
      });
      // while "apps-hold" exists the readiness probe's own per-attempt timeout is lifted, so the held /health lasts until it is let go
      const signalTimeout=AbortSignal.timeout;
      AbortSignal.timeout=function(ms){return fs.existsSync(path.join(dir,'${INSTANCE}-apps-hold'))&&String(new Error().stack).includes('probeFluxReadiness')?new AbortController().signal:signalTimeout.call(AbortSignal,ms);};
      await new Promise(resolve=>broker.listen(0,'127.0.0.1',resolve));broker.unref();
      process.env.MURAGE_FLUX_COMPOSIO_BROKER_URL='http://127.0.0.1:'+broker.address().port+'/composio';
      process.env.MURAGE_FLUX_COMPOSIO_BROKER_TOKEN=${JSON.stringify("c".repeat(64))};
      process.env.MURAGE_FLUX_COMPOSIO_OWNER='fixture-owner';
      const registryGet=ProviderRegistry.prototype.get;
      const view=(target,pick)=>new Proxy(target,{get(t,k){const v=pick(t,k);return typeof v==='function'?v.bind(t):v;}});
      ProviderRegistry.prototype.get=function(id,...rest){
        const instance=registryGet.call(this,id,...rest);
        const f=path.join(dir,'${INSTANCE}-arm-apps-reject'),live=path.join(dir,'${INSTANCE}-arm-apps-live');
        if(!instance||id!=='${INSTANCE}'||closeBegun||!fs.existsSync(f)&&!fs.existsSync(live)||!String(new Error().stack).includes('runGroupMemberTurnDispatch'))return instance;
        const caps=t=>view(t,(c,k)=>{
          if(k==='composioMcp'&&!fs.existsSync(f)&&fs.existsSync(live))return true;
          if(k!=='composioMcp'||closeBegun||!fs.existsSync(f))return c[k];
          fs.rmSync(f,{force:true});console.warn('[fixture] the close begins during the connected-app setup, which then fails');process.emit('SIGTERM','SIGTERM');
          throw new Error('the connected-app service could not be reached');
        });
        const adapter=view(instance.adapter,(t,k)=>k==='capabilities'?caps(t.capabilities):t[k]);
        return view(instance,(t,k)=>k==='adapter'?adapter:t[k]);
      };
      const cfgFile=path.join(dir,'config.json');const cfg=JSON.parse(fs.readFileSync(cfgFile,'utf8'));
      cfg.computer={...cfg.computer,defaultForNewBots:'off'};
      cfg.instances.${INSTANCE}={driver:'fakeLateTerminal',environment:{FAKE_LATE_PLAIN_SESSION:'1'}};
      cfg.instances.${HELD}={driver:'fakeLateTerminal',environment:{HOLD_PREFIX:'${INSTANCE}-hold-',FAKE_LATE_PLAIN_SESSION:'1'}};
      // fd-roomclose6-ARB S4: an engine that has the turn written (onEngineWrite) and says nothing until "engine-gate" exists; a Stop ends it at once
      cfg.instances.${GATED}={driver:'fakeLateTerminal',environment:{FAKE_LATE_HANDBACK:'1',FAKE_LATE_RESEND_GATE:path.join(dir,'${INSTANCE}-engine-gate'),FAKE_LATE_TEARDOWN:'1',FAKE_LATE_PLAIN_SESSION:'1'}};
      // fd-roomclose6-ARB S4 (keyed fold): an engine that has the turn written and then stops it by itself (stopReason cancelled, no Stop pressed)
      cfg.instances.${SELFSTOP}={driver:'fakeLateTerminal',environment:{FAKE_LATE_HANDBACK:'1',FAKE_LATE_SELF_STOP:path.join(dir,'${INSTANCE}-self-stop'),FAKE_LATE_TEARDOWN:'1',FAKE_LATE_PLAIN_SESSION:'1'}};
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
        // "setupfail": every setup of the armed room's member fails at once, no close involved (its catch writes the room's failure row)
        const fail=path.join(dir,'${INSTANCE}-setupfail');
        if(fs.existsSync(fail)&&fs.readFileSync(fail,'utf8')===threadId&&String(new Error().stack).includes('runGroupMemberTurnDispatch'))throw new Error('the room transcript could not be read');
        // "<thread> <n>": the first n member setups of that room go on unheld, the next one is held (a later member of the same line)
        const f=path.join(dir,'${INSTANCE}-arm-setup');
        const [armedThread,skip]=fs.existsSync(f)?fs.readFileSync(f,'utf8').split(' '):[];
        if(!closeBegun&&armedThread===threadId&&String(new Error().stack).includes('runGroupMemberTurnDispatch')&&Number(skip)>0){fs.writeFileSync(f,threadId+' '+(Number(skip)-1));return prepareThread.call(this,threadId,...rest);}
        if(!closeBegun&&armedThread===threadId&&String(new Error().stack).includes('runGroupMemberTurnDispatch')){
          fs.rmSync(f,{force:true});fs.writeFileSync(path.join(dir,'${INSTANCE}-setup-waiting'),threadId);
          // "setup-release": the hold also ends without a close (an owner Stop cell lets go of it while the server lives)
          const release=path.join(dir,'${INSTANCE}-setup-release');
          while(!closeBegun&&!fs.existsSync(release))await new Promise(resolve=>setTimeout(resolve,20));
          if(!closeBegun){fs.rmSync(release,{force:true});console.warn('[fixture] the held member setup goes on with the server live');
            // "live-reject": that live setup's read fails instead (an owner Stop cell: its catch would write the room's failure row)
            if(fs.existsSync(path.join(dir,'${INSTANCE}-live-reject'))){fs.rmSync(path.join(dir,'${INSTANCE}-live-reject'),{force:true});throw new Error('the room transcript could not be read');}
            return prepareThread.call(this,threadId,...rest);}
          console.warn('[fixture] the held member setup goes on after the close began');
          // "setup-reject": the held setup's read fails during the close instead (its catch writes the room's failure row)
          if(fs.existsSync(path.join(dir,'${INSTANCE}-setup-reject'))){fs.rmSync(path.join(dir,'${INSTANCE}-setup-reject'),{force:true});throw new Error('the room transcript could not be read');}
        }
        return prepareThread.call(this,threadId,...rest);
      };
      // "busy-close": the close line's own append in the armed thread meets a real SQLITE_BUSY: a second connection holds BEGIN IMMEDIATE
      // across that one append (the real appendMessage runs inside it) and lets go right after
      const {DatabaseSync}=await import('node:sqlite');
      const appendMessage=Store.prototype.appendMessage;
      Store.prototype.appendMessage=function(threadId,input,...rest){
        const f=path.join(dir,'${INSTANCE}-arm-busy-close');
        if(!closeBegun||input?.tool?.name!==${JSON.stringify(CLOSE_LINE)}||!fs.existsSync(f)||fs.readFileSync(f,'utf8')!==threadId)return appendMessage.call(this,threadId,input,...rest);
        fs.rmSync(f,{force:true});
        const other=new DatabaseSync(path.join(dir,'messages.db'));other.exec('BEGIN IMMEDIATE');
        console.warn('[fixture] a second connection holds the write lock across the close line');
        try{return appendMessage.call(this,threadId,input,...rest);}
        catch(error){console.warn('[fixture] the close line met the held lock');throw error;}
        finally{other.exec('ROLLBACK');other.close();}
      };
      // "kill-after-root": the server is hard-killed (SIGKILL, nothing else runs) right after the armed thread's owner line committed, at the
      // first write after the root's commit (the real task title never runs)
      const titleTask=Store.prototype.titleGroupTaskFromFirstMessage;
      Store.prototype.titleGroupTaskFromFirstMessage=function(groupId,text,threadId,...rest){
        const f=path.join(dir,'${INSTANCE}-arm-kill-after-root');
        if(fs.existsSync(f)&&fs.readFileSync(f,'utf8')===threadId){fs.rmSync(f,{force:true});fs.writeFileSync(path.join(dir,'${INSTANCE}-killed'),'after-root');process.kill(process.pid,'SIGKILL');}
        return titleTask.call(this,groupId,text,threadId,...rest);
      };
      // "kill-after-goal-card": hard-killed at the first moment the armed thread's goal card is durable: right after its real append when that
      // append committed by itself, else right after the real COMMIT of the transaction it was written in (nothing after that commit runs)
      let killAtCommit=false;
      const killNow=what=>{fs.writeFileSync(path.join(dir,'${INSTANCE}-killed'),what);process.kill(process.pid,'SIGKILL');};
      const execThenKill=DatabaseSync.prototype.exec;
      DatabaseSync.prototype.exec=function(sql,...rest){const out=execThenKill.call(this,sql,...rest);if(killAtCommit&&String(sql).trim().toUpperCase()==='COMMIT')killNow('after-goal-card');return out;};
      const appendThenKill=Store.prototype.appendMessage;
      Store.prototype.appendMessage=function(threadId,input,...rest){
        const written=appendThenKill.call(this,threadId,input,...rest);
        const f=path.join(dir,'${INSTANCE}-arm-kill-after-goal-card');
        if(input?.kind==='goal.run'&&fs.existsSync(f)&&fs.readFileSync(f,'utf8')===threadId){fs.rmSync(f,{force:true});if(db.database().isTransaction)killAtCommit=true;else killNow('after-goal-card');}
        return written;
      };
      // "notices-after-root <n>": the armed thread's archived-member notice (written by the room line's own fan-out) is written n times by
      // the real appendMessage, as if that many Murage notices followed the line before its member setup (fd-roomclose6-ARB A5b)
      const noticeAppend=Store.prototype.appendMessage;
      Store.prototype.appendMessage=function(threadId,input,...rest){
        const written=noticeAppend.call(this,threadId,input,...rest);
        const f=path.join(dir,'${INSTANCE}-arm-notices-after-root');
        const [armed,count]=fs.existsSync(f)?fs.readFileSync(f,'utf8').split(' '):[];
        if(armed===threadId&&String(input?.tool?.name??'').includes(' is archived and can')){fs.rmSync(f,{force:true});for(let i=1;i<Number(count);i++)noticeAppend.call(this,threadId,input,...rest);}
        return written;
      };
      // "kill-at-stop-row": the process is hard-killed as it would write the armed room's owner-Stop row ("Stopped by you", whatever its id:
      // settleOwnerLine cause owner writes restart-stop-*, older shapes wrote room-setup-stop-* or none), before it
      const stopRowKill=Store.prototype.appendMessage;
      Store.prototype.appendMessage=function(threadId,input,...rest){
        const f=path.join(dir,'${INSTANCE}-arm-kill-at-stop-row');
        if(input?.tool?.name==='Stopped by you'&&fs.existsSync(f)&&fs.readFileSync(f,'utf8')===threadId){fs.rmSync(f,{force:true});killNow('at-stop-row');}
        return stopRowKill.call(this,threadId,input,...rest);
      };
      // "arm-claimed": the armed room's member turn is held right after it claimed its room_turn row (the real handshake gate it then
      // awaits, before any engine is asked) until "claimed-release"; the real gate runs then
      const {PendingTurnCancellations}=await import(${JSON.stringify(pathToFileURL(join(process.cwd(), "server/turn-dispatch-guard.ts")).href)});
      const waitForClear=PendingTurnCancellations.prototype.waitForClear;
      PendingTurnCancellations.prototype.waitForClear=async function(threadId,...rest){
        const f=path.join(dir,'${INSTANCE}-arm-claimed');
        if(fs.existsSync(f)&&fs.readFileSync(f,'utf8')===threadId&&String(new Error().stack).includes('runGroupMemberTurnDispatch')){
          fs.rmSync(f,{force:true});fs.writeFileSync(path.join(dir,'${INSTANCE}-claimed-waiting'),threadId);
          const release=path.join(dir,'${INSTANCE}-claimed-release');
          while(!closeBegun&&!fs.existsSync(release))await new Promise(resolve=>setTimeout(resolve,20));
          fs.rmSync(release,{force:true});console.warn('[fixture] the claimed member setup goes on');
        }
        return waitForClear.call(this,threadId,...rest);
      };
      // "dm": the next room the owner creates is a bot-to-bot channel (no route makes one; the real createGroup runs with dm on)
      const createGroup=Store.prototype.createGroup;
      Store.prototype.createGroup=function(name,memberIds,dm,...rest){return createGroup.call(this,name,memberIds,arm('dm')||dm,...rest);};
      // "switch": on the next server's boot (armed only once the closing server exited) the room's active task becomes the armed one, through
      // the real switchGroupTask the task switch route calls: the owner switched tasks while no server ran (a switch is refused while the room works)
      const group=Store.prototype.group;
      Store.prototype.group=function(id,...rest){
        const f=path.join(dir,'${INSTANCE}-arm-switch');
        if(fs.existsSync(f)){const [room,task]=fs.readFileSync(f,'utf8').split(' ');if(room===id){fs.rmSync(f,{force:true});Store.prototype.switchGroupTask.call(this,room,task);console.warn('[fixture] the room switched tasks before the next server drained it');}}
        return group.call(this,id,...rest);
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
  /** The real desktop backup and restore of the stopped server's data folder (fd-roomclose6-ARB S6): the backup archive
   * (writeInstallationArchive), the restore of it (restoreInstallation, whose preparation fences the room tables), its review and
   * activation, into a new folder; its prepared messages.db then replaces the fixture's, so the next real start boots the restored rooms.
   * Only messages.db comes back (skipped, and not read by what these cells assert: the folder swap and its journal, the restored config/bots/groups files, memory, the app ledger, the merged marks; the fence is in restore preparation, the chips are in messages.db, the boot reads no restore marker). */
  const backupAndRestore = async () => {
    const scratch = mkdtempSync(join(tmpdir(), "roomdrop-restore-"));
    try {
      const archive = join(scratch, "backup.zip"), target = join(scratch, "restored");
      const saved = await writeInstallationArchive(fixture.info.dataDir, archive);
      await restoreInstallation(target, archive, saved.sha256, { requireNew: true });
      activateInstallation(target, reviewInstallation(target).reviewHash, { acknowledgedNotice: true });
      for (const side of ["-wal", "-shm"]) rmSync(join(fixture.info.dataDir, `messages.db${side}`), { force: true });
      copyFileSync(join(target, "messages.db"), join(fixture.info.dataDir, "messages.db"));
      for (const side of ["-wal", "-shm"]) if (existsSync(join(target, `messages.db${side}`))) copyFileSync(join(target, `messages.db${side}`), join(fixture.info.dataDir, `messages.db${side}`));
    } finally { rmSync(scratch, { recursive: true, force: true }); }
  };
  /** The room's newest owner line's restore-held chips (owner_sends rows of its root) and whether a restore fenced its root. */
  const restoreChips = (groupId: string) => {
    const read = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true });
    try {
      const root = read.prepare("SELECT id, outcome_note FROM room_requests WHERE group_id=? AND verb='owner_send' ORDER BY created_at DESC LIMIT 1").get(groupId) as { id: string; outcome_note: string | null } | undefined;
      const chips = root ? (read.prepare("SELECT count(*) AS n FROM owner_sends WHERE queue_id=? AND restore_held=1").get(root.id) as { n: number }).n : -1;
      return { chips, fenced: root?.outcome_note === "restored_fanout" };
    } finally { read.close(); }
  };
  const fixtureLines = (log: string) => existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(line => line.includes("[fixture] ")).map(line => line.slice(line.indexOf("[fixture] "))) : [];
  /** The closing server exits, its room tables are read, the next server starts; then whatever the owner reads after `text`. */
  const restartAndRead = async (room: { id: string; threadId: string }, text: string, closing: VerificationServer["child"], closingLog: string, wantReplies: number, whileDown?: () => void | Promise<void>) => {
    for (let waited = 0; waited < 20_000 && !exited(closing); waited += 50) await sleep(50);
    const closed = { exited: exited(closing), forced: fixtureLines(closingLog), tables: exited(closing) ? roomTables(room.id) : null };
    await whileDown?.();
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

// MAIN-RULING 2026-12-07T11:15:57Z (3), reversing W10: an owner send accepted (202 queued) before a graceful restart runs once on the next start
  it("ROOM-LATE: a room send reaching its route after the close began is answered 202 queued with no line; the next start runs it once, with no stop line", async () => {
    const bot = await newBot("Room late");
    const room = await newRoom("Room late", [bot]);
    await warm(room, "late");
    const result = await lateRoomSend(room, "room-closing", "the room question sent as the server closes", "late-1");
    expect({ exited: result.exited, status: result.status, queued: result.queued, ownerLines: result.ownerLines, replies: result.repliesBy, closeLines: result.notes.filter(note => note === CLOSE_LINE).length, forced: result.forced }, JSON.stringify(result))
      .toEqual({ exited: true, status: 202, queued: true, ownerLines: 1, replies: [bot.id], closeLines: 0, forced: ["[fixture] the room send reaches its route (sealed: false)", "[fixture] the room send was answered 202 (sealed: false)"] });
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

// MAIN-RULING 2026-12-07T11:15:57Z (3), reversing W10: an owner send accepted (202 queued) before a graceful restart runs once on the next start
  it("ROOM-LATE-RETRY: the same sendId sent again to the next server answers the kept row: one line, one reply, never run twice", async () => {
    const bot = await newBot("Room late retry");
    const room = await newRoom("Room late retry", [bot]);
    await warm(room, "retry");
    const text = "the room question retried after the restart";
    const first = await lateRoomSend(room, "room-closing", text, "retry-1");
    const again = await raw("POST", `/api/groups/${room.id}/messages`, { text, sendId: sid("retry-1") });
    await sleep(3_000);
    const after = await afterLine(room.threadId, text);
    expect({ first: [first.status, first.queued], again: again.status < 300, ownerLines: after.ownerLines, replies: after.repliesBy, closeLines: after.notes.filter(note => note === CLOSE_LINE).length }, JSON.stringify({ first, again, after }))
      .toEqual({ first: [202, true], again: true, ownerLines: 1, replies: [bot.id], closeLines: 0 });
  }, 240_000);

// MAIN-RULING 2026-12-07T11:15:57Z (3), reversing W10: an owner send accepted (202 queued) before a graceful restart runs once on the next start
  it("ROOM-LATE-HANDDOWN: a hand-down (responderId) reaching its route after the close began runs once on the next start: only the pinned member answers, no stop line", async () => {
    const lead = await newBot("Handdown lead"), pinned = await newBot("Handdown pinned");
    const room = await newRoom("Room late handdown", [lead, pinned]);
    await warm(room, "handdown");
    const result = await lateRoomSend(room, "room-closing", "the handed-down question as the server closes", "handdown-1", { responderId: pinned.id, mode: "chat" });
    expect({ status: result.status, queued: result.queued, ownerLines: result.ownerLines, replies: result.repliesBy, closeLines: result.notes.filter(note => note === CLOSE_LINE).length }, JSON.stringify(result))
      .toEqual({ status: 202, queued: true, ownerLines: 1, replies: [pinned.id], closeLines: 0 });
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
// MAIN-RULING 2026-12-07T11:15:57Z (3), reversing W10: an owner send accepted (202 queued) before a graceful restart runs once on the next start
  it("ROOM-QUEUED-WINDOW: an owner send queued in a busy room whose turn ends after the close began is not started by the closing server; the next start runs it once, with no stop line", async () => {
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
    // the closing server left it queued (not started), the next start ran it once
    expect({ exited: result.exited, queuedAtClose: result.tables?.requests.filter(state => state === "owner_send:queued").length, ownerLines: result.ownerLines, replies: result.repliesBy, closeLines: result.notes.filter(note => note === CLOSE_LINE).length, closeAt: result.forced.filter(line => line.includes("the close begins")).length }, JSON.stringify(result))
      .toEqual({ exited: true, queuedAtClose: 1, ownerLines: 1, replies: [bot.id], closeLines: 0, closeAt: 1 });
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
    // fd-roomclose3-ARB (MAIN-RULING :17268) W1 GRACEFUL-ENGINE: the close writes no room row and leaves the member's row running; the next start writes ONE stop line and no
    // "interrupted by a restart" row (was: close line plus interrupted row)
    expect({ status: sent.status, ownerLines: result.ownerLines, replies: result.repliesBy, closeLines: result.notes.filter(note => note === CLOSE_LINE).length, interrupted: result.notes.some(note => note.includes("was interrupted by a restart")), tables: result.tables }, JSON.stringify(result))
      .toEqual({ status: 202, ownerLines: 1, replies: [], closeLines: 1, interrupted: false, tables: { requests: ["owner_send:done", "room_turn:running"], owed: 0 } });
  }, 240_000);

// MAIN-RULING 2026-12-07T11:15:57Z (3), reversing W10: an owner send accepted (202 queued) before a graceful restart runs once on the next start
  it("ROOM-LATE-GOAL (P2): in a project room with a started goal, a room send reaching its route after the close began is answered 202 queued; the next start runs it once (goal mode, the lead answers), with no stop line", async () => {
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
    expect({ status: result.status, queued: result.queued, ownerLines: result.ownerLines, replies: result.repliesBy, closeLines: result.notes.filter(note => note === CLOSE_LINE).length, goalCards: result.goalCards, mode }, JSON.stringify({ ...result, mode }))
      // the goal-mode run is the lead's goal step: the fixture lead answers plain text, so that one run writes its one goal card
      .toEqual({ status: 202, queued: true, ownerLines: 1, replies: [lead.id], closeLines: 0, goalCards: 1, mode: "goal" });
  }, 240_000);

  // Astra roomdrop2 item 1: the flag-off queue's drain runs when the active room turn ends; once the close began it claims nothing
  it("ROOM-QUEUED-FALLBACK-CLOSE: with the room queue flag off, a goal queued while another member answers (its coordinator busy in another room) and whose room turn ends during the close is not claimed by the closing server; the next start lands it with one stop line: no goal card, no coordinator turn", async () => {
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
      // fd-roomclose3-ARB W10 (MAIN-RULING :17268/:17320): the flag-off queue's waiting send is a queued owner send too: 0 replies, 1 stop line
      expect({ exited: result.exited, ownerLines: result.ownerLines, goalCards: result.goalCards, closeLines: result.notes.filter(note => note === CLOSE_LINE).length, coordinatorTurns: turns, closeAt: result.forced.filter(line => line === "[fixture] the close begins as the room turn ends").length }, JSON.stringify({ ...result, turns }))
        .toEqual({ exited: true, ownerLines: 1, goalCards: 0, closeLines: 1, coordinatorTurns: 0, closeAt: 1 });
    } finally {
      rmSync(file("coordhold-on"), { force: true });
      rmSync(file("hold-on"), { force: true });
      rmSync(file("rooms-queue-off"), { force: true });
      await fixture.restart();
      await login();
    }
  }, 300_000);

  // fd-roomdrop4 ruling (MAIN-RULING :16863 (1)): no room keep; every room thread in flight at the close gets the close line, as a 1:1 turn
  // the close stops does. The member setup stops before its claim, so the close line is the thread's only row and the next start runs nothing.
  it("ROOM-SETUP-AT-CLOSE: a room line whose member turn is still in setup (before its claim) when the close begins gets the close line as its only row; the next start does not run it", async () => {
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
    // what the next server left in the room tables: the owed fan-out settled by the close line, and no member turn row for this line
    const after = roomTables(room.id);
    console.warn(`[ROOM-CELL] ${text}: ${JSON.stringify({ status: sent.status, body: sent.body, ...result, after })}`);
    expect({ status: sent.status < 300, ownerLines: result.ownerLines, replies: result.repliesBy, notes: result.notes, held: result.forced.includes("[fixture] the held member setup goes on after the close began"), after }, JSON.stringify({ ...result, after }))
      .toEqual({ status: true, ownerLines: 1, replies: [], notes: [CLOSE_LINE], held: true, after: { requests: ["owner_send:done", "room_turn:done", "owner_send:done"], owed: 0 } });
  }, 240_000);

  // the same close when the held setup's own read fails during it: the close line stands and nothing runs again. The room's failure row the
  // setup catch writes is v6a's (it is not an error: row, so the close rewrite keeps it); pinned here so a change to it is on purpose.
  it("ROOM-SETUP-AT-CLOSE-REJECT: a room member turn in setup at the close whose setup then fails shows the close line; the next start does not run it", async () => {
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
      // fd-roomclose3-ARB (MAIN-RULING :17268) C: a setup the close cut short writes no room line, its failure row included; the next start's stop line is its only row
      .toEqual({ status: true, ownerLines: 1, replies: [], notes: [CLOSE_LINE], held: true });
  }, 240_000);

  // MAIN-RULING :17057 (b) (Sean 12-06, as Cloud roomclose1): nothing in a room runs by itself after a restart (graceful, a close line a
  // lock refused, a hard kill). A member setup stops at any close before its claim; every owner line still owed gets the close line once
  // on the next start, only where no stop line follows it yet, and its debt is cleared. The owner reads exactly one terminal row.
  /** A room line whose member is held in setup (before its claim) as the server ends by `signal`: what the closing and the next server leave. */
  const setupAtClose = async (room: { id: string; threadId: string }, text: string, sendId: string, signal: "SIGTERM" | "SIGKILL", arms: string[] = [], whileDown?: () => void | Promise<void>) => {
    rmSync(file("setup-waiting"), { force: true });
    writeFileSync(file("arm-setup"), room.threadId);
    const before = roomTables(room.id).requests.length;
    const sent = await raw("POST", `/api/groups/${room.id}/messages`, { text, sendId: sid(sendId) });
    await expect.poll(() => existsSync(file("setup-waiting")), { timeout: 30_000 }).toBe(true);
    for (const name of arms) writeFileSync(file(`arm-${name}`), room.threadId);
    const closing = fixture.child, closingLog = fixture.info.logPath;
    closing.kill(signal);
    const result = await restartAndRead(room, text, closing, closingLog, 1, whileDown);
    for (const name of arms) rmSync(file(`arm-${name}`), { force: true });
    const after = roomTables(room.id);
    console.warn(`[ROOM-CELL] ${text}: ${JSON.stringify({ status: sent.status, body: sent.body, ...result, after })}`);
    return { status: sent.status < 300, ownerLines: result.ownerLines, replies: result.repliesBy, closeLines: result.notes.filter(note => note === CLOSE_LINE).length,
      failureRows: result.notes.filter(note => note.includes(" could not answer: ")).length, roomTurns: after.requests.slice(before).filter(row => row.startsWith("room_turn:")).length,
      owed: after.owed, _: JSON.stringify({ ...result, after }), closingOwed: result.tables?.owed, forced: result.forced };
  };
  /** One close line and no other terminal row, no reply, no member request for the line, nothing owed. */
  const expectOneCloseLine = (cell: Awaited<ReturnType<typeof setupAtClose>>) => {
    const { _, closingOwed: _owed, forced: _forced, ...seen } = cell;
    expect(seen, _).toEqual({ status: true, ownerLines: 1, replies: [], closeLines: 1, failureRows: 0, roomTurns: 0, owed: 0 });
  };

  // ASTRA :17366 (MAIN-RULING :17367 (2)): a room member's connected-app step fails during a graceful close (its catch, not the setup catch
  // SETUP-AT-CLOSE-REJECT reaches): fd-roomclose3-ARB C, a setup the close cut short writes no room line, so the plain "could not answer" row
  // it wrote next to the dropped error: row is not a second terminal row under the next start's stop line. Exactly one row.
  it("ROOM-APPS-REJECT-AT-CLOSE: a room member's connected-app setup fails as the close begins: the next start's stop line is the line's only terminal row", async () => {
    const bot = await newBot("Room apps reject");
    await api("PATCH", `/api/bots/${bot.id}`, { composio: true });
    const room = await newRoom("Room apps reject", [bot]);
    await warm(room, "appsreject");
    const text = "the room question whose connected apps fail at the close";
    const closing = fixture.child, closingLog = fixture.info.logPath;
    writeFileSync(file("arm-apps-reject"), room.threadId);
    const sent = await raw("POST", `/api/groups/${room.id}/messages`, { text, sendId: sid("appsreject-1") });
    const result = await restartAndRead(room, text, closing, closingLog, 1);
    rmSync(file("arm-apps-reject"), { force: true });
    const after = roomTables(room.id);
    console.warn(`[ROOM-CELL] ${text}: ${JSON.stringify({ status: sent.status, ...result, after })}`);
    expect({ status: sent.status < 300, exited: result.exited, reached: result.forced.includes("[fixture] the close begins during the connected-app setup, which then fails"),
      ownerLines: result.ownerLines, replies: result.repliesBy, notes: result.notes, owed: after.owed }, JSON.stringify({ ...result, after }))
      .toEqual({ status: true, exited: true, reached: true, ownerLines: 1, replies: [], notes: [CLOSE_LINE], owed: 0 });
  }, 240_000);

  it("ROOM-HARDKILL-SETUP: a room line killed (SIGKILL, no close runs) while its member is in setup: the next start writes the close line once and runs nothing", async () => {
    const bot = await newBot("Room hardkill setup");
    const room = await newRoom("Room hardkill setup", [bot]);
    await warm(room, "hardkill");
    const cell = await setupAtClose(room, "the room question whose member is in setup at the kill", "hardkill-1", "SIGKILL");
    expectOneCloseLine(cell);
    expect(cell.closingOwed, cell._).toBe(1);
  }, 240_000);

  // fd-roomscope1-ARB E4 (MAIN-RULING :17334 "Send again chip kept on restore", :17336; FABLE :17361, N5): the HARDKILL-SETUP state (owner line
  // committed, member in setup, fan-out debt stamped, no member turn made) is a backup a restore brings back. With no server running, the
  // restore's own fence (project-tables.ts, same statement) marks the root restore-held. The next start makes its Send again chip from the
  // line and writes no stop line under it (a stop line would end the thread after the line, and the chip is never made); nothing is owed.
  it("ROOM-RESTORE-HELD: a stamped room line in member setup at a hard kill, restored (root fenced restore-held): the next start keeps its Send again chip and writes no stop line", async () => {
    const bot = await newBot("Room restore held");
    const room = await newRoom("Room restore held", [bot]);
    await warm(room, "restoreheld");
    let fenced = 0;
    const cell = await setupAtClose(room, "the room question a restore brings back with its member in setup", "restoreheld-1", "SIGKILL", [], () => {
      const database = new DatabaseSync(join(fixture.info.dataDir, "messages.db"));
      try {
        fenced = Number(database.prepare(`UPDATE room_requests SET outcome_note=? WHERE verb='owner_send' AND state='done' AND result_message_id IS NOT NULL
          AND NOT EXISTS (SELECT 1 FROM room_requests c WHERE c.root_id=room_requests.id AND c.id<>room_requests.id) AND group_id=? AND COALESCE(outcome_note,'')<>?`).run("restored_fanout", room.id, "restored_fanout").changes);
      } finally { database.close(); }
    });
    const read = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true });
    try {
      const root = read.prepare("SELECT id, outcome_note, refusal FROM room_requests WHERE group_id=? AND verb='owner_send' ORDER BY created_at DESC LIMIT 1").get(room.id) as { id: string; outcome_note: string | null; refusal: string | null };
      const send = read.prepare("SELECT status, restore_held FROM owner_sends WHERE queue_id=?").get(root.id) as { status: string; restore_held: number } | undefined;
      console.warn(`[ROOM-CELL] restore held: ${JSON.stringify({ fenced, root, send, closingOwed: cell.closingOwed })}`);
      expect({ fenced, closingOwed: cell.closingOwed, ownerLines: cell.ownerLines, replies: cell.replies, closeLines: cell.closeLines, roomTurns: cell.roomTurns, owed: cell.owed,
        chip: { kept: root.refusal === "owner_words_kept", status: send?.status, held: send?.restore_held } }, `${cell._} ${JSON.stringify({ root, send })}`)
        .toEqual({ fenced: 1, closingOwed: 1, ownerLines: 1, replies: [], closeLines: 0, roomTurns: 0, owed: 0, chip: { kept: true, status: "refused", held: 1 } });
    } finally { read.close(); }
  }, 240_000);

  // MAIN-RULING :17393 (3) (Cloud roomclose5 7bc082511e N11): the line tags an archived member and an active one, so its fan-out writes
  // the archive notice after the owner line before the active member's setup; a hard kill there, then a restore fences the root. The
  // restore-held chip looked only at the thread's newest line (the notice) and was never made: the owner lost Send again (mutant M-k).
  it("ROOM-RESTORE-ARCHIVED: a restore-fenced line tagging an archived member and an active one in setup: the archive notice follows the line and the next start still makes its Send again chip, no stop line", async () => {
    const atlas = await newBot("Ratlas"), gone = await newBot("Rgone");
    const room = await newRoom("Room restore archived", [atlas, gone]);
    await warm(room, "restorearchived");
    await api("PATCH", `/api/bots/${gone.id}`, { hidden: true });
    let fenced = 0;
    const cell = await setupAtClose(room, "@Rgone @Ratlas the fenced line with an archived member", "restorearchived-1", "SIGKILL", [], () => {
      const database = new DatabaseSync(join(fixture.info.dataDir, "messages.db"));
      try {
        fenced = Number(database.prepare(`UPDATE room_requests SET outcome_note=? WHERE verb='owner_send' AND state='done' AND result_message_id IS NOT NULL
          AND NOT EXISTS (SELECT 1 FROM room_requests c WHERE c.root_id=room_requests.id AND c.id<>room_requests.id) AND group_id=? AND COALESCE(outcome_note,'')<>?`).run("restored_fanout", room.id, "restored_fanout").changes);
      } finally { database.close(); }
    });
    const read = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true });
    try {
      const root = read.prepare("SELECT id, outcome_note, refusal FROM room_requests WHERE group_id=? AND verb='owner_send' ORDER BY created_at DESC LIMIT 1").get(room.id) as { id: string; outcome_note: string | null; refusal: string | null };
      const send = read.prepare("SELECT status, restore_held FROM owner_sends WHERE queue_id=?").get(root.id) as { status: string; restore_held: number } | undefined;
      const notes = JSON.parse(cell._).notes as string[];
      console.warn(`[ROOM-CELL] restore archived: ${JSON.stringify({ fenced, root, send, notes })}`);
      expect({ fenced, archiveNotice: notes.some(note => note.includes("Rgone is archived")), replies: cell.replies, closeLines: cell.closeLines, roomTurns: cell.roomTurns, owed: cell.owed,
        chip: { kept: root.refusal === "owner_words_kept", status: send?.status, held: send?.restore_held } }, `${cell._} ${JSON.stringify({ root, send })}`)
        .toEqual({ fenced: 1, archiveNotice: true, replies: [], closeLines: 0, roomTurns: 0, owed: 0, chip: { kept: true, status: "refused", held: 1 } });
    } finally { read.close(); }
  }, 240_000);

  // FABLE :17318 HIGH-1 / ASTRA :17317 (fd-roomclose3-ARB promise 2, "never one for a line that owed nothing"): the owner Stops a stamped
  // line while its member is still in setup (before the claim, so no room_turn row is ever made); the line ended while the server lived, so
  // a later plain restart writes no stop line under it
  it("ROOM-STOP-IN-SETUP-RESTART: an owner Stop while the member is in setup, then a graceful restart: no stop line, no reply, nothing owed", async () => {
    const bot = await newBot("Room stop in setup");
    const room = await newRoom("Room stop in setup", [bot]);
    await warm(room, "stopsetup");
    rmSync(file("setup-waiting"), { force: true });
    writeFileSync(file("arm-setup"), room.threadId);
    const text = "the room question the owner stops in its member setup";
    const sent = await raw("POST", `/api/groups/${room.id}/messages`, { text, sendId: sid("stopsetup-1") });
    await expect.poll(() => existsSync(file("setup-waiting")), { timeout: 30_000 }).toBe(true);
    const stopped = await raw("POST", `/api/groups/${room.id}/interrupt`, { threadId: room.threadId });
    writeFileSync(file("setup-release"), "");
    const closing = fixture.child, closingLog = fixture.info.logPath;
    // the live server ends the stopped operation (its setup goes on, sees the Stop and returns) before the restart
    await expect.poll(() => fixtureLines(closingLog).includes("[fixture] the held member setup goes on with the server live"), { timeout: 30_000 }).toBe(true);
    await sleep(2_000);
    const liveOwed = roomTables(room.id).owed;
    closing.kill("SIGTERM");
    const result = await restartAndRead(room, text, closing, closingLog, 1);
    rmSync(file("setup-release"), { force: true });
    const after = roomTables(room.id);
    console.warn(`[ROOM-CELL] ${text}: ${JSON.stringify({ status: sent.status, stopped: stopped.status, liveOwed, ...result, after })}`);
    // MAIN-RULING :17393 (1) (JOINT RULING STOP-VS-REFUSAL "no turn ever ends with neither a refusal row nor a confirmed Stop"): the Stop
    // that landed in setup is honoured when the setup returns: the line keeps exactly one "Stopped by you" row, and a restart adds nothing
    expect({ status: sent.status < 300, stopped: stopped.status, ownerLines: result.ownerLines, replies: result.repliesBy, notes: result.notes, owed: after.owed }, JSON.stringify({ liveOwed, ...result, after }))
      .toEqual({ status: true, stopped: 200, ownerLines: 1, replies: [], notes: ["Stopped by you"], owed: 0 });
  }, 240_000);

  // fd-roomclose6-ARB F2 (and the r30 reviewer Medium: a Stop after one member's own reply): the owner tags A and B, A replies, and the
  // owner Stops while B is still in setup. A's reply stands, the line gets exactly one "Stopped by you" row (round end, cause owner: the
  // round wrote no notice), the Stop is answered 200, B never runs, and a restart adds nothing. Mutant MO (cause owner never at the round
  // end, r29 shape) leaves the line with no stop row live.
  it("ROOM-F2-REPLY-THEN-STOP-IN-SETUP: A replies, the owner Stops in B's setup: A's reply, one Stop row, nothing after a restart", async () => {
    const first = await newBot("Fa"), second = await newBot("Fb");
    const room = await newRoom("Room f2", [first, second]);
    await warm(room, "f2");
    rmSync(file("setup-waiting"), { force: true });
    // the first member setup of the next line (A) goes on, the second (B) is held
    writeFileSync(file("arm-setup"), `${room.threadId} 1`);
    const text = "@Fa and @Fb the room question the owner stops in the second member setup";
    try {
      const sent = await raw("POST", `/api/groups/${room.id}/messages`, { text, sendId: sid("f2-1") });
      await expect.poll(() => existsSync(file("setup-waiting")), { timeout: 30_000 }).toBe(true);
      await expect.poll(async () => (await afterLine(room.threadId, text)).repliesBy.length, { timeout: 30_000 }).toBe(1);
      const stopped = await raw("POST", `/api/groups/${room.id}/interrupt`, { threadId: room.threadId });
      writeFileSync(file("setup-release"), "");
      const closing = fixture.child, closingLog = fixture.info.logPath;
      await expect.poll(() => fixtureLines(closingLog).includes("[fixture] the held member setup goes on with the server live"), { timeout: 30_000 }).toBe(true);
      const stopRows = (notes: string[]) => notes.filter(note => note === "Stopped by you" || note === CLOSE_LINE);
      for (let waited = 0; waited < 10_000 && !stopRows((await afterLine(room.threadId, text)).notes).length; waited += 200) await sleep(200);
      await sleep(1_500);
      const live = await afterLine(room.threadId, text);
      closing.kill("SIGTERM");
      const result = await restartAndRead(room, text, closing, closingLog, 1);
      const after = roomTables(room.id);
      console.warn(`[ROOM-CELL] ${text}: ${JSON.stringify({ status: sent.status, stopped: stopped.status, live, ...result, after })}`);
      expect({ status: sent.status < 300, stopped: stopped.status, liveReplies: live.repliesBy, liveStopRows: stopRows(live.notes), replies: result.repliesBy, stopRows: stopRows(result.notes), owed: after.owed, open: after.requests.filter(row => /:(queued|running)$/.test(row)) }, JSON.stringify({ live, ...result, after }))
        .toEqual({ status: true, stopped: 200, liveReplies: [first.id], liveStopRows: ["Stopped by you"], replies: [first.id], stopRows: ["Stopped by you"], owed: 0, open: [] });
    } finally { for (const name of ["arm-setup", "setup-waiting", "setup-release"]) rmSync(file(name), { force: true }); }
  }, 240_000);

  // MAIN-RULING :17393 (1) + JOINT RULING STOP-VS-REFUSAL (r25 Opus self-review High): the owner's Stop is confirmed (200) while the member
  // is in setup, and that setup then fails: the Stop is the line's one end. The failure catch wrote "could not answer" beside the Stop row
  // (two terminal rows); a restart adds nothing. Mutant M-o (the failure row ignores the Stop) turns it RED.
  it("ROOM-STOP-IN-SETUP-REJECT: an owner Stop while the member is in setup, whose setup then fails: the Stop row is the line's only row, also after a restart", async () => {
    const bot = await newBot("Room stop reject");
    const room = await newRoom("Room stop reject", [bot]);
    await warm(room, "stopreject");
    rmSync(file("setup-waiting"), { force: true });
    writeFileSync(file("arm-setup"), room.threadId);
    const text = "the room question the owner stops in a setup that then fails";
    const sent = await raw("POST", `/api/groups/${room.id}/messages`, { text, sendId: sid("stopreject-1") });
    await expect.poll(() => existsSync(file("setup-waiting")), { timeout: 30_000 }).toBe(true);
    const stopped = await raw("POST", `/api/groups/${room.id}/interrupt`, { threadId: room.threadId });
    writeFileSync(file("live-reject"), "");
    writeFileSync(file("setup-release"), "");
    const closing = fixture.child, closingLog = fixture.info.logPath;
    await expect.poll(() => fixtureLines(closingLog).includes("[fixture] the held member setup goes on with the server live"), { timeout: 30_000 }).toBe(true);
    await expect.poll(() => existsSync(file("live-reject")), { timeout: 10_000 }).toBe(false);
    await sleep(2_000);
    const live = (await afterLine(room.threadId, text)).notes;
    closing.kill("SIGTERM");
    const result = await restartAndRead(room, text, closing, closingLog, 1);
    rmSync(file("setup-release"), { force: true });
    rmSync(file("live-reject"), { force: true });
    const after = roomTables(room.id);
    console.warn(`[ROOM-CELL] ${text}: ${JSON.stringify({ status: sent.status, stopped: stopped.status, live, ...result, after })}`);
    expect({ status: sent.status < 300, stopped: stopped.status, live, ownerLines: result.ownerLines, replies: result.repliesBy, notes: result.notes, owed: after.owed }, JSON.stringify({ live, ...result, after }))
      .toEqual({ status: true, stopped: 200, live: ["Stopped by you"], ownerLines: 1, replies: [], notes: ["Stopped by you"], owed: 0 });
  }, 240_000);

  // ASTRA rv-1ba6796b25 High (MAIN-RULING :17429 (3), JOINT RULING STOP-VS-REFUSAL): the owner's Stop lands while the member waits on its
  // connected apps (the real readiness probe, held by the broker); the Stop revokes the turn, so the connected-app step then fails on its
  // own ("internal turn is no longer active") and its catch wrote the engine-style error: row beside the Stop row (two terminal rows).
  // The Stop row is the line's one row, live and after a restart. Mutant M-q (the error: row ignores the Stop) turns it RED.
  it("ROOM-STOP-IN-APPS: an owner Stop while the member waits on its connected apps: the Stop row is the line's only row", async () => {
    const bot = await newBot("Room stop apps");
    await api("PATCH", `/api/bots/${bot.id}`, { composio: true });
    const room = await newRoom("Room stop apps", [bot]);
    await warm(room, "stopapps");
    // the start's "not ready" readiness answer is kept 20 s; past it, the turn asks the broker again and waits on that probe
    await sleep(21_000);
    rmSync(file("apps-waiting"), { force: true });
    writeFileSync(file("arm-apps-live"), room.threadId);
    writeFileSync(file("apps-hold"), "");
    const text = "the room question the owner stops while its connected apps load";
    try {
      const sent = await raw("POST", `/api/groups/${room.id}/messages`, { text, sendId: sid("stopapps-1") });
      await expect.poll(() => existsSync(file("apps-waiting")), { timeout: 30_000 }).toBe(true);
      const stopped = await raw("POST", `/api/groups/${room.id}/interrupt`, { threadId: room.threadId });
      rmSync(file("apps-hold"), { force: true });
      const closing = fixture.child, closingLog = fixture.info.logPath;
      // the live round ends (its owner line's request leaves queued/running) before the rows are read
      await expect.poll(() => roomTables(room.id).requests.some(row => /:(queued|running)$/.test(row)), { timeout: 30_000 }).toBe(false);
      await sleep(3_000);
      const live = (await afterLine(room.threadId, text)).notes;
      closing.kill("SIGTERM");
      const result = await restartAndRead(room, text, closing, closingLog, 1);
      const after = roomTables(room.id);
      console.warn(`[ROOM-CELL] ${text}: ${JSON.stringify({ status: sent.status, stopped: stopped.status, live, ...result, after })}`);
      expect({ status: sent.status < 300, stopped: stopped.status, live, ownerLines: result.ownerLines, replies: result.repliesBy, notes: result.notes, owed: after.owed }, JSON.stringify({ live, ...result, after }))
        .toEqual({ status: true, stopped: 200, live: ["Stopped by you"], ownerLines: 1, replies: [], notes: ["Stopped by you"], owed: 0 });
    } finally { for (const name of ["arm-apps-live", "apps-hold", "apps-waiting"]) rmSync(file(name), { force: true }); }
  }, 240_000);

  // ASTRA r25 pass 1 High (MAIN-RULING :17393 (1)): the Stop answered 200 in setup, and the process dies as it would write the Stop row: the
  // line's stamp must still be there (it was taken back before that commit), so the next start writes its one stop line; never no row at
  // all. Mutant M-p (the stamp taken back first again) turns it RED.
  it("ROOM-STOP-IN-SETUP-KILL: an owner Stop in setup, the server hard-killed at the Stop row's write: the next start writes the line's one stop line", async () => {
    const bot = await newBot("Room stop kill");
    const room = await newRoom("Room stop kill", [bot]);
    await warm(room, "stopkill");
    rmSync(file("setup-waiting"), { force: true });
    rmSync(file("killed"), { force: true });
    writeFileSync(file("arm-setup"), room.threadId);
    const text = "the room question the owner stops in setup as the server dies";
    const sent = await raw("POST", `/api/groups/${room.id}/messages`, { text, sendId: sid("stopkill-1") });
    await expect.poll(() => existsSync(file("setup-waiting")), { timeout: 30_000 }).toBe(true);
    const stopped = await raw("POST", `/api/groups/${room.id}/interrupt`, { threadId: room.threadId });
    writeFileSync(file("arm-kill-at-stop-row"), room.threadId);
    const closing = fixture.child, closingLog = fixture.info.logPath;
    writeFileSync(file("setup-release"), "");
    const result = await restartAndRead(room, text, closing, closingLog, 1);
    const killed = existsSync(file("killed")) ? readFileSync(file("killed"), "utf8") : null;
    rmSync(file("setup-release"), { force: true });
    rmSync(file("arm-kill-at-stop-row"), { force: true });
    const after = roomTables(room.id);
    console.warn(`[ROOM-CELL] ${text}: ${JSON.stringify({ status: sent.status, stopped: stopped.status, killed, ...result, after })}`);
    expect({ status: sent.status < 300, stopped: stopped.status, killed, ownerLines: result.ownerLines, replies: result.repliesBy, notes: result.notes, owed: after.owed }, JSON.stringify({ killed, ...result, after }))
      .toEqual({ status: true, stopped: 200, killed: "at-stop-row", ownerLines: 1, replies: [], notes: [CLOSE_LINE], owed: 0 });
  }, 240_000);

  // ASTRA rv-0ffc0583e2 High (MAIN-RULING :17393 (1)): the same kill, but the member had already claimed its room_turn row when the Stop
  // landed (held at the handshake gate, no engine asked). The claim took the line's stamp back, and teardown ended the member's row before
  // the Stop row's commit, so a kill between the two left the line with no row at all. Mutant M-r (no stamp put back) turns it RED.
  it("ROOM-STOP-AFTER-CLAIM-KILL: an owner Stop after the member claimed its turn, the server hard-killed at the Stop row's write: the next start writes the line's one stop line", async () => {
    const bot = await newBot("Room stop claimed");
    const room = await newRoom("Room stop claimed", [bot]);
    await warm(room, "stopclaimed");
    for (const name of ["claimed-waiting", "claimed-release", "killed"]) rmSync(file(name), { force: true });
    writeFileSync(file("arm-claimed"), room.threadId);
    const text = "the room question the owner stops after its member claimed the turn as the server dies";
    try {
      const sent = await raw("POST", `/api/groups/${room.id}/messages`, { text, sendId: sid("stopclaimed-1") });
      await expect.poll(() => existsSync(file("claimed-waiting")), { timeout: 30_000 }).toBe(true);
      // the member's room_turn row is claimed (running) while it is held
      const held = roomTables(room.id).requests;
      const stopped = await raw("POST", `/api/groups/${room.id}/interrupt`, { threadId: room.threadId });
      writeFileSync(file("arm-kill-at-stop-row"), room.threadId);
      const closing = fixture.child, closingLog = fixture.info.logPath;
      writeFileSync(file("claimed-release"), "");
      const result = await restartAndRead(room, text, closing, closingLog, 1);
      const killed = existsSync(file("killed")) ? readFileSync(file("killed"), "utf8") : null;
      const after = roomTables(room.id);
      console.warn(`[ROOM-CELL] ${text}: ${JSON.stringify({ status: sent.status, held, stopped: stopped.status, killed, ...result, after })}`);
      expect({ status: sent.status < 300, held: held.at(-1), stopped: stopped.status, killed, ownerLines: result.ownerLines, replies: result.repliesBy, notes: result.notes, owed: after.owed }, JSON.stringify({ held, killed, ...result, after }))
        .toEqual({ status: true, held: "room_turn:running", stopped: 200, killed: "at-stop-row", ownerLines: 1, replies: [], notes: [CLOSE_LINE], owed: 0 });
    } finally { for (const name of ["arm-claimed", "claimed-waiting", "claimed-release", "arm-kill-at-stop-row"]) rmSync(file(name), { force: true }); }
  }, 240_000);

  // The live twin of ROOM-STOP-AFTER-CLAIM-KILL: the stamp put back for that kill leaves with the Stop row's commit, so a graceful restart
  // adds no stop line under the line's "Stopped by you" row
  // fd-roomclose6-ARB S4 (keyed fold; ASTRA r29 pre-check High 1): a member's engine turn is stopped by its owner while a sibling's turn under
  // the same line is still queued (that member busy in another room); the next start cancels the sibling and settles the line. The room Stop
  // retires the engine turn, so the round end's settle (cause owner) writes the line's one stop row (id restart-stop-<root>) and the boot
  // settle returns it instead of adding a close line. Mutant MO: cause owner only before the engine call (r29); NOOP: cause owner writes no row.
  it("ROOM-S4-ENGINE-STOP-QUEUED-SIBLING: an owner Stop of a member turn at the engine while a sibling is queued, then a restart: one stop row for the line", async () => {
    const busy = await newBot("Squeued", HELD), engine = await newBot("Sengine", GATED);
    const room = await newRoom("Room s4", [engine, busy]), elsewhere = await newRoom("Room s4 elsewhere", [busy]);
    for (const name of ["hold-waiting", "engine-gate", "engine-gate.waiting"]) rmSync(file(name), { force: true });
    writeFileSync(file("hold-on"), "");
    const text = "@Squeued and @Sengine the room question stopped at the engine while a sibling waits";
    try {
      await api("POST", `/api/groups/${elsewhere.id}/messages`, { text: "the queued member's question elsewhere (s4)", sendId: sid("s4-elsewhere") });
      await expect.poll(() => existsSync(file("hold-waiting")) && readFileSync(file("hold-waiting"), "utf8"), { timeout: 30_000 }).toBe(elsewhere.threadId);
      const sent = await raw("POST", `/api/groups/${room.id}/messages`, { text, sendId: sid("s4-1") });
      // the engine member has the turn (turn.started, held before it says anything); the busy member's turn is queued under the same line
      await expect.poll(() => existsSync(file("engine-gate.waiting")), { timeout: 30_000 }).toBe(true);
      await expect.poll(() => roomTables(room.id).requests, { timeout: 30_000 }).toEqual(expect.arrayContaining(["room_turn:queued", "room_turn:running"]));
      const held = roomTables(room.id).requests;
      const stopped = await raw("POST", `/api/groups/${room.id}/interrupt`, { threadId: room.threadId });
      const stopRows = (notes: string[]) => notes.filter(note => note === "Stopped by you" || note === CLOSE_LINE);
      for (let waited = 0; waited < 15_000 && !stopRows((await afterLine(room.threadId, text)).notes).length; waited += 200) await sleep(200);
      const live = stopRows((await afterLine(room.threadId, text)).notes);
      const queuedAtStop = roomTables(room.id).requests.filter(row => row === "room_turn:queued").length;
      const closing = fixture.child, closingLog = fixture.info.logPath;
      closing.kill("SIGTERM");
      rmSync(file("hold-on"), { force: true });
      const result = await restartAndRead(room, text, closing, closingLog, 1);
      const after = roomTables(room.id);
      console.warn(`[ROOM-CELL] ${text}: ${JSON.stringify({ status: sent.status, held, stopped: stopped.status, live, queuedAtStop, ...result, after })}`);
      // setup reached: the sibling was still queued when the server stopped (the boot settle has a row to end under this line)
      expect({ status: sent.status < 300, stopped: stopped.status, live, closingQueued: result.tables?.requests.filter(row => row === "room_turn:queued").length }, JSON.stringify({ held, queuedAtStop, ...result, after }))
        .toEqual({ status: true, stopped: 200, live: ["Stopped by you"], closingQueued: 1 });
      // the behaviour: one stop row for the line, the owner's, after the restart too; nothing re-run, nothing owed
      expect({ ownerLines: result.ownerLines, replies: result.repliesBy, stopRows: stopRows(result.notes), owed: after.owed, open: after.requests.filter(row => /:(queued|running)$/.test(row)) }, JSON.stringify({ held, queuedAtStop, ...result, after }))
        .toEqual({ ownerLines: 1, replies: [], stopRows: ["Stopped by you"], owed: 0, open: [] });
    } finally { for (const name of ["hold-on", "engine-gate", "engine-gate.waiting"]) rmSync(file(name), { force: true }); }
  }, 240_000);

  // fd-roomclose6-ARB S4 (keyed fold; ASTRA rv-acbcd4fe8e / rv-63576e8e4b High, MAIN-RULING :17538): the engine stops a member's turn BY ITSELF
  // (turn.completed stopReason cancelled, no owner Stop, so nothing retires the turn first) while a sibling's turn under the same line is
  // still queued; the terminal fold writes the line's "Stopped by you" row, the round end (cause ended) writes nothing, and the next start
  // cancels the sibling and settles the line. The fold's row must be the line's one stop row (id restart-stop-<root>), so the boot settle
  // returns it instead of adding the close line. Mutant M5: the fold row unkeyed (plain pushMessage) = two stop rows after the restart.
  it("ROOM-S4-ENGINE-SELF-STOP-QUEUED-SIBLING: the engine stops a member turn by itself while a sibling is queued, then a restart: one stop row for the line", async () => {
    const busy = await newBot("Tqueued", HELD), engine = await newBot("Tselfstop", SELFSTOP);
    const room = await newRoom("Room s4 self", [engine, busy]), elsewhere = await newRoom("Room s4 self elsewhere", [busy]);
    for (const name of ["hold-waiting", "self-stop", "self-stop.waiting"]) rmSync(file(name), { force: true });
    writeFileSync(file("hold-on"), "");
    const text = "@Tqueued and @Tselfstop the room question its engine stops by itself while a sibling waits";
    try {
      await api("POST", `/api/groups/${elsewhere.id}/messages`, { text: "the queued member's question elsewhere (s4 self)", sendId: sid("s4self-elsewhere") });
      await expect.poll(() => existsSync(file("hold-waiting")) && readFileSync(file("hold-waiting"), "utf8"), { timeout: 30_000 }).toBe(elsewhere.threadId);
      const sent = await raw("POST", `/api/groups/${room.id}/messages`, { text, sendId: sid("s4self-1") });
      // the engine member has the turn written (held before it says anything); the busy member's turn is queued under the same line
      await expect.poll(() => existsSync(file("self-stop.waiting")), { timeout: 30_000 }).toBe(true);
      await expect.poll(() => roomTables(room.id).requests, { timeout: 30_000 }).toEqual(expect.arrayContaining(["room_turn:queued", "room_turn:running"]));
      const held = roomTables(room.id).requests;
      writeFileSync(file("self-stop"), "");
      const stopRows = (notes: string[]) => notes.filter(note => note === "Stopped by you" || note === CLOSE_LINE);
      for (let waited = 0; waited < 15_000 && !stopRows((await afterLine(room.threadId, text)).notes).length; waited += 200) await sleep(200);
      // the engine member's row has ended (the fold ran) before the server stops
      await expect.poll(() => roomTables(room.id).requests.filter(row => row === "room_turn:running").length, { timeout: 15_000 }).toBe(0);
      const live = stopRows((await afterLine(room.threadId, text)).notes);
      const closing = fixture.child, closingLog = fixture.info.logPath;
      closing.kill("SIGTERM");
      rmSync(file("hold-on"), { force: true });
      const result = await restartAndRead(room, text, closing, closingLog, 1);
      const after = roomTables(room.id);
      console.warn(`[ROOM-CELL] ${text}: ${JSON.stringify({ status: sent.status, held, live, ...result, after })}`);
      // setup reached: the sibling was still queued when the server stopped (the boot settle has a row to end under this line)
      expect({ status: sent.status < 300, closingQueued: result.tables?.requests.filter(row => row === "room_turn:queued").length }, JSON.stringify({ held, ...result, after }))
        .toEqual({ status: true, closingQueued: 1 });
      // the behaviour: the engine's stop row live, and it stays the line's one stop row after the restart; nothing re-run, owed or left open
      expect({ live, ownerLines: result.ownerLines, replies: result.repliesBy, stopRows: stopRows(result.notes), owed: after.owed, open: after.requests.filter(row => /:(queued|running)$/.test(row)) }, JSON.stringify({ held, live, ...result, after }))
        .toEqual({ live: ["Stopped by you"], ownerLines: 1, replies: [], stopRows: ["Stopped by you"], owed: 0, open: [] });
    } finally { for (const name of ["hold-on", "self-stop", "self-stop.waiting"]) rmSync(file(name), { force: true }); }
  }, 240_000);

  it("ROOM-STOP-AFTER-CLAIM-RESTART: an owner Stop after the member claimed its turn, then a graceful restart: the Stop row is the line's only row, nothing owed", async () => {
    const bot = await newBot("Room stop claimed live");
    const room = await newRoom("Room stop claimed live", [bot]);
    await warm(room, "stopclaimedlive");
    for (const name of ["claimed-waiting", "claimed-release"]) rmSync(file(name), { force: true });
    writeFileSync(file("arm-claimed"), room.threadId);
    const text = "the room question the owner stops after its member claimed the turn";
    try {
      const sent = await raw("POST", `/api/groups/${room.id}/messages`, { text, sendId: sid("stopclaimedlive-1") });
      await expect.poll(() => existsSync(file("claimed-waiting")), { timeout: 30_000 }).toBe(true);
      const held = roomTables(room.id).requests;
      const stopped = await raw("POST", `/api/groups/${room.id}/interrupt`, { threadId: room.threadId });
      writeFileSync(file("claimed-release"), "");
      const closing = fixture.child, closingLog = fixture.info.logPath;
      await expect.poll(() => fixtureLines(closingLog).includes("[fixture] the claimed member setup goes on"), { timeout: 30_000 }).toBe(true);
      await expect.poll(() => roomTables(room.id).requests.some(row => /:(queued|running)$/.test(row)), { timeout: 30_000 }).toBe(false);
      await sleep(3_000);
      const live = (await afterLine(room.threadId, text)).notes;
      closing.kill("SIGTERM");
      const result = await restartAndRead(room, text, closing, closingLog, 1);
      const after = roomTables(room.id);
      console.warn(`[ROOM-CELL] ${text}: ${JSON.stringify({ status: sent.status, held, stopped: stopped.status, live, ...result, after })}`);
      expect({ status: sent.status < 300, held: held.at(-1), stopped: stopped.status, live, ownerLines: result.ownerLines, replies: result.repliesBy, notes: result.notes, owed: after.owed }, JSON.stringify({ held, live, ...result, after }))
        .toEqual({ status: true, held: "room_turn:running", stopped: 200, live: ["Stopped by you"], ownerLines: 1, replies: [], notes: ["Stopped by you"], owed: 0 });
    } finally { for (const name of ["arm-claimed", "claimed-waiting", "claimed-release"]) rmSync(file(name), { force: true }); }
  }, 240_000);

  // fd-roomscope1-ARB E3 (MAIN-RULING :17336; ARB Fable 1 = Astra 4, N1; FABLE :17361): a stamped line refused live before any member turn (the
  // member's engine is gone: "<member>'s model is unavailable", a row that does not clear the debt itself) ended while the server lived; the
  // round's .finally takes the stamp back, so a later plain restart writes no stop line under it. Mutant M-c (no take-back).
  it("ROOM-REFUSAL-RESTART: a room line refused live (the member's model is unavailable), then a graceful restart: the refusal row is its only end, no stop line, nothing owed", async () => {
    const bot = await newBot("Refused member"), REFUSED = "Refused member's model is unavailable";
    const room = await newRoom("Room refusal restart", [bot]);
    await warm(room, "refusal");
    // the engine the member used is removed while no server runs (its record still names it)
    let closing = fixture.child;
    closing.kill("SIGTERM");
    for (let waited = 0; waited < 20_000 && !exited(closing); waited += 50) await sleep(50);
    const botsFile = join(fixture.info.dataDir, "bots.json");
    const bots = JSON.parse(readFileSync(botsFile, "utf8")) as Array<{ id: string; modelSelection?: { instanceId: string; model: string } }>;
    for (const record of bots) if (record.id === bot.id) record.modelSelection = { instanceId: "removed-engine", model: "late-1" };
    writeFileSync(botsFile, JSON.stringify(bots));
    await fixture.restart();
    await login();
    const text = "the room question its member cannot answer";
    const sent = await raw("POST", `/api/groups/${room.id}/messages`, { text, sendId: sid("refusal-1") });
    await expect.poll(async () => (await afterLine(room.threadId, text)).notes.filter(note => note.endsWith(REFUSED)).length, { timeout: 30_000 }).toBeGreaterThan(0);
    await sleep(2_000);
    closing = fixture.child;
    const closingLog = fixture.info.logPath;
    closing.kill("SIGTERM");
    const result = await restartAndRead(room, text, closing, closingLog, 0);
    const after = roomTables(room.id);
    console.warn(`[ROOM-CELL] ${text}: ${JSON.stringify({ status: sent.status, ...result, after })}`);
    expect({ status: sent.status < 300, ownerLines: result.ownerLines, replies: result.repliesBy, refused: result.notes.some(note => note.endsWith(REFUSED)),
      closeLines: result.notes.filter(note => note === CLOSE_LINE).length, owed: after.owed }, JSON.stringify({ ...result, after }))
      .toEqual({ status: true, ownerLines: 1, replies: [], refused: true, closeLines: 0, owed: 0 });
  }, 240_000);

  // MAIN-RULING :17057 (a)+(b) (fd-closeerror4): the close line's append meets a real SQLITE_BUSY (a second connection holds BEGIN IMMEDIATE
  // across it), so the close wrote no row for the thread; the owner still ends with exactly ONE terminal row and the member never runs
  it("ROOM-STOP-BUSY: a room line in member setup whose close line meets a held write lock still ends with exactly one terminal row (the close line), and is never run", async () => {
    const bot = await newBot("Room stop busy");
    const room = await newRoom("Room stop busy", [bot]);
    await warm(room, "stopbusy");
    const cell = await setupAtClose(room, "the room question whose close line meets a busy write", "stopbusy-1", "SIGTERM", ["busy-close"]);
    // fd-roomclose3-ARB (MAIN-RULING :17268) (fd-closeerror4 superseded for rooms): the close writes no room line, so there is no close line for the lock to meet;
    // the next start's stop line is still the one terminal row
    expect(cell.forced.includes("[fixture] the close line met the held lock"), cell._).toBe(false);
    expectOneCloseLine(cell);
  }, 240_000);

  // Cloud Astra roomrestart1 finding 1: two tagged active members and an archived one, killed in setup after the archive notice landed
  it("ROOM-RESTART-A1-TWO-TAGGED: a line tagging two active members and an archived one, killed in setup: the next start writes the close line once and runs neither member", async () => {
    const atlas = await newBot("Aatlas"), quill = await newBot("Aquill"), gone = await newBot("Agone");
    const room = await newRoom("Room two tagged", [atlas, quill, gone]);
    await warm(room, "twotagged");
    await api("PATCH", `/api/bots/${gone.id}`, { hidden: true });
    const cell = await setupAtClose(room, "@Agone @Aatlas and @Aquill take this", "twotagged-1", "SIGKILL");
    expectOneCloseLine(cell);
    expect(cell.closingOwed, cell._).toBe(1);
  }, 240_000);

  // Cloud Astra roomrestart1 finding 2: a goal turn leaves the owner's fan-out owed; the next start must not hand the goal text to anyone
  // F1 (Cloud roomclose1 FABLE 1): the goal card carries a goal line's end, so the line owes no close line beside the card's restart row
  it("ROOM-RESTART-A2-GOAL: a goal-mode line killed while its coordinator's turn is at the engine: the next start ends it on the goal card (no close line) and starts no coordinator turn", async () => {
    const lead = await newBot("Goalkill lead", COORD);
    const room = await newRoom("Room goal kill", [lead]);
    await api("PATCH", `/api/groups/${room.id}`, { channelProject: { goal: "Ship the plan" } });
    const created = await api("POST", `/api/groups/${room.id}/project/goals`, { title: "Kill plan", description: "Write the kill plan.", criteria: ["PLAN.md exists"], planFirst: false });
    await api("PATCH", `/api/groups/${room.id}/project/goals/${created.goal.id}`, { expectedRevision: created.goal.revision, action: "start" });
    await expect.poll(async () => (await lines(room.threadId)).filter(message => message.role === "bot" && message.kind === "text" && message.text === REPLY).length, { timeout: 60_000 }).toBeGreaterThan(0);
    await sleep(3_000);
    rmSync(file("coordhold-waiting"), { force: true });
    writeFileSync(file("coordhold-on"), "");
    const text = "the goal room question killed at the coordinator";
    try {
      const sent = await raw("POST", `/api/groups/${room.id}/messages`, { text, sendId: sid("goalkill-1"), mode: "goal" });
      await expect.poll(() => existsSync(file("coordhold-waiting")), { timeout: 30_000 }).toBe(true);
      const closing = fixture.child, closingLog = fixture.info.logPath;
      closing.kill("SIGKILL");
      for (let waited = 0; waited < 20_000 && !exited(closing); waited += 50) await sleep(50);
      rmSync(file("coordhold-on"), { force: true });
      const before = coordTurns(room.threadId);
      const result = await restartAndRead(room, text, closing, closingLog, 1);
      const after = roomTables(room.id), turns = coordTurns(room.threadId) - before;
      const rows = (() => { const database = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true }); try { return database.prepare("SELECT verb, state, mode, id=root_id AS isRoot, source_message_id AS source, result_message_id AS result FROM room_requests r WHERE group_id=? ORDER BY created_at").all(room.id); } finally { database.close(); } })();
      console.warn(`[ROOM-CELL] ${text}: ${JSON.stringify({ status: sent.status, ...result, after, turns, rows })}`);
      expect({ status: sent.status < 300, ownerLines: result.ownerLines, closingOwed: result.tables?.owed, closeLines: result.notes.filter(note => note === CLOSE_LINE).length, goalEnded: result.notes.filter(note => note.startsWith("Goal failed: Murage restarted")).length, interrupted: result.notes.filter(note => note === "Goalkill lead was interrupted by a restart. Ask again if you still need it.").length, coordinatorTurns: turns, owed: after.owed }, JSON.stringify({ ...result, after, turns }))
        // fd-roomclose3-ARB (MAIN-RULING :17268) W8: the goal card is the goal line's one row; its fan-out debt is never stamped (owed 1 at the close, never a line).
        // fd-roomscope1-ARB E2 (MAIN-RULING :17336): the coordinator's turn is no owner line, so base recovery says it was interrupted ("a goal killed at the coordinator shows
        // Goal failed plus interrupted by a restart", SAME-ON-BASE)
        .toEqual({ status: true, ownerLines: 1, closingOwed: 1, closeLines: 0, goalEnded: 1, interrupted: 1, coordinatorTurns: 0, owed: 0 });
    } finally { rmSync(file("coordhold-on"), { force: true }); }
  }, 240_000);

  // fd-roomscope1-ARB E2 (MAIN-RULING :17336; ARB Astra 6/7, N4; FABLE :17361): turns that are no owner line's member turn keep the base restart
  // row. A routine running in the room and a member turn running at the member's project desk (no owner line above either) when the server
  // is hard-killed: the next start writes "<member> was interrupted by a restart" once for each, in its own thread, and no stop line.
  // Rows are seeded running while no server runs (the shape a hard kill leaves), then two starts. Mutant M-e (interrupted loop off).
  it("ROOM-RESTART-N4-ROUTINE-DESK: a routine running in the room and a member turn running at its project desk at a hard kill: one interrupted row each, no stop line", async () => {
    const lead = await newBot("Deskkill lead", COORD);
    const room = await newRoom("Room desk kill", [lead]);
    await api("PATCH", `/api/groups/${room.id}`, { channelProject: { goal: "Ship the desk plan" } });
    // a card the lead runs gives the lead its project desk (the dispatcher makes it), as project-goal-context-api does
    const card = (await api("POST", `/api/groups/${room.id}/board/cards`, { clientId: `deskkill-${room.id}`.slice(0, 60), title: "Desk plan", description: "Write the desk plan.", assigneeBotId: lead.id, writes: false })).card as { id: string; revision: number };
    await api("PATCH", `/api/groups/${room.id}/board/cards/${card.id}`, { expectedRevision: card.revision, action: "start" });
    const deskOf = async () => ((await api("GET", "/api/bots?messages=0")).bots as Array<{ id: string; tasks?: Array<{ threadId: string; channelProjectDesk?: { groupId: string } }> }>)
      .find(bot => bot.id === lead.id)?.tasks?.find(task => task.channelProjectDesk?.groupId === room.id)?.threadId;
    await expect.poll(deskOf, { timeout: 60_000 }).toBeTruthy();
    const desk = await deskOf();
    // the card's own run ends before the kill (its row is a card row, never in this pass or the interrupted query)
    await sleep(5_000);
    const closing = fixture.child;
    closing.kill("SIGKILL");
    for (let waited = 0; waited < 20_000 && !exited(closing); waited += 50) await sleep(50);
    const seeds = [{ id: `seed-n4-routine-${room.id}`.slice(0, 60), verb: "routine", thread: room.threadId }, { id: `seed-n4-desk-${room.id}`.slice(0, 60), verb: "room_turn", thread: desk! }];
    const database = new DatabaseSync(join(fixture.info.dataDir, "messages.db"));
    try {
      const template = database.prepare("SELECT * FROM room_requests WHERE group_id=? ORDER BY created_at DESC LIMIT 1").get(room.id) as Record<string, any>;
      const columns = Object.keys(template);
      for (const seed of seeds) {
        const row: Record<string, any> = { ...template, id: seed.id, root_id: seed.id, parent_id: null, verb: seed.verb, state: "running", from_kind: "murage", from_bot_id: null, to_bot_id: lead.id,
          root_thread_id: room.threadId, target_thread_id: seed.thread, work_item_id: null, mode: null, admission_key: `${seed.verb}:${seed.id}`, dispatched_at: Date.now(), finished_at: null,
          result_message_id: null, outcome_note: null, refusal: null, source_message_id: null, created_at: Date.now() };
        database.prepare(`INSERT INTO room_requests(${columns.join(",")}) VALUES(${columns.map(() => "?").join(",")})`).run(...columns.map(name => row[name] ?? null));
      }
    } finally { database.close(); }
    const count = () => {
      const read = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true });
      try {
        const interrupted = (thread: string, id: string) => (read.prepare("SELECT count(*) AS n FROM messages WHERE thread_id=? AND json LIKE ? AND json LIKE ?").get(thread, "%Deskkill lead was interrupted by a restart%", `%${id}%`) as { n: number }).n;
        return { routine: interrupted(room.threadId, seeds[0]!.id), desk: interrupted(desk!, seeds[1]!.id),
          closeLines: (read.prepare("SELECT count(*) AS n FROM messages WHERE thread_id IN (?, ?) AND json LIKE ?").get(room.threadId, desk!, `%${CLOSE_LINE}%`) as { n: number }).n,
          states: read.prepare(`SELECT verb, state FROM room_requests WHERE id IN (?, ?) ORDER BY verb`).all(seeds[0]!.id, seeds[1]!.id) };
      } finally { read.close(); }
    };
    await fixture.restart();
    await login();
    await sleep(3_000);
    const first = count();
    await fixture.restart();
    await login();
    await sleep(3_000);
    const second = count();
    console.warn(`[ROOM-CELL] n4 routine desk: ${JSON.stringify({ desk, first, second })}`);
    expect({ routine: first.routine, desk: first.desk, closeLines: first.closeLines, routineAfter2nd: second.routine, deskAfter2nd: second.desk, closeLinesAfter2nd: second.closeLines }, JSON.stringify({ first, second }))
      .toEqual({ routine: 1, desk: 1, closeLines: 0, routineAfter2nd: 1, deskAfter2nd: 1, closeLinesAfter2nd: 0 });
  }, 240_000);

  // Cloud Astra roomrestart1 finding 3: the default responder changed before the restart never runs for an earlier note. F1 (Cloud roomclose1):
  // the note asked no member, so it owes nothing and the next start writes no close line under it
  it("ROOM-RESTART-A3-NOTE-POLICY: an untagged note in a mentions-only room, a tagged line answered after it, the default responder set to a member, then a restart: no close line, the new default responder never runs", async () => {
    const atlas = await newBot("Natlas"), quill = await newBot("Nquill");
    const room = (await api("POST", "/api/groups", { name: "Room mentions note", memberIds: [atlas.id, quill.id], setup: { bulletin: "", defaultResponder: { kind: "mentions" } } })).group as { id: string; threadId: string };
    const note = "a note for the record";
    await api("POST", `/api/groups/${room.id}/messages`, { text: note, sendId: sid("note-1") });
    const tagged = "@Nquill check this";
    await api("POST", `/api/groups/${room.id}/messages`, { text: tagged, sendId: sid("note-2") });
    await expect.poll(async () => (await afterLine(room.threadId, tagged)).repliesBy, { timeout: 60_000 }).toEqual([quill.id]);
    await sleep(1_500);
    await api("PATCH", `/api/groups/${room.id}`, { defaultResponder: { kind: "member", botId: atlas.id } });
    const before = roomTables(room.id).requests.length;
    const closing = fixture.child, closingLog = fixture.info.logPath;
    closing.kill("SIGTERM");
    const result = await restartAndRead(room, note, closing, closingLog, 2);
    const after = roomTables(room.id);
    console.warn(`[ROOM-CELL] ${note}: ${JSON.stringify({ ...result, after })}`);
    expect({ closingOwed: result.tables?.owed, replies: result.repliesBy, closeLines: result.notes.filter(row => row === CLOSE_LINE).length, roomTurns: after.requests.slice(before).filter(row => row.startsWith("room_turn:")).length, owed: after.owed }, JSON.stringify({ ...result, after }))
      // fd-roomclose6-ARB S1 (MAIN-RULING :17483): the note asks no member, so settleOwnerLine (cause unanswered) retires its debt live with no
      // line: 0 at the close (was 1 left for the start to clear); still no close line
      .toEqual({ closingOwed: 0, replies: [quill.id], closeLines: 0, roomTurns: 0, owed: 0 });
  }, 240_000);

  // Cloud Astra roomrestart1 finding 4: an untagged line in a bot-to-bot channel goes to its last speaker; killed in that member's setup
  it("ROOM-RESTART-A4-DM-LAST-SPEAKER: in a bot-to-bot channel Datlas spoke last; an untagged line killed in Datlas's setup: the next start writes the close line once and runs no one", async () => {
    const atlas = await newBot("Datlas"), quill = await newBot("Dquill");
    writeFileSync(file("arm-dm"), "");
    const room = (await api("POST", "/api/groups", { name: "Restart last speaker", memberIds: [quill.id, atlas.id] })).group as { id: string; threadId: string; dm?: boolean };
    rmSync(file("arm-dm"), { force: true });
    expect(room.dm).toBe(true);
    const early = "@Datlas an earlier question";
    await api("POST", `/api/groups/${room.id}/messages`, { text: early, sendId: sid("speaker-early") });
    await expect.poll(async () => (await afterLine(room.threadId, early)).repliesBy, { timeout: 60_000 }).toEqual([atlas.id]);
    await sleep(1_500);
    const cell = await setupAtClose(room, "What do you think now?", "speaker-1", "SIGKILL");
    expectOneCloseLine(cell);
    expect(cell.closingOwed, cell._).toBe(1);
  }, 240_000);

  // F1 (Cloud roomclose1 FABLE 1 / ASTRA 2, MAIN-RULING :17204): two untagged notes in a mentions-only room asked no member, so neither owes a
  // line: an ordinary graceful restart with nothing running writes no close line under either
  it("ROOM-RESTART-A5-TWO-NOTES: two untagged notes in a mentions-only room, then a graceful restart: no close line, no member runs, owed 0", async () => {
    const atlas = await newBot("Tatlas"), quill = await newBot("Tquill");
    const room = (await api("POST", "/api/groups", { name: "Room two notes", memberIds: [atlas.id, quill.id], setup: { bulletin: "", defaultResponder: { kind: "mentions" } } })).group as { id: string; threadId: string };
    const first = "a first note for the record", second = "a second note for the record";
    await api("POST", `/api/groups/${room.id}/messages`, { text: first, sendId: sid("twonotes-1") });
    await api("POST", `/api/groups/${room.id}/messages`, { text: second, sendId: sid("twonotes-2") });
    await sleep(1_500);
    const before = roomTables(room.id).requests.length;
    const closing = fixture.child, closingLog = fixture.info.logPath;
    closing.kill("SIGTERM");
    const result = await restartAndRead(room, second, closing, closingLog, 0);
    const after = roomTables(room.id);
    console.warn(`[ROOM-CELL] ${second}: ${JSON.stringify({ ...result, after })}`);
    expect({ closingOwed: result.tables?.owed, replies: result.repliesBy, closeLines: result.notes.filter(row => row === CLOSE_LINE).length, roomTurns: after.requests.slice(before).filter(row => row.startsWith("room_turn:")).length, owed: after.owed }, JSON.stringify({ ...result, after }))
      // fd-roomclose6-ARB S1 (MAIN-RULING :17483): a note asks no member, so settleOwnerLine (cause unanswered) retires its debt live with no
      // line: 0 at the close (was 2 left for the start to clear); still no line and nothing run
      .toEqual({ closingOwed: 0, replies: [], closeLines: 0, roomTurns: 0, owed: 0 });
  }, 240_000);

  // ASTRA r11 precheck pass 3: a note stays owed while a later tagged line's member is in setup at the close; the close line written after
  // that later line is the later line's end, not the note's: the next start still gives the note its own close line
  // F1: the note itself asked no member and owes nothing; the one close line under it is the tagged line's
  it("ROOM-RESTART-A6-NOTE-THEN-CLOSE: a note, then a tagged line in setup at the close: one close line in all (the tagged line's), owed 0", async () => {
    const atlas = await newBot("Satlas"), quill = await newBot("Squill");
    const room = (await api("POST", "/api/groups", { name: "Room note then close", memberIds: [atlas.id, quill.id], setup: { bulletin: "", defaultResponder: { kind: "mentions" } } })).group as { id: string; threadId: string };
    const note = "a note left owed before the close";
    await api("POST", `/api/groups/${room.id}/messages`, { text: note, sendId: sid("a6-note") });
    await sleep(1_500);
    const cell = await setupAtClose(room, "@Squill take this at the close", "a6-1", "SIGTERM");
    const after = await afterLine(room.threadId, note);
    expect({ closingOwed: cell.closingOwed, replies: after.repliesBy, closeLines: after.notes.filter(row => row === CLOSE_LINE).length, roomTurns: cell.roomTurns, owed: cell.owed }, JSON.stringify({ after, cell: cell._ }))
      // fd-roomclose6-ARB S1 (MAIN-RULING :17483): the note's debt left live (cause unanswered); the tagged line's stamped one at the close; one
      // stop line, the tagged line's
      .toEqual({ closingOwed: 1, replies: [], closeLines: 1, roomTurns: 0, owed: 0 });
  }, 240_000);

  // ASTRA r13 precheck High 0 (F1, MAIN-RULING :17204): whether a line owes a close line is decided in the root's own commit. The server is
  // hard-killed right after the owner's line committed (before any later write): a line that asked no member still owes nothing at the next
  // start, and a line that asked one still gets its close line once. One row per site of "asks nobody" (SITES.md) plus the owed control.
  /** The owner's line sent with `arm` set on its thread (the server is hard-killed there), then what the next start leaves under it. */
  const killedAt = async (room: { id: string; threadId: string }, arm: string, text: string, sendId: string, body: Record<string, unknown> = {}) => {
    rmSync(file("killed"), { force: true });
    writeFileSync(file(`arm-${arm}`), room.threadId);
    const before = roomTables(room.id).requests.length;
    const closing = fixture.child, closingLog = fixture.info.logPath;
    try { await raw("POST", `/api/groups/${room.id}/messages`, { text, sendId: sid(sendId), ...body }); } catch { /* the server died under the request */ }
    for (let waited = 0; waited < 20_000 && !exited(closing); waited += 50) await sleep(50);
    const killed = existsSync(file("killed")) ? readFileSync(file("killed"), "utf8") : "";
    rmSync(file(`arm-${arm}`), { force: true });
    const result = await restartAndRead(room, text, closing, closingLog, 0);
    const after = roomTables(room.id);
    console.warn(`[ROOM-CELL] ${text}: ${JSON.stringify({ killed, ...result, after })}`);
    return { killed, result, after, roomTurns: after.requests.slice(before).filter(row => row.startsWith("room_turn:")).length };
  };
  const killedAfterRoot: Array<{ row: string; text: string; owes: 0 | 1; room: () => Promise<{ id: string; threadId: string }> }> = [
    // fd-roomclose6-ARB S5 (MAIN-RULING :17483 "port EXACTLY"): the stamp is born in the line's commit, before routing knows who is asked, so a
    // kill in that commit's wake leaves one stop line under every non-goal line, a note included (was 0 under fd-roomclose3 B; flagged to MAIN)
    { row: "MENTIONS-NOTE", text: "a note in a mentions-only room killed as it landed", owes: 1, room: async () => {
      const atlas = await newBot("Katlas"), quill = await newBot("Kquill");
      return (await api("POST", "/api/groups", { name: "Room kill note", memberIds: [atlas.id, quill.id], setup: { bulletin: "", defaultResponder: { kind: "mentions" } } })).group;
    } },
    { row: "NO-ACTIVE-MEMBER", text: "a line in a room whose only member is archived killed as it landed", owes: 1, room: async () => {
      const gone = await newBot("Kgone");
      const room = await newRoom("Room kill archived", [gone]);
      await api("PATCH", `/api/bots/${gone.id}`, { hidden: true });
      return room;
    } },
    // fd-roomclose6-ARB S5 witness (closes fd-roomclose3 GAP-CHECK parked): a kill right after the root's commit leaves the tagged line its one
    // stop line (0 on base: the stamp came after the commit). Mutant M13 (stamp after routing) turns it RED.
    { row: "TAGGED-OWED", text: "@Ktagged a tagged line killed as it landed", owes: 1, room: async () => {
      const tagged = await newBot("Ktagged"), other = await newBot("Kother");
      return (await api("POST", "/api/groups", { name: "Room kill tagged", memberIds: [tagged.id, other.id], setup: { bulletin: "", defaultResponder: { kind: "mentions" } } })).group;
    } },
  ];
  for (const site of killedAfterRoot) {
    it(`ROOM-KILL-AFTER-ROOT ${site.row}: the server hard-killed right after the owner's line committed: ${site.owes ? "the next start writes its close line once" : "the line asked no member, so the next start writes no close line"} and runs no member`, async () => {
      const room = await site.room();
      const cell = await killedAt(room, "kill-after-root", site.text, `killroot-${site.row}`);
      expect({ killed: cell.killed, ownerLines: cell.result.ownerLines, closingOwed: cell.result.tables?.owed, closeLines: cell.result.notes.filter(note => note === CLOSE_LINE).length, replies: cell.result.repliesBy, roomTurns: cell.roomTurns, owed: cell.after.owed }, JSON.stringify(cell))
        .toEqual({ killed: "after-root", ownerLines: 1, closingOwed: 1, closeLines: site.owes, replies: [], roomTurns: 0, owed: 0 });
    }, 240_000);
  }

  // ASTRA r13 precheck High 0, goal site: the goal card and the line's debt leave in one commit; killed the moment the card is durable, the
  // owner reads exactly one terminal row (the card's restart row), never the card's row and a close line both
  it("ROOM-KILL-AFTER-GOAL-CARD: a goal-mode line hard-killed the moment its goal card committed: the next start leaves exactly one terminal row, the card's, and starts no coordinator turn", async () => {
    const lead = await newBot("Goalcard lead", COORD);
    const room = await newRoom("Room goal card kill", [lead]);
    await api("PATCH", `/api/groups/${room.id}`, { channelProject: { goal: "Ship the card" } });
    const created = await api("POST", `/api/groups/${room.id}/project/goals`, { title: "Card plan", description: "Write the card plan.", criteria: ["CARD.md exists"], planFirst: false });
    await api("PATCH", `/api/groups/${room.id}/project/goals/${created.goal.id}`, { expectedRevision: created.goal.revision, action: "start" });
    await expect.poll(async () => (await lines(room.threadId)).filter(message => message.role === "bot" && message.kind === "text" && message.text === REPLY).length, { timeout: 60_000 }).toBeGreaterThan(0);
    await sleep(3_000);
    const before = coordTurns(room.threadId);
    const cell = await killedAt(room, "kill-after-goal-card", "the goal room question killed at its card", "goalcard-1", { mode: "goal" });
    const turns = coordTurns(room.threadId) - before;
    const ends = cell.result.notes.filter(note => note === CLOSE_LINE || note.startsWith("Goal failed: Murage restarted"));
    expect({ killed: cell.killed, ownerLines: cell.result.ownerLines, ends, coordinatorTurns: turns, owed: cell.after.owed }, JSON.stringify({ cell, ends, turns }))
      .toEqual({ killed: "after-goal-card", ownerLines: 1, ends: ["Goal failed: Murage restarted before this goal finished."], coordinatorTurns: 0, owed: 0 });
  }, 240_000);

  // ASTRA r13 precheck High 0b (F3, MAIN-RULING :17204): two owner lines in one thread, each genuinely owed (its member turn queued, the member
  // busy in another room) when the server stops: each line gets its own close line, tagged with its own request, and neither member turn runs
  it("ROOM-QUEUED-TWO-LINES: two room lines in one thread whose member turns are both still queued when the server stops: the next start writes one close line for each line and runs neither", async () => {
    const bot = await newBot("Two queued", HELD);
    const room = await newRoom("Room two queued", [bot]), elsewhere = await newRoom("Room two queued elsewhere", [bot]);
    await warm(room, "twoqueued");
    rmSync(file("hold-waiting"), { force: true });
    writeFileSync(file("hold-on"), "");
    try {
      await api("POST", `/api/groups/${elsewhere.id}/messages`, { text: "the member's question elsewhere (two queued)", sendId: sid("twoqueued-elsewhere") });
      await expect.poll(() => existsSync(file("hold-waiting")) && readFileSync(file("hold-waiting"), "utf8"), { timeout: 30_000 }).toBe(elsewhere.threadId);
      const first = "the first room question still queued at the stop", second = "the second room question still queued at the stop";
      await api("POST", `/api/groups/${room.id}/messages`, { text: first, sendId: sid("twoqueued-1") });
      await expect.poll(() => roomTables(room.id).requests.filter(row => row === "room_turn:queued").length, { timeout: 30_000 }).toBe(1);
      await api("POST", `/api/groups/${room.id}/messages`, { text: second, sendId: sid("twoqueued-2") });
      await expect.poll(() => roomTables(room.id).requests.filter(row => row === "room_turn:queued").length, { timeout: 30_000 }).toBe(2);
      const closing = fixture.child, closingLog = fixture.info.logPath;
      closing.kill("SIGTERM");
      rmSync(file("hold-on"), { force: true });
      const result = await restartAndRead(room, first, closing, closingLog, 1);
      const read = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true });
      let rows: any[];
      try { rows = (read.prepare("SELECT json FROM messages WHERE thread_id=? ORDER BY rowid").all(room.threadId) as Array<{ json: string }>).map(row => JSON.parse(row.json)); }
      finally { read.close(); }
      const requestOf = (text: string) => rows.find(row => row.role === "user" && row.text === text)?.requestId;
      const stops = rows.filter(row => row.kind === "activity" && row.tool?.name === CLOSE_LINE).map(row => String(row.requestId ?? ""));
      const after = roomTables(room.id);
      console.warn(`[ROOM-CELL] ${first}: ${JSON.stringify({ ...result, stops, after })}`);
      expect({ closingQueued: result.tables?.requests.filter(row => row === "room_turn:queued").length, replies: result.repliesBy.length, stopsPerLine: [first, second].map(text => stops.filter(id => id && id === requestOf(text)).length), closeLines: stops.length, queued: after.requests.filter(row => row.startsWith("room_turn:queued") || row.startsWith("room_turn:running")).length }, JSON.stringify({ ...result, stops, after }))
        .toEqual({ closingQueued: 2, replies: 0, stopsPerLine: [1, 1], closeLines: 2, queued: 0 });
    } finally { rmSync(file("hold-on"), { force: true }); }
  }, 240_000);

  // FABLE/ASTRA :17120/:17121 HIGH-1: a send that already ended before any room turn with a Murage row of its own (its member could not
  // answer; no member could answer) still owes its fan-out; the next start, even after a plain close, must not add the close line under it.
  // F1 (MAIN-RULING :17204): a line whose only addressee is archived asks no member, so it owes nothing already at the close (owedAtClose 0)
  const endedBeforeTurn: Array<{ row: string; ended: string; owedAtClose: 0 | 1; trigger: (room: { id: string; threadId: string }, members: Array<{ id: string }>) => Promise<string> }> = [
    // the failure notice is the line's end and clears its stamped debt in the same commit (owed 0 at the close)
    { row: "SETUP-FAILURE", ended: " could not answer: ", owedAtClose: 0, trigger: async (room) => {
      writeFileSync(file("setupfail"), room.threadId);
      const text = "the room question whose member setup fails";
      await api("POST", `/api/groups/${room.id}/messages`, { text, sendId: sid("endedsetup-1") });
      return text;
    } },
    // fd-roomclose3-ARB (MAIN-RULING :17268) A: the archived-only line is never stamped; its debt is still there at the close (1) and is cleared with no line
    // fd-roomclose6-ARB S1 (MAIN-RULING :17483): its notice is its end and settleOwnerLine (cause unanswered) retires the debt live: 0 at the close
    { row: "NO-RESPONDER", ended: " is archived and can't respond", owedAtClose: 0, trigger: async (room, members) => {
      await api("PATCH", `/api/bots/${members[0]!.id}`, { hidden: true });
      const text = "the room question for an archived default member";
      await api("POST", `/api/groups/${room.id}/messages`, { text, sendId: sid("endedarch-1") });
      return text;
    } },
  ];
  for (const cell of endedBeforeTurn) it(`ROOM-ENDED-BEFORE-TURN-${cell.row}: a room line that already ended with its own Murage row before any room turn keeps that row as its only end after a restart`, async () => {
    const atlas = await newBot(`Ended ${cell.row.toLowerCase()} a`), quill = await newBot(`Ended ${cell.row.toLowerCase()} q`);
    const room = await newRoom(`Room ended ${cell.row.toLowerCase()}`, [atlas, quill]);
    await warm(room, `ended${cell.row.toLowerCase()}`);
    try {
      const text = await cell.trigger(room, [atlas, quill]);
      await expect.poll(async () => (await afterLine(room.threadId, text)).notes.filter(note => note.includes(cell.ended)).length, { timeout: 30_000 }).toBe(1);
      await sleep(1_500);
      const closing = fixture.child, closingLog = fixture.info.logPath;
      closing.kill("SIGTERM");
      const result = await restartAndRead(room, text, closing, closingLog, 0);
      const after = roomTables(room.id);
      console.warn(`[ROOM-CELL] ${text}: ${JSON.stringify({ ...result, after })}`);
      expect({ closingOwed: result.tables?.owed, ownerLines: result.ownerLines, replies: result.repliesBy, ended: result.notes.filter(note => note.includes(cell.ended)).length, closeLines: result.notes.filter(note => note === CLOSE_LINE).length, owed: after.owed }, JSON.stringify({ ...result, after }))
        .toEqual({ closingOwed: cell.owedAtClose, ownerLines: 1, replies: [], ended: 1, closeLines: 0, owed: 0 });
    } finally { rmSync(file("setupfail"), { force: true }); }
  }, 240_000);

  // FABLE/ASTRA :17120/:17121 HIGH-2: a QUEUED member turn (its own room_turn row, the line's fan-out already cleared) in setup as the close
  // begins: the owner still reads exactly one end for it, the close line, or (ASTRA r11 precheck pass 1) where that close line met a held
  // lock, the next start's "interrupted by a restart" line
  /** A room line queued behind its member's held turn in another room, its queued turn held in setup as the server closes (SIGTERM). */
  const queuedSetupAtClose = async (tag: string, arms: string[]) => {
    const bot = await newBot(`Queued ${tag}`, HELD);
    const room = await newRoom(`Room queued ${tag}`, [bot]), elsewhere = await newRoom(`Room queued ${tag} elsewhere`, [bot]);
    await warm(room, `queued${tag}`);
    rmSync(file("hold-waiting"), { force: true });
    rmSync(file("setup-waiting"), { force: true });
    writeFileSync(file("hold-on"), "");
    try {
      // the member is busy in another room (its turn held at the engine), so the arbiter queues its turn for this room's line
      await api("POST", `/api/groups/${elsewhere.id}/messages`, { text: "the member's question elsewhere", sendId: sid(`queued${tag}-elsewhere`) });
      await expect.poll(() => existsSync(file("hold-waiting")) && readFileSync(file("hold-waiting"), "utf8"), { timeout: 30_000 }).toBe(elsewhere.threadId);
      const text = `the room question queued behind the member's turn elsewhere (${tag})`;
      const sent = await raw("POST", `/api/groups/${room.id}/messages`, { text, sendId: sid(`queued${tag}-1`) });
      await expect.poll(() => roomTables(room.id).requests.filter(row => row === "room_turn:queued").length, { timeout: 30_000 }).toBe(1);
      writeFileSync(file("arm-setup"), room.threadId);
      rmSync(file("hold-on"), { force: true });
      await expect.poll(() => existsSync(file("setup-waiting")), { timeout: 30_000 }).toBe(true);
      for (const name of arms) writeFileSync(file(`arm-${name}`), room.threadId);
      const closing = fixture.child, closingLog = fixture.info.logPath;
      closing.kill("SIGTERM");
      const result = await restartAndRead(room, text, closing, closingLog, 0);
      const after = roomTables(room.id);
      console.warn(`[ROOM-CELL] ${text}: ${JSON.stringify({ status: sent.status, body: sent.body, ...result, after })}`);
      const ends = [...result.repliesBy.map(() => "reply"), ...result.notes.filter(note => note === CLOSE_LINE || note.startsWith("error:") || note.includes(" could not answer") || note.includes("interrupted by a restart") || note.includes("stopped before finishing"))];
      return { seen: { status: sent.status < 300, held: result.forced.includes("[fixture] the held member setup goes on after the close began"), ownerLines: result.ownerLines, ends }, forced: result.forced, _: JSON.stringify({ ...result, after, ends }) };
    } finally { rmSync(file("hold-on"), { force: true }); rmSync(file("arm-setup"), { force: true }); for (const name of arms) rmSync(file(`arm-${name}`), { force: true }); }
  };
  it("ROOM-QUEUED-SETUP-AT-CLOSE: a room line queued behind its member's turn in another room, whose queued turn is in setup at the close, ends with exactly one row, the close line", async () => {
    const cell = await queuedSetupAtClose("setup", []);
    expect(cell.seen, cell._).toEqual({ status: true, held: true, ownerLines: 1, ends: [CLOSE_LINE] });
  }, 240_000);
  // fd-roomclose3-ARB (MAIN-RULING :17268): the close writes no room line (no lock to meet) and the next start writes no "interrupted" row: one stop line
  it("ROOM-QUEUED-SETUP-BUSY-CLOSE: the same queued setup with the busy-close arm set ends with exactly one row, the next start's stop line", async () => {
    const cell = await queuedSetupAtClose("busy", ["busy-close"]);
    expect({ ...cell.seen, met: cell.forced.includes("[fixture] the close line met the held lock") }, cell._)
      .toEqual({ status: true, held: true, ownerLines: 1, ends: [CLOSE_LINE], met: false });
  }, 240_000);

  // ASTRA :17184 High 1 (MAIN-RULING :17057 (b)): a member turn still QUEUED (its own room_turn row, never dispatched) when the server stops is
  // not started by the next start's room queue: it is ended, and its owner line reads exactly one close line
  it("ROOM-QUEUED-RESTART: a room line whose member turn is still queued (the member busy in another room) when the server stops: the next start runs no member turn and writes exactly one close line", async () => {
    const bot = await newBot("Queued restart", HELD);
    const room = await newRoom("Room queued restart", [bot]), elsewhere = await newRoom("Room queued restart elsewhere", [bot]);
    await warm(room, "queuedrestart");
    rmSync(file("hold-waiting"), { force: true });
    writeFileSync(file("hold-on"), "");
    try {
      await api("POST", `/api/groups/${elsewhere.id}/messages`, { text: "the member's question elsewhere (restart)", sendId: sid("queuedrestart-elsewhere") });
      await expect.poll(() => existsSync(file("hold-waiting")) && readFileSync(file("hold-waiting"), "utf8"), { timeout: 30_000 }).toBe(elsewhere.threadId);
      const text = "the room question still queued when the server stops";
      await api("POST", `/api/groups/${room.id}/messages`, { text, sendId: sid("queuedrestart-1") });
      await expect.poll(() => roomTables(room.id).requests.filter(row => row === "room_turn:queued").length, { timeout: 30_000 }).toBe(1);
      const closing = fixture.child, closingLog = fixture.info.logPath;
      closing.kill("SIGTERM");
      rmSync(file("hold-on"), { force: true });
      // a member turn the next start runs replies well inside the wait for one reply
      const result = await restartAndRead(room, text, closing, closingLog, 1);
      const after = roomTables(room.id);
      console.warn(`[ROOM-CELL] ${text}: ${JSON.stringify({ ...result, after })}`);
      expect({ closingQueued: result.tables?.requests.filter(row => row === "room_turn:queued").length, memberTurns: result.repliesBy.length, closeLines: result.notes.filter(note => note === CLOSE_LINE).length, queued: after.requests.filter(row => row.startsWith("room_turn:queued") || row.startsWith("room_turn:running")).length }, JSON.stringify({ ...result, after }))
        .toEqual({ closingQueued: 1, memberTurns: 0, closeLines: 1, queued: 0 });
    } finally { rmSync(file("hold-on"), { force: true }); }
  }, 240_000);

  // ASTRA :17184 High 2: an owed line that already ended with its own failure row, with more rows after it than one boot scan reads: the scan
  // runs out before it reaches the line, and the next start adds no row under it (never a second terminal row)
  it("ROOM-SCAN-EXHAUSTED: an owed room line ended by its member's failure row, then more than 5000 rows: the next start writes no close line", async () => {
    const atlas = await newBot("Exhausted a"), quill = await newBot("Exhausted q");
    const room = await newRoom("Room exhausted", [atlas, quill]);
    await warm(room, "exhausted");
    try {
      writeFileSync(file("setupfail"), room.threadId);
      const text = "the room question whose member setup fails before many rows";
      await api("POST", `/api/groups/${room.id}/messages`, { text, sendId: sid("exhausted-1") });
      await expect.poll(async () => (await afterLine(room.threadId, text)).notes.filter(note => note.includes(" could not answer: ")).length, { timeout: 30_000 }).toBe(1);
      await sleep(1_500);
      const closing = fixture.child;
      closing.kill("SIGTERM");
      for (let waited = 0; waited < 20_000 && !exited(closing); waited += 50) await sleep(50);
      const closedOwed = roomTables(room.id).owed;
      // later room activity, written while no server runs: 5001 member rows after the failure row (copies of the member's warm-up reply)
      const database = new DatabaseSync(join(fixture.info.dataDir, "messages.db"));
      try {
        const columns = (database.prepare("PRAGMA table_info(messages)").all() as Array<{ name: string }>).map(column => column.name);
        const reply = database.prepare("SELECT * FROM messages WHERE thread_id=? AND role='bot' AND kind='text' ORDER BY rowid DESC LIMIT 1").get(room.threadId) as Record<string, any>;
        const top = Number((database.prepare("SELECT MAX(seq) AS n FROM messages WHERE thread_id=?").get(room.threadId) as { n: number | null } | undefined)?.n ?? 0);
        const insert = database.prepare(`INSERT INTO messages(${columns.join(",")}) VALUES(${columns.map(() => "?").join(",")})`);
        database.exec("BEGIN");
        for (let i = 1; i <= 5_001; i++) {
          const id = `pad-${String(i).padStart(5, "0")}`;
          insert.run(...columns.map(name => name === "id" ? id : name === "json" ? JSON.stringify({ ...JSON.parse(reply.json), id }) : name === "seq" ? (columns.includes("seq") && reply.seq !== null ? top + i : null) : reply[name]));
        }
        database.exec("COMMIT");
      } finally { database.close(); }
      await fixture.restart();
      await login();
      await sleep(3_000);
      const read = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true });
      let closeLines: number;
      try { closeLines = (read.prepare("SELECT count(*) AS n FROM messages WHERE thread_id=? AND json LIKE ?").get(room.threadId, `%${CLOSE_LINE}%`) as { n: number }).n; }
      finally { read.close(); }
      const after = roomTables(room.id);
      console.warn(`[ROOM-CELL] ${text}: ${JSON.stringify({ closedOwed, closeLines, after })}`);
      // fd-roomclose3-ARB (no time scan): the failure notice clears the line's stamped debt in its own commit, so nothing is owed at the close
      expect({ closedOwed, closeLines, owed: after.owed }).toEqual({ closedOwed: 0, closeLines: 0, owed: 0 });
    } finally { rmSync(file("setupfail"), { force: true }); }
  }, 240_000);

  // fd-roomscope1-ARB E1 (MAIN-RULING :17336, Sean 12-06 narrow): the boot pass touches only an owner line's queued or running member turns.
  // A wake, an ask and a member parked on a teammate (waiting_bot) under an answered owner line are recovered as v6a: no stop line and
  // the pass never cancels them (N3, N7; mutants M-a any verb, M-f waiting_bot). The queued owner member turn is the control: one stop line.
  // Rows are seeded while no server runs (a copy of the line's own finished member turn), then two starts.
  for (const site of [
    { row: "QUEUED-MEMBER-TURN", verb: "room_turn", state: "queued", fromKind: "owner", lines: 1, cancelled: true },
    { row: "QUEUED-WAKE", verb: "wake", state: "queued", fromKind: "murage", lines: 0, cancelled: false },
    { row: "QUEUED-ASK", verb: "ask", state: "queued", fromKind: "bot", lines: 0, cancelled: false },
    { row: "WAITING-BOT-MEMBER-TURN", verb: "room_turn", state: "waiting_bot", fromKind: "owner", lines: 0, cancelled: false },
  ]) {
    it(`ROOM-SCOPE-NARROW ${site.row}: a ${site.state} ${site.verb} under an answered owner line, then a restart: ${site.lines} stop line(s), the same after a 2nd start`, async () => {
      const atlas = await newBot(`Narrow ${site.row.toLowerCase()}`);
      const room = await newRoom(`Room narrow ${site.row.toLowerCase()}`, [atlas]);
      const tag = `narrow-${site.row.toLowerCase()}`;
      await warm(room, tag);
      const closing = fixture.child;
      closing.kill("SIGTERM");
      for (let waited = 0; waited < 20_000 && !exited(closing); waited += 50) await sleep(50);
      const seeded = `seed-${tag}`;
      const database = new DatabaseSync(join(fixture.info.dataDir, "messages.db"));
      try {
        const turn = database.prepare("SELECT * FROM room_requests WHERE group_id=? AND verb='room_turn' AND state='done' ORDER BY created_at DESC LIMIT 1").get(room.id) as Record<string, any>;
        const columns = Object.keys(turn);
        const row: Record<string, any> = { ...turn, id: seeded, verb: site.verb, state: site.state, from_kind: site.fromKind, from_bot_id: site.fromKind === "bot" ? atlas.id : null,
          admission_key: `${site.verb}:${seeded}`, dispatched_at: null, finished_at: null, result_message_id: null, outcome_note: null, created_at: Date.now() };
        database.prepare(`INSERT INTO room_requests(${columns.join(",")}) VALUES(${columns.map(() => "?").join(",")})`).run(...columns.map(name => row[name]));
      } finally { database.close(); }
      const count = () => {
        const read = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true });
        try {
          const closeLines = (read.prepare("SELECT count(*) AS n FROM messages WHERE thread_id=? AND json LIKE ?").get(room.threadId, `%${CLOSE_LINE}%`) as { n: number }).n;
          const seededRow = read.prepare("SELECT state, outcome_note FROM room_requests WHERE id=?").get(seeded) as { state: string; outcome_note: string | null };
          return { closeLines, seededRow };
        } finally { read.close(); }
      };
      await fixture.restart();
      await login();
      await sleep(3_000);
      const first = count();
      await fixture.restart();
      await login();
      await sleep(3_000);
      const second = count();
      console.warn(`[ROOM-CELL] narrow ${site.row}: ${JSON.stringify({ first, second })}`);
      // the pass cancels with no outcome note; anything else a resumed row meets (its dispatch, its asker's end) is v6a recovery
      const passCancelled = first.seededRow.state === "cancelled" && first.seededRow.outcome_note === null;
      expect({ closeLines: first.closeLines, passCancelled, closeLinesAfter2nd: second.closeLines }, JSON.stringify({ first, second }))
        .toEqual({ closeLines: site.lines, passCancelled: site.cancelled, closeLinesAfter2nd: site.lines });
    }, 240_000);
  }

  // fd-roomscope1-ARB E6 (MAIN-RULING :17336): the line rule counts the rows THIS root's pass ended. Two answered owner lines: the first has a queued
  // member turn (ended: its one stop line); the second's queued member turn already made a child request, so the pass leaves it, and that
  // line gets no stop line (Opus self-review r21 H1: a count shared across roots gave it one).
  it("ROOM-SCOPE-TWO-ROOTS: a root whose queued member turn the pass leaves (it has a child) gets no stop line though an earlier root's pass ended a row", async () => {
    const atlas = await newBot("Two roots");
    const room = await newRoom("Room two roots", [atlas]);
    await warm(room, "two-roots-a");
    await warm(room, "two-roots-b");
    const closing = fixture.child;
    closing.kill("SIGTERM");
    for (let waited = 0; waited < 20_000 && !exited(closing); waited += 50) await sleep(50);
    const database = new DatabaseSync(join(fixture.info.dataDir, "messages.db"));
    let roots: string[];
    try {
      const turns = database.prepare("SELECT * FROM room_requests WHERE group_id=? AND verb='room_turn' AND state='done' ORDER BY created_at").all(room.id) as Array<Record<string, any>>;
      roots = turns.map(turn => String(turn.parent_id));
      const columns = Object.keys(turns[0]!);
      const insert = (row: Record<string, any>) => database.prepare(`INSERT INTO room_requests(${columns.join(",")}) VALUES(${columns.map(() => "?").join(",")})`).run(...columns.map(name => row[name]));
      const seed = (from: Record<string, any>, id: string, extra: Record<string, any> = {}) => insert({ ...from, id, state: "queued", admission_key: `seed:${id}`, dispatched_at: null, finished_at: null, result_message_id: null, outcome_note: null, created_at: Date.now(), ...extra });
      seed(turns[0]!, "seed-two-roots-a");
      seed(turns[1]!, "seed-two-roots-b");
      // the second line's member turn already asked a teammate: its child request
      seed(turns[1]!, "seed-two-roots-b-ask", { verb: "ask", from_kind: "bot", from_bot_id: atlas.id, parent_id: "seed-two-roots-b" });
    } finally { database.close(); }
    await fixture.restart();
    await login();
    await sleep(3_000);
    const read = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true });
    let stopLines: Record<string, number>;
    try { stopLines = Object.fromEntries(roots.map((root, i) => [i ? "b" : "a", (read.prepare("SELECT count(*) AS n FROM messages WHERE thread_id=? AND id=?").get(room.threadId, `restart-stop-${root}`.slice(0, 160)) as { n: number }).n])); }
    finally { read.close(); }
    console.warn(`[ROOM-CELL] two roots: ${JSON.stringify({ roots, stopLines })}`);
    expect(stopLines, JSON.stringify({ roots, stopLines })).toEqual({ a: 1, b: 0 });
  }, 240_000);

  // MAIN-RULING :17393 (2) (E5 upgrade guard REMOVED, as Cloud roomclose5 e017066508; supersedes :17336 N6 "no second line", cost accepted:
  // at most one extra stop line on the first start after an upgrade). An older build's unkeyed close line is the thread's newest row over
  // the queued member turns of TWO owner lines: the guard read that one row as both lines' end and wrote neither its stop line. Each line
  // gets its own one stop line now (beside the old close line), each queued turn is cancelled, and a second start adds none (mutant M-g).
  it("ROOM-UPGRADE-CLOSED-LINE: an older build's unkeyed close line is the thread's newest row over two lines' queued member turns: the next start cancels both and writes each line its one stop line", async () => {
    const atlas = await newBot("Upgrade closed");
    const room = await newRoom("Room upgrade closed", [atlas]);
    await warm(room, "upgrade-closed-a");
    await warm(room, "upgrade-closed-b");
    const closing = fixture.child;
    closing.kill("SIGTERM");
    for (let waited = 0; waited < 20_000 && !exited(closing); waited += 50) await sleep(50);
    const seeded = ["seed-upgrade-closed-a", "seed-upgrade-closed-b"];
    let roots: string[] = [];
    const database = new DatabaseSync(join(fixture.info.dataDir, "messages.db"));
    try {
      const turns = database.prepare("SELECT * FROM room_requests WHERE group_id=? AND verb='room_turn' AND state='done' ORDER BY created_at").all(room.id) as Array<Record<string, any>>;
      roots = turns.map(turn => String(turn.parent_id));
      const requestColumns = Object.keys(turns[0]!);
      turns.forEach((turn, i) => {
        const row: Record<string, any> = { ...turn, id: seeded[i], state: "queued", admission_key: `room_turn:${seeded[i]}`, dispatched_at: null, finished_at: null, result_message_id: null, outcome_note: null, created_at: Date.now() };
        database.prepare(`INSERT INTO room_requests(${requestColumns.join(",")}) VALUES(${requestColumns.map(() => "?").join(",")})`).run(...requestColumns.map(name => row[name]));
      });
      // the older build's close line: a Murage activity row with no restart-stop- id, newest in the thread
      const reply = database.prepare("SELECT * FROM messages WHERE thread_id=? AND role='bot' AND kind='text' ORDER BY rowid DESC LIMIT 1").get(room.threadId) as Record<string, any>;
      const columns = Object.keys(reply);
      const top = Number((database.prepare("SELECT MAX(seq) AS n FROM messages WHERE thread_id=?").get(room.threadId) as { n: number | null } | undefined)?.n ?? 0);
      const id = "legacy-close-upgrade";
      const { text: _text, ...rest } = JSON.parse(reply.json);
      const line: Record<string, any> = { ...reply, id, at: Number(reply.at) + 1_000, role: "bot", kind: "activity", text: null, seq: reply.seq !== null && reply.seq !== undefined ? top + 1 : reply.seq,
        json: JSON.stringify({ ...rest, id, at: Number(reply.at) + 1_000, role: "bot", kind: "activity", tool: { name: CLOSE_LINE, ok: false } }) };
      database.prepare(`INSERT INTO messages(${columns.join(",")}) VALUES(${columns.map(() => "?").join(",")})`).run(...columns.map(name => line[name]));
    } finally { database.close(); }
    const count = () => {
      const read = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true });
      try {
        const closeLines = (read.prepare("SELECT count(*) AS n FROM messages WHERE thread_id=? AND json LIKE ?").get(room.threadId, `%${CLOSE_LINE}%`) as { n: number }).n;
        const stopLines = roots.map(root => (read.prepare("SELECT count(*) AS n FROM messages WHERE thread_id=? AND id=?").get(room.threadId, `restart-stop-${root}`.slice(0, 160)) as { n: number }).n);
        const states = seeded.map(id => (read.prepare("SELECT state FROM room_requests WHERE id=?").get(id) as { state: string }).state);
        return { closeLines, stopLines, states };
      } finally { read.close(); }
    };
    await fixture.restart();
    await login();
    await sleep(3_000);
    const first = count();
    await fixture.restart();
    await login();
    await sleep(3_000);
    const second = count();
    console.warn(`[ROOM-CELL] upgrade closed line: ${JSON.stringify({ roots, first, second })}`);
    expect({ first, second }, JSON.stringify({ roots, first, second }))
      .toEqual({ first: { closeLines: 3, stopLines: [1, 1], states: ["cancelled", "cancelled"] }, second: { closeLines: 3, stopLines: [1, 1], states: ["cancelled", "cancelled"] } });
  }, 240_000);

  // N6 (ASTRA :17366 table, rv-387f2c464e; fd-roomscope1 ruling "goal usage root mode NULL"): a project usage turn as v1.0.20 writes it (a
  // parentless room_turn, mode NULL, no owner line of its own) running at a stop: the narrow pass takes owner_send roots only
  // (stopRoomWorkAtBoot root query), so the first start writes it no stop line and the base interrupted loop ends it unknown. Preservation
  // cell (v6a never wrote a room stop line); mutant M-n (the wide shape: every open room_turn root owed) turns it RED.
  it("ROOM-UPGRADE-USAGE-ROOT: a v1.0.20 project usage turn (parentless, mode NULL) running at a stop gets no stop line at the next start and ends unknown", async () => {
    const atlas = await newBot("Usage root");
    const room = await newRoom("Room usage root", [atlas]);
    await warm(room, "usage-root");
    const closing = fixture.child;
    closing.kill("SIGTERM");
    for (let waited = 0; waited < 20_000 && !exited(closing); waited += 50) await sleep(50);
    const usage = "seed-usage-root";
    const database = new DatabaseSync(join(fixture.info.dataDir, "messages.db"));
    try {
      const turn = database.prepare("SELECT * FROM room_requests WHERE group_id=? AND verb='room_turn' AND state='done' ORDER BY created_at DESC LIMIT 1").get(room.id) as Record<string, any>;
      const columns = Object.keys(turn);
      const row: Record<string, any> = { ...turn, id: usage, root_id: usage, parent_id: null, mode: null, state: "running", admission_key: `usage:${usage}`, dispatched_at: Date.now(), finished_at: null, result_message_id: null, outcome_note: null, created_at: Date.now() };
      database.prepare(`INSERT INTO room_requests(${columns.join(",")}) VALUES(${columns.map(() => "?").join(",")})`).run(...columns.map(name => row[name]));
    } finally { database.close(); }
    await fixture.restart();
    await login();
    await sleep(3_000);
    const read = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true });
    let seen: Record<string, unknown>;
    try {
      seen = {
        closeLines: (read.prepare("SELECT count(*) AS n FROM messages WHERE thread_id=? AND json LIKE ?").get(room.threadId, `%${CLOSE_LINE}%`) as { n: number }).n,
        usage: (read.prepare("SELECT state FROM room_requests WHERE id=?").get(usage) as { state: string }).state,
      };
    } finally { read.close(); }
    console.warn(`[ROOM-CELL] usage root: ${JSON.stringify(seen)}`);
    expect(seen, JSON.stringify(seen)).toEqual({ closeLines: 0, usage: "unknown" });
  }, 240_000);

  // fd-roomscope1-ARB E5 missing-room branch (FABLE :17361, ASTRA :17366 table; index.ts stopRoomWorkAtBoot "a room the registry does not
  // show yet"): a stamped room line in member setup at a hard kill, its room absent from groups.json at the first start: that start ends its
  // rows and writes no line (it cannot), the line stays owed; the room back at the second start gets exactly one stop line; a third adds none
  it("ROOM-MISSING-ROOM-RESTART: a room absent at the first start after a hard kill gets its one stop line at the start it returns, and no second one", async () => {
    const bot = await newBot("Room missing room");
    const room = await newRoom("Room missing room", [bot]);
    await warm(room, "missingroom");
    const groupsFile = join(fixture.info.dataDir, "groups.json");
    let kept = "";
    const count = () => {
      const read = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true });
      try {
        const closeLines = (read.prepare("SELECT count(*) AS n FROM messages WHERE thread_id=? AND json LIKE ?").get(room.threadId, `%${CLOSE_LINE}%`) as { n: number }).n;
        return { closeLines, ...roomTables(room.id) };
      } finally { read.close(); }
    };
    rmSync(file("setup-waiting"), { force: true });
    writeFileSync(file("arm-setup"), room.threadId);
    const text = "the room question whose room is missing at the next start";
    const sent = await raw("POST", `/api/groups/${room.id}/messages`, { text, sendId: sid("missingroom-1") });
    await expect.poll(() => existsSync(file("setup-waiting")), { timeout: 30_000 }).toBe(true);
    let closing = fixture.child;
    closing.kill("SIGKILL");
    for (let waited = 0; waited < 20_000 && !exited(closing); waited += 50) await sleep(50);
    const killed = count();
    // the room's record is gone from groups.json while no server runs (its thread and rows stay in messages.db)
    kept = readFileSync(groupsFile, "utf8");
    writeFileSync(groupsFile, JSON.stringify((JSON.parse(kept) as Array<{ id: string }>).filter(group => group.id !== room.id), null, 2));
    await fixture.restart();
    await login();
    await sleep(3_000);
    const first = count();
    closing = fixture.child;
    closing.kill("SIGTERM");
    for (let waited = 0; waited < 20_000 && !exited(closing); waited += 50) await sleep(50);
    const missingAtFirst = !(JSON.parse(readFileSync(groupsFile, "utf8")) as Array<{ id: string }>).some(group => group.id === room.id);
    writeFileSync(groupsFile, kept);
    await fixture.restart();
    await login();
    await sleep(3_000);
    const second = count();
    closing = fixture.child;
    closing.kill("SIGTERM");
    for (let waited = 0; waited < 20_000 && !exited(closing); waited += 50) await sleep(50);
    await fixture.restart();
    await login();
    await sleep(3_000);
    const third = count();
    console.warn(`[ROOM-CELL] missing room: ${JSON.stringify({ status: sent.status, killed, missingAtFirst, first, second, third })}`);
    expect({ status: sent.status < 300, closingOwed: killed.owed, missingAtFirst, first: [first.closeLines, first.owed], second: [second.closeLines, second.owed], third: third.closeLines,
      roomTurnsLeft: third.requests.filter(row => row === "room_turn:queued" || row === "room_turn:running").length,
      replies: third.requests.filter(row => row === "room_turn:done").length - killed.requests.filter(row => row === "room_turn:done").length }, JSON.stringify({ killed, first, second, third }))
      .toEqual({ status: true, closingOwed: 1, missingAtFirst: true, first: [0, 1], second: [1, 0], third: 1, roomTurnsLeft: 0, replies: 0 });
  }, 240_000);

  // MAIN-RULING :17057 (a) (fd-closeerror4): a thread counts as noted only once its close line COMMITTED. A 1:1 turn at the engine as the
  // close begins, whose close line meets a held write lock: the close's rewrite turns the dying turn's own error row into the close line
  // (an early mark would drop it, and nothing on the next start writes a line for a 1:1 turn), so the owner reads exactly one terminal row
  it("CLOSE-ROW-BUSY-DIRECT: a 1:1 turn at the engine whose close line meets a held write lock still ends with exactly one terminal row, the close line, and no error row", async () => {
    const bot = await newBot("Direct stop busy", HELD);
    rmSync(file("hold-waiting"), { force: true });
    writeFileSync(file("hold-on"), "");
    const text = "the direct question whose close line meets a busy write";
    try {
      const sent = await raw("POST", `/api/bots/${bot.id}/messages`, { text });
      await expect.poll(() => existsSync(file("hold-waiting")), { timeout: 30_000 }).toBe(true);
      writeFileSync(file("arm-busy-close"), bot.threadId);
      const closing = fixture.child, closingLog = fixture.info.logPath;
      closing.kill("SIGTERM");
      for (let waited = 0; waited < 20_000 && !exited(closing); waited += 50) await sleep(50);
      rmSync(file("hold-on"), { force: true });
      const result = await restartAndRead({ id: "", threadId: bot.threadId }, text, closing, closingLog, 0);
      rmSync(file("arm-busy-close"), { force: true });
      const all = (await lines(bot.threadId)).map(message => ({ role: message.role, kind: message.kind, tool: message.tool?.name, text: typeof message.text === "string" ? message.text.slice(0, 80) : undefined }));
      console.warn(`[ROOM-CELL] ${text}: ${JSON.stringify({ status: sent.status, ...result, all })}`);
      const ended = result.notes.filter(note => note === CLOSE_LINE || note.startsWith("error:") || note.includes("interrupted by a restart"));
      expect({ status: sent.status < 300, met: result.forced.includes("[fixture] the close line met the held lock"), ownerLines: result.ownerLines, ended }, JSON.stringify({ ...result, all }))
        .toEqual({ status: true, met: true, ownerLines: 1, ended: [CLOSE_LINE] });
    } finally { rmSync(file("hold-on"), { force: true }); rmSync(file("arm-busy-close"), { force: true }); }
  }, 240_000);

  // fd-roomdrop4 item 3: the flag-off queue's drain starts a waiting send in the task it was sent to, not in the room's active task
  it("ROOM-FALLBACK-TASK-RESTART: with the room queue flag off, a send queued in task A while the room works there lands in task A after the restart, though task B is the active task when it drains: line and one stop line in A, no reply, nothing in B", async () => {
    writeFileSync(file("rooms-queue-off"), "");
    try {
      await fixture.restart();
      await login();
      const bot = await newBot("Fallback task member", HELD);
      const room = await newRoom("Room fallback task", [bot]);
      // two tasks of the room: B is made first, A is the active task the owner sends in
      const taskB = (await api("POST", `/api/groups/${room.id}/tasks`, { title: "Task B" })).task.threadId as string;
      const created = await api("POST", `/api/groups/${room.id}/tasks`, { title: "Task A" });
      const taskA = created.task.threadId as string;
      expect({ distinct: taskB !== taskA, active: created.group.threadId }).toEqual({ distinct: true, active: taskA });
      rmSync(file("hold-waiting"), { force: true });
      writeFileSync(file("hold-on"), "");
      await api("POST", `/api/groups/${room.id}/messages`, { text: "the held question in task A", sendId: sid("task-held"), threadId: taskA });
      await expect.poll(() => existsSync(file("hold-waiting")) && readFileSync(file("hold-waiting"), "utf8"), { timeout: 30_000 }).toBe(taskA);
      const text = "the question queued in task A";
      const queued = await raw("POST", `/api/groups/${room.id}/messages`, { text, sendId: sid("task-queued"), threadId: taskA });
      expect({ status: queued.status, queued: queued.body?.queued }, JSON.stringify(queued.body)).toEqual({ status: 202, queued: true });
      const closing = fixture.child, closingLog = fixture.info.logPath;
      closing.kill("SIGTERM");
      for (let waited = 0; waited < 20_000 && !exited(closing); waited += 50) await sleep(50);
      rmSync(file("hold-on"), { force: true });
      // B is the active task when the next server drains the waiting send
      writeFileSync(file("arm-switch"), `${room.id} ${taskB}`);
      const inA = await restartAndRead({ id: room.id, threadId: taskA }, text, closing, closingLog, 1);
      const inB = await afterLine(taskB, text);
      const switched = fixtureLines(fixture.info.logPath).includes("[fixture] the room switched tasks before the next server drained it");
      console.warn(`[ROOM-CELL] ${text}: ${JSON.stringify({ inA, inB, switched })}`);
      // fd-roomclose3-ARB W10 (MAIN-RULING :17268/:17320): the waiting send lands with its stop line and never runs
      expect({ exited: inA.exited, switched, linesA: inA.ownerLines, repliesA: inA.repliesBy, closeLinesA: inA.notes.filter(note => note === CLOSE_LINE).length, linesB: inB.ownerLines, repliesB: inB.repliesBy }, JSON.stringify({ inA, inB }))
        .toEqual({ exited: true, switched: true, linesA: 1, repliesA: [], closeLinesA: 1, linesB: 0, repliesB: [] });
    } finally {
      rmSync(file("hold-on"), { force: true });
      rmSync(file("arm-switch"), { force: true });
      rmSync(file("rooms-queue-off"), { force: true });
      await fixture.restart();
      await login();
    }
  }, 300_000);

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

  // fd-roomclose6-ARB R4 = A5a (S6, ASTRA :17598 "S6 witness missing at project-tables.ts:710"): the owner Stops a line while its member is
  // in setup (before the claim); the Stop row is the line's outcome and its fan-out debt is retired. A backup taken after that and restored
  // through the real restore must not offer Send again for a line that already ended: 0 chips, no new row, nothing runs. Mutant M6 (the
  // restore fences every childless done send, without the stamp condition) makes a chip.
  it("ROOM-RESTORE-AFTER-STOP (R4/A5a): an owner Stop in member setup, then a backup and its restore: no Send again chip, no new row, nothing runs", async () => {
    const bot = await newBot("Room restore after stop");
    const room = await newRoom("Room restore after stop", [bot]);
    await warm(room, "restorestop");
    rmSync(file("setup-waiting"), { force: true });
    writeFileSync(file("arm-setup"), room.threadId);
    const text = "the room question the owner stops before a backup is restored";
    const before = roomTables(room.id).requests.length;
    const sent = await raw("POST", `/api/groups/${room.id}/messages`, { text, sendId: sid("restorestop-1") });
    await expect.poll(() => existsSync(file("setup-waiting")), { timeout: 30_000 }).toBe(true);
    const stopped = await raw("POST", `/api/groups/${room.id}/interrupt`, { threadId: room.threadId });
    writeFileSync(file("setup-release"), "");
    const closing = fixture.child, closingLog = fixture.info.logPath;
    await expect.poll(() => fixtureLines(closingLog).includes("[fixture] the held member setup goes on with the server live"), { timeout: 30_000 }).toBe(true);
    // the live line's end is read, not awaited as an assertion: a build whose Stop writes no row still reaches the restore below
    for (let waited = 0; waited < 15_000 && (await afterLine(room.threadId, text)).notes.length === 0; waited += 200) await sleep(200);
    await sleep(1_500);
    const live = await afterLine(room.threadId, text);
    closing.kill("SIGTERM");
    const result = await restartAndRead(room, text, closing, closingLog, 1, backupAndRestore);
    rmSync(file("setup-release"), { force: true });
    const after = roomTables(room.id), held = restoreChips(room.id);
    console.warn(`[ROOM-CELL] ${text}: ${JSON.stringify({ status: sent.status, stopped: stopped.status, live, ...result, after, held })}`);
    expect({ status: sent.status < 300, stopped: stopped.status, liveNotes: live.notes, ownerLines: result.ownerLines, replies: result.repliesBy, notes: result.notes,
      chips: held.chips, fenced: held.fenced, roomTurns: after.requests.slice(before).filter(row => row.startsWith("room_turn:")).length }, JSON.stringify({ live, ...result, after, held }))
      .toEqual({ status: true, stopped: 200, liveNotes: ["Stopped by you"], ownerLines: 1, replies: [], notes: ["Stopped by you"], chips: 0, fenced: false, roomTurns: 0 });
  }, 240_000);

  // fd-roomclose6-ARB A5b (S6, M10): a line tagging an archived member and an active one is hard-killed in the active member's setup (its
  // debt still owed); its fan-out's archive notice is followed by 24 more Murage notices, then the backup is restored through the real
  // restore. The next start finds the owner line behind the 25 notices and makes its one Send again chip; no stop line, nothing runs.
  // Mutant M10 (the newest-20 window back on the boot reader) never reaches the line and makes no chip.
  it("ROOM-RESTORE-25-NOTICES (A5b): a restore-held line followed by 25 archive notices still gets its one Send again chip", async () => {
    const atlas = await newBot("Natlas"), gone = await newBot("Ngone");
    const room = await newRoom("Room restore notices", [atlas, gone]);
    await warm(room, "restorenotices");
    await api("PATCH", `/api/bots/${gone.id}`, { hidden: true });
    writeFileSync(file("arm-notices-after-root"), `${room.threadId} 25`);
    const text = "@Ngone @Natlas the restored line behind many notices";
    const cell = await setupAtClose(room, text, "restorenotices-1", "SIGKILL", [], backupAndRestore);
    rmSync(file("arm-notices-after-root"), { force: true });
    const held = restoreChips(room.id);
    const notes = JSON.parse(cell._).notes as string[];
    console.warn(`[ROOM-CELL] restore 25 notices: ${JSON.stringify({ held, notes })}`);
    expect({ notices: notes.filter(note => note.includes("Ngone is archived")).length, replies: cell.replies, closeLines: cell.closeLines, roomTurns: cell.roomTurns, owed: cell.owed,
      fenced: held.fenced, chips: held.chips }, `${cell._} ${JSON.stringify(held)}`)
      .toEqual({ notices: 25, replies: [], closeLines: 0, roomTurns: 0, owed: 0, fenced: true, chips: 1 });
  }, 240_000);
});
