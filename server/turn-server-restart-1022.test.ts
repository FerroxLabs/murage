// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 1.0.22 (the owner's own Mac, 2026-11-22T02:15Z: "[turn] dispatch preparation failed ... This bot's AI connection is unavailable",
// one second before the next server start): an owner's own turn that is still being prepared when the SERVER PROCESS closes for a
// restart is never failed. Its send goes back to waiting with the line it already has, and the next server runs it: the owner reads
// the reply, never a failure row and never a silence.
// Real server process, real HTTP send route (POST /api/bots/:id/messages), a real SIGTERM (the graceful close the desktop asks for)
// and a real second start on the same data folder. The only fixture hooks send the server its own SIGTERM at a named moment of the
// send (while the turn is being prepared, while the send is still on its way in) and hold one engine's submit so
// that a second message waits in the queue; every hook calls the real method.
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";

const INSTANCE = "srvrestart";
const FENCED = "srvrestartfenced"; // an engine that declares fenced writes: a setup failure before its first write is proven unwritten and is prepared once more
const LATEFENCE = "srvrestartlate"; // the engine hands its turn id back, waits at its write gate, and the memory fence refuses that late write (proven unwritten): the turn is held for its rebuild
const LATEFENCE2 = "srvrestartlateb"; // the same engine for the second late cell, with its own gate (a message a wrong keep leaves waiting must not wait at the next cell's gate)
const HELD = "srvrestartheld"; // the same engine, each submit held while the hold file exists (so a second message waits in the queue)
const STEERHELD = "srvrestartsteer"; // the held engine that also takes a line typed into its running turn (a steer)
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
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const lines = async (threadId: string) => (await api("GET", `/api/threads/${threadId}/messages?limit=200`)).messages as any[];
const replies = async (threadId: string) => (await lines(threadId)).filter(message => message.role === "bot" && message.kind === "text" && message.text === "Hello from late").length;
const file = (name: string) => join(fixture.info.dataDir, `${INSTANCE}-${name}`);
/** How many times the engine was handed a turn of this thread (the fixture engine's own record, kept across the restart). */
const dispatches = (threadId: string) => existsSync(file("dump")) ? readFileSync(file("dump"), "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line)).filter(row => row.threadId === threadId).length : 0;
const login = async () => {
  const proof = await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string };
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
};
const exited = (child: VerificationServer["child"]) => child.exitCode !== null || child.signalCode !== null;
const QUESTION = "the question sent as the server closes";
const UNPROVEN_QUESTION = "a line sent without the app's proof";
const mixedPrompts = (threadId: string): Array<{ owner: boolean; unproven: boolean }> =>
  readFileSync(file("mixed-prompts"), "utf8").trim().split("\n").map(line => JSON.parse(line)).filter(row => row.threadId === threadId)
    .map(({ owner, unproven }) => ({ owner, unproven }));

describe.skipIf(process.platform === "win32")("an owner turn started while the server closes for a restart", () => {
  beforeAll(async () => {
    fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: `
      const fs=await import('node:fs'); const path=await import('node:path');
      const {BUILT_IN_DRIVERS}=await import(${JSON.stringify(pathToFileURL(join(process.cwd(), "server/drivers/builtIn.ts")).href)});
      const {makeLateTerminalDriver}=await import(${JSON.stringify(pathToFileURL(join(process.cwd(), "server/testing/fake-late-terminal-driver.ts")).href)});
      const dir=process.env.MURAGE_DATA_DIR;
      let rebuildCloseThread=null,rebuildCloseWait=0,rebuildDelayOnly=false,cancelKept=false,twoSend='';
      const arm=name=>{const f=path.join(dir,'${INSTANCE}-arm-'+name);if(!fs.existsSync(f))return false;fs.rmSync(f,{force:true});return true;};
      const runs=await import(${JSON.stringify(pathToFileURL(join(process.cwd(), "server/independent-thread-runs.ts")).href)});
      const driver=makeLateTerminalDriver({fencedDefaults:true});
      const create=driver.create.bind(driver);
      driver.create=async input=>{
        const instance=await create(input);
        if(input.environment.FAKE_LATE_FENCED_WRITES==='1'){
          // "rebuilding": the armed turn's submit fails in Murage's own setup before anything is written (the one code the server re-prepares),
          // as the real delete-check start does inside the exec driver's sendTurn; the turn is held for its rebuild and the close lands in that hold
          const submit=instance.adapter.sendTurn.bind(instance.adapter);
          instance.adapter.sendTurn=async turn=>{
            const wait=arm('rebuilding')?40:arm('rebuilding-now')?0:-1;
            if(wait>=0){rebuildCloseThread=turn.threadId;rebuildCloseWait=wait;throw new Error('instance_not_attached');}
            return submit(turn);
          };
        }
        if(!input.environment.HOLD_PREFIX)return instance;
        // the held instance: a submit waits while the hold file exists (none after the cell let it go, so the next server holds nothing)
        const send=instance.adapter.sendTurn.bind(instance.adapter);
        instance.adapter.sendTurn=async turn=>{
          const hold=path.join(dir,input.environment.HOLD_PREFIX+'on');
          if(fs.existsSync(hold)){
            fs.writeFileSync(path.join(dir,input.environment.HOLD_PREFIX+'waiting'),turn.threadId);
            await new Promise(resolve=>{const poll=setInterval(()=>{if(fs.existsSync(hold))return;clearInterval(poll);resolve();},20);});
          }
          const result=await send(turn);
          const owner=turn.text?.includes(${JSON.stringify(QUESTION)})===true,unproven=turn.text?.includes(${JSON.stringify(UNPROVEN_QUESTION)})===true;
          if(owner||unproven)fs.appendFileSync(path.join(dir,'${INSTANCE}-mixed-prompts'),JSON.stringify({threadId:turn.threadId,owner,unproven})+'\\n');
          return result;
        };
        // "steer-sealed": the owner's line typed into the held running turn reaches the engine's steer after its row was marked
        // dispatched; the close begins there and the engine answers only once messages.db is sealed (its engines are gone: refused)
        if(instance.adapter.steer){
          const steer=instance.adapter.steer.bind(instance.adapter);
          instance.adapter.steer=async(threadId,...rest)=>{
            if(!arm('steer-sealed'))return steer(threadId,...rest);
            const before=sendStore.pending(threadId).map(r=>r.status).join(',');
            watchAnswer();
            await close(threadId);
            await atDrain();
            console.warn('[fixture] the steer meets the close drain (rows before the close: '+before+'; sealed: '+db.databaseSealedForShutdown()+')');
            throw new Error('fixture: the engine is gone');
          };
        }
        return instance;
      };
      BUILT_IN_DRIVERS.push(driver);
      const cfgFile=path.join(dir,'config.json');const cfg=JSON.parse(fs.readFileSync(cfgFile,'utf8'));
      const dump=path.join(dir,'${INSTANCE}-dump');
      cfg.computer={...cfg.computer,defaultForNewBots:'off'};
      cfg.instances.${INSTANCE}={driver:'fakeLateTerminal',environment:{FAKE_LATE_PLAIN_SESSION:'1',FAKE_LATE_DUMP:dump}};
      cfg.instances.${FENCED}={driver:'fakeLateTerminal',environment:{FAKE_LATE_PLAIN_SESSION:'1',FAKE_LATE_FENCED_WRITES:'1',FAKE_LATE_DUMP:dump}};
      cfg.instances.${LATEFENCE}={driver:'fakeLateTerminal',environment:{FAKE_LATE_HANDBACK:'1',FAKE_LATE_GATE_EACH:'1',FAKE_LATE_SESSION_GATE:path.join(dir,'${INSTANCE}-gate'),FAKE_LATE_DUMP:dump}};
      cfg.instances.${LATEFENCE2}={driver:'fakeLateTerminal',environment:{FAKE_LATE_HANDBACK:'1',FAKE_LATE_GATE_EACH:'1',FAKE_LATE_SESSION_GATE:path.join(dir,'${INSTANCE}-gateb'),FAKE_LATE_DUMP:dump}};
      cfg.instances.${HELD}={driver:'fakeLateTerminal',environment:{HOLD_PREFIX:'${INSTANCE}-hold-',FAKE_LATE_PLAIN_SESSION:'1',FAKE_LATE_DUMP:dump}};
      cfg.instances.${STEERHELD}={driver:'fakeLateTerminal',environment:{HOLD_PREFIX:'${INSTANCE}-hold-',FAKE_LATE_PLAIN_SESSION:'1',FAKE_LATE_MEMORY_MCP:'1',FAKE_LATE_FENCED_WRITES:'1',FAKE_LATE_STEER:'1',FAKE_LATE_DUMP:dump}};
      fs.writeFileSync(cfgFile,JSON.stringify(cfg));
      // The restart is a real SIGTERM the server sends itself (the graceful close), at one of three moments of the owner's send.
      // Nothing of the send, the turn or the close is replaced: each hook calls the real method.
      const {Store}=await import(${JSON.stringify(pathToFileURL(join(process.cwd(), "server/store.ts")).href)});
      // this listener is registered before the server's own, so when it has run the server's close begins in the same signal delivery
      let signalled=()=>{};
      process.on('SIGTERM',()=>signalled());
      // "latehold" / "latestart": the turn is refused at its late write and held for its rebuild (the real holdForRebuild ran and kept it); the close
      // begins right there ("latehold": the rebuild's start then waits 300 ms, so the close lands while the run is held) or at the rebuild's own start
      // ("latestart": the prepareThread hook below)
      const hold=runs.IndependentThreadRuns.prototype.holdForRebuild;
      runs.IndependentThreadRuns.prototype.holdForRebuild=function(run,...rest){
        const held=hold.call(this,run,...rest);
        if(held&&arm('latehold')){void close(run.threadId);rebuildCloseThread=run.threadId;rebuildCloseWait=300;rebuildDelayOnly=true;}
        else if(held&&arm('latestart')){rebuildCloseThread=run.threadId;rebuildCloseWait=40;}
        return held;
      };
      let exitedNow=false;process.on('exit',()=>{exitedNow=true;});
      // the owner's send is answered (its status line is written): the status and whether messages.db was sealed by then, once per armed send
      const db=await import(${JSON.stringify(pathToFileURL(join(process.cwd(), "server/database.ts")).href)});
      // the close's drain: the closing server's engines are disposed (the real disposeAll), and the close now waits for every send still being
      // answered before it seals messages.db. A start held here goes on at that moment ("drain-late": 2 s later, well inside the shutdown deadline)
      const {ProviderRegistry}=await import(${JSON.stringify(pathToFileURL(join(process.cwd(), "server/harness/registry.ts")).href)});
      let onDisposed=()=>{};const disposed=new Promise(resolve=>{onDisposed=resolve;});
      const disposeAll=ProviderRegistry.prototype.disposeAll;
      ProviderRegistry.prototype.disposeAll=async function(...args){try{return await disposeAll.apply(this,args);}finally{onDisposed();}};
      const atDrain=async()=>{await disposed;if(arm('drain-late'))await new Promise(resolve=>setTimeout(resolve,2000));};
      const http=await import('node:http');
      let answerWatched=false,answered=Promise.resolve(),onAnswered=()=>{};
      const watchAnswer=()=>{answerWatched=true;answered=new Promise(resolve=>{onAnswered=resolve;});};
      const writeHead=http.ServerResponse.prototype.writeHead;
      http.ServerResponse.prototype.writeHead=function(status,...rest){
        // (in the two-send cells every send's answer is logged: both requests are being answered as the server closes)
        if((answerWatched||twoSend)&&this.req?.method==='POST'&&(path=>path.endsWith('/messages')&&(path.startsWith('/api/bots/')||path.startsWith('/api/groups/')))(String(this.req.url).split('?')[0])){answerWatched=false;console.warn('[fixture] the send was answered '+status+' (sealed: '+db.databaseSealedForShutdown()+')');onAnswered();}
        return writeHead.call(this,status,...rest);
      };
      // "room-closing" / "room-sealed": the owner's room send (POST /api/groups/:id/messages, the route call hand-downs take) reaches its route only
      // once the close began ("room-closing": the next macrotask after the close began, before the seal) or once messages.db is sealed ("room-sealed")
      const emitServer=http.Server.prototype.emit;
      http.Server.prototype.emit=function(event,req,...rest){
        const at=event==='request'&&req?.method==='POST'?String(req.url).split('?')[0]:'';
        const moment=at.startsWith('/api/groups/')&&at.endsWith('/messages')?(arm('room-sealed')?'sealed':arm('room-closing')?'closing':''):'';
        if(!moment)return emitServer.call(this,event,req,...rest);
        watchAnswer();
        void (async()=>{
          await close('room');
          if(moment==='sealed')while(!db.databaseSealedForShutdown()&&!exitedNow)await new Promise(resolve=>setTimeout(resolve,5));
          else await new Promise(resolve=>setImmediate(resolve));
          console.warn('[fixture] the room send reaches its route (sealed: '+db.databaseSealedForShutdown()+')');
          emitServer.call(this,event,req,...rest);
        })();
        return true;
      };
      // "relist-close": the relist of the open question runs while the close is under way, after the send's answer was made (the close drain
      // seals messages.db only once this send is answered, so the relist always reads an open database)
      let relistClose=false;
      const messageById=Store.prototype.messageById;
      Store.prototype.messageById=function(...args){
        if(relistClose&&String(new Error('at').stack).includes('relistQuestions')){relistClose=false;console.warn('[fixture] the relist of the open question runs as the server closes (sealed: '+db.databaseSealedForShutdown()+')');}
        // "relist-throws": the relist's read of the open question throws once while messages.db is open (no close at all), after the send committed
        if(fs.existsSync(path.join(dir,'${INSTANCE}-arm-relist-throws'))&&String(new Error('at').stack).includes('relistQuestions')){arm('relist-throws');fs.writeFileSync(path.join(dir,'${INSTANCE}-relist-thrown'),String(db.databaseSealedForShutdown()));throw new Error('fixture: the relist read failed');}
        return messageById.apply(this,args);
      };
      // "keep-throws": the close's write that puts the starting send back to waiting throws (the real queue write is never reached)
      let keepThrows=false;
      const {sendStore}=await import(${JSON.stringify(pathToFileURL(join(process.cwd(), "server/send-store.ts")).href)});
      const queueRow=sendStore.queue.bind(sendStore);
      sendStore.queue=function(...args){
        if(keepThrows&&String(new Error('at').stack).includes('keepStartingOwnerSends')){keepThrows=false;console.warn('[fixture] the keep write throws');throw new Error('fixture: the keep write failed');}
        return queueRow(...args);
      };
      // "admission-throws": the next send's admission read (the real blockedByEarlier) throws once while messages.db is open (no close at all;
      // no log line either: this server's log is the next cell's closing log, so the hook leaves a file instead)
      const blockedByEarlier=sendStore.blockedByEarlier.bind(sendStore);
      sendStore.blockedByEarlier=function(...args){
        if(arm('admission-throws')){fs.writeFileSync(path.join(dir,'${INSTANCE}-admission-thrown'),String(db.databaseSealedForShutdown()));throw new Error('fixture: the admission read failed');}
        return blockedByEarlier(...args);
      };
      // "arriving-repeat": the memory helper reports false at the close's first writer gate (after really halting), so the gate runs again
      let repeatClose=false,releaseRepeat=()=>{};
      const {MemoryWorkerController}=await import(${JSON.stringify(pathToFileURL(join(process.cwd(), "server/memory/worker-controller.ts")).href)});
      const haltHelper=MemoryWorkerController.prototype.haltHelper;
      let halts=0;
      MemoryWorkerController.prototype.haltHelper=async function(...args){
        if(!repeatClose)return haltHelper.apply(this,args);
        if(++halts===1){await haltHelper.apply(this,args);console.warn('[fixture] the first writer gate keeps the lease');return false;}
        repeatClose=false;releaseRepeat();
        // the start goes on now; the gate ends once the send is answered (bounded: a send never answered is the cell's finding, not a hang)
        await Promise.race([answered,new Promise(resolve=>setTimeout(resolve,10_000))]);
        return haltHelper.apply(this,args);
      };
      const close=threadId=>{fs.writeFileSync(path.join(dir,'${INSTANCE}-closed-at'),threadId);const seen=new Promise(resolve=>{signalled=resolve;});process.kill(process.pid,'SIGTERM');return seen;};
      // "prepared": at the moment the turn's thread turns to working: inside the turn's preparation, after its admission
      const setTaskActivity=Store.prototype.setTaskActivity;
      Store.prototype.setTaskActivity=function(botId,threadId,activity,...rest){
        if(activity==='working'&&arm('prepared'))void close(threadId);
        return setTaskActivity.call(this,botId,threadId,activity,...rest);
      };
      // "arriving": while the send is still on its way in, at the thread fill every turn start waits on; the start goes on 40 ms
      // after the close began, when the closing server's engines are gone.
      // (only at a turn start's own wait on the fill: the queued start's bounded wait, or startTurn's; never another reader of the thread)
      const startWaits=()=>{const at=String(new Error('at').stack);return at.includes('runQueuedStart')||at.includes('startTurn');};
      const prepareThread=Store.prototype.prepareThread;
      Store.prototype.prepareThread=async function(threadId,...rest){
        if(!startWaits())return prepareThread.call(this,threadId,...rest);
        // "rebuilding": the same wait of the REBUILD's own start (the refused turn's run is held, phase "rebuilding", until its start takes it over):
        // the close begins there and the start goes on 40 ms later ("rebuilding": the closing server's engines are gone) or in the very same tick
        // ("rebuilding-now": nothing but the server's own rule keeps the rebuild from being admitted there)
        if(rebuildCloseThread===threadId){rebuildCloseThread=null;if(rebuildDelayOnly)rebuildDelayOnly=false;else await close(threadId);if(rebuildCloseWait>0)await new Promise(resolve=>setTimeout(resolve,rebuildCloseWait));}
        else if(arm('arriving')){await close(threadId);await new Promise(resolve=>setTimeout(resolve,40));}
        // "arriving-sealed": the same start goes on only once the closing server has sealed messages.db (the server's own flag, so the refused
        // start meets the sealed database on every run); "arriving-cancelled": the same, and between the close keeping the row and the seal
        // the owner's cancel of that waiting row commits (the real store method)
        // "two-send" / "two-send-keep-throws": the first send's start waits here until the owner's second send on the same thread is
        // recorded ("sending", waiting behind the first in the thread's admission); then the close begins ("two-send-keep-throws": its
        // keep of the first send throws; "two-send": the first send is one the close does not keep) and the first start goes on only
        // once messages.db is sealed, so the second send is decided after the seal
        else if((twoSend=arm('two-send-keep-throws')?'keep':arm('two-send')?'plain':'')){
          fs.writeFileSync(path.join(dir,'${INSTANCE}-two-first-waiting'),threadId);
          while(!sendStore.pending(threadId).some(r=>r.status==='sending'))await new Promise(resolve=>setTimeout(resolve,5));
          // "two-send-stop": the owner presses Stop (the real route, from the test) while the second send waits; the close begins once its row is marked
          if(arm('two-send-stop')){
            fs.writeFileSync(path.join(dir,'${INSTANCE}-two-second-waiting'),threadId);
            while(!sendStore.pending(threadId).some(r=>r.status==='sending'&&r.stopped))await new Promise(resolve=>setTimeout(resolve,5));
            console.warn('[fixture] the owner pressed Stop while the second send waited');
          }
          keepThrows=twoSend==='keep';
          await close(threadId);
          // "after-seal": the first start goes on only once messages.db is sealed, which with the close drain happens only on the deadline's exit
          if(arm('after-seal'))while(!db.databaseSealedForShutdown()&&!exitedNow)await new Promise(resolve=>setTimeout(resolve,5));
          else await atDrain();
          console.warn('[fixture] the first start goes on at the close drain, the second send waiting behind it (sealed: '+db.databaseSealedForShutdown()+')');
        }
        else if(arm('arriving-sealed')||(cancelKept=arm('arriving-cancelled'))){
          relistClose=arm('relist-close');keepThrows=arm('keep-throws');const unanswered=keepThrows;watchAnswer();
          await close(threadId);
          if(cancelKept){const row=sendStore.pending(threadId).find(r=>r.status==='queued');console.warn('[fixture] the kept row was cancelled before the seal: '+Boolean(row&&sendStore.cancel(row.ownerId,row.queueId)));}
          // a send the close kept is answered already: its start goes on after the seal; one still unanswered (its keep threw) holds the drain
          if(unanswered)await atDrain();
          else while(!db.databaseSealedForShutdown()&&!exitedNow)await new Promise(resolve=>setTimeout(resolve,5));
          console.warn('[fixture] the arriving start goes on after the seal: '+db.databaseSealedForShutdown());
        }
        // "arriving-repeat": the same start goes on only once the close's writer gate runs a second time (the memory helper reports it is still
      // running the first time, so the gate keeps the lease and the exit path runs it again, after the seal)
      else if(arm('arriving-repeat')){
        repeatClose=true;watchAnswer();
        await close(threadId);
        await new Promise(resolve=>{releaseRepeat=resolve;});
        console.warn('[fixture] the arriving start goes on at the second writer gate: '+db.databaseSealedForShutdown());
      }
      // "admitting": the same moment with no wait: the start goes on in the very tick the close began, before the closing
        // server's engines are gone, so nothing but the server's own rule keeps it from admitting the turn there
        else if(arm('admitting'))await close(threadId);
        return prepareThread.call(this,threadId,...rest);
      };
    ` });
    await login();
  }, 180_000);
  afterAll(async () => { await fixture?.close(); });

  const newBot = async (name: string, instanceId: string) => {
    const bot = (await api("POST", "/api/bots", { name, modelSelection: { instanceId, model: "late-1" } })).bot as { id: string; threadId: string };
    await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false });
    return bot;
  };
  const idle = (bot: { id: string; threadId: string }) => expect.poll(async () => (await api("GET", `/api/bots/${bot.id}/tasks/${bot.threadId}`)).task?.busy === true, { timeout: 15_000 }).toBe(false);
  /** The closing server ends, the next one starts on the same data folder, and what the owner then reads on the thread. */
  const afterRestart = async (threadId: string, closing: VerificationServer["child"], closingLog: string, sent: { status: number; body: any }, expectedReplies = 2) => {
    for (let waited = 0; waited < 20_000 && !exited(closing); waited += 50) await sleep(50);
    const closedAtThisThread = existsSync(file("closed-at")) && readFileSync(file("closed-at"), "utf8") === threadId;
    const handedBeforeRestart = dispatches(threadId);
    // which of the closing server's keeps took the turn (its own log line), so a cell cannot pass through another cell's path
    const closeLog = existsSync(closingLog) ? readFileSync(closingLog, "utf8") : "";
    const quietAfterHold = closeLog.includes(`[turn] held turn kept at close: no failure card, banner or error for thread ${threadId}`);
    const keptAt = /waits? for the next start \(kept at (\w+)\)/.exec(existsSync(closingLog) ? readFileSync(closingLog, "utf8") : "")?.[1] ?? "none";
    await fixture.restart();
    await login();
    for (let waited = 0; waited < 60_000 && await replies(threadId) < expectedReplies; waited += 200) await sleep(200);
    const after = await lines(threadId);
    // every not-ok activity row written after the owner's line (a failure, a "stopped: Murage closed" line, a "no answer" note)
    const from = after.findIndex(message => message.role === "user" && message.text === QUESTION);
    const failureRows = after.slice(from < 0 ? 0 : from).filter(message => message.role === "bot" && message.kind === "activity" && message.tool?.ok === false).map(message => String(message.tool?.name));
    return {
      exited: exited(closing), closedAtThisThread, keptAt, quietAfterHold, heldAt: /\[turn\] held for rebuild \((\S+)\) on thread/.exec(closeLog)?.[1] ?? "none", handedBeforeRestart, handedAfterRestart: dispatches(threadId),
      ownerLines: after.filter(message => message.role === "user" && message.text === QUESTION).length,
      failureRows,
      replies: after.filter(message => message.role === "bot" && message.kind === "text" && message.text === "Hello from late").length,
      sendAnswer: sent.status === 202 || sent.status === 0 /* the close cut the connection first */ ? "accepted" : `status ${sent.status}: ${JSON.stringify(sent.body)}`,
    };
  };
  /** One answered turn, then the owner's send with the close armed at `moment` (`before` runs on the idle thread right before the send). */
  const sendAsServerCloses = async (name: string, moment: "prepared" | "rebuilding" | "rebuilding-now" | "arriving" | "admitting" | "arriving-sealed" | "arriving-cancelled" | "arriving-repeat", before?: (bot: { id: string; threadId: string }) => void) => {
    const bot = await newBot(name, moment.startsWith("rebuilding") ? FENCED : INSTANCE);
    await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "an earlier question" });
    await expect.poll(() => replies(bot.threadId), { timeout: 60_000 }).toBe(1);
    await idle(bot);
    before?.(bot);
    const closing = fixture.child, closingLog = fixture.info.logPath;
    rmSync(file("closed-at"), { force: true });
    writeFileSync(file(`arm-${moment}`), "");
    const sent = await raw("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: QUESTION }).catch(() => ({ status: 0, body: {} as any }));
    const result = await afterRestart(bot.threadId, closing, closingLog, sent);
    const forced = existsSync(closingLog) ? readFileSync(closingLog, "utf8").split("\n").filter(line => line.includes("[fixture] ")).map(line => line.slice(line.indexOf("[fixture] "))) : [];
    return { ...result, sent: { status: sent.status, queued: sent.body?.queued === true }, forced, closeLog: existsSync(closingLog) ? readFileSync(closingLog, "utf8") : "" };
  };
  // the owner's line is there once, the next server handed it to the engine once and answered it, and nothing not-ok was written
  const KEPT = { heldAt: "none", quietAfterHold: false, exited: true, closedAtThisThread: true, handedBeforeRestart: 1, handedAfterRestart: 2, ownerLines: 1, failureRows: [], replies: 2, sendAnswer: "accepted" };

  const sentAndForced = { sent: { status: 202, queued: true }, forced: [] };
  it("SERVER-RESTART: a turn being prepared when the close begins is kept for the next server and answered there; no stopped or failure row", async () => {
    // SERVER-RESTART:prepared (base 027bb2e2a3: "stopped: Murage closed while this was running", and the turn never runs)
    expect(await sendAsServerCloses("Server restart", "prepared")).toMatchObject({ ...KEPT, keptAt: "close" });
  }, 240_000);

  it("SERVER-RESTART-REBUILDING: a turn held for its rebuild (phase rebuilding, nothing handed to the engine) when the close begins is kept for the next server and answered there; no stopped or failure row", async () => {
    // SERVER-RESTART:rebuilding (base bf7afba786: "stopped: Murage closed while this was running", and the turn never runs)
    expect(await sendAsServerCloses("Server restart rebuilding", "rebuilding")).toMatchObject({ ...KEPT, heldAt: "setup", quietAfterHold: true, keptAt: "close" });
  }, 240_000);

  it("SERVER-RESTART-REBUILDING-ADMITTING: the rebuild of a held turn reaches its start in the tick the close began: the closing server does not admit it; the next server answers it once", async () => {
    // SERVER-RESTART:rebuilding-now (without startsKeptAtClose the closing server admits the rebuild: the kept line runs twice, or a refusal card is written)
    expect(await sendAsServerCloses("Server restart rebuilding now", "rebuilding-now")).toMatchObject({ ...KEPT, heldAt: "setup", quietAfterHold: true, keptAt: "close" });
  }, 240_000);

  it("SERVER-RESTART-LATE: a send that reaches its start after the closing server's engines are gone waits in the queue and is answered by the next server", async () => {
    // SERVER-RESTART:arriving (base 027bb2e2a3: the send is answered 409 "This bot's AI connection is unavailable", the logged line)
    expect(await sendAsServerCloses("Server restart late", "arriving")).toMatchObject({ ...KEPT, keptAt: "send", sent: { status: 202, queued: true } });
  }, 240_000);

  /** A cell's outcome without the closing server's whole log (kept for the order checks). */
  const outcome = ({ closeLog, ...rest }: Awaited<ReturnType<typeof sendAsServerCloses>>) => rest;
  it("SERVER-RESTART-LATE-SEALED: the same send, its start going on only after the closing server sealed messages.db: the owner gets 202 queued and the next server answers it once", async () => {
    // SERVER-RESTART:arriving-sealed (v6a 667b31e785 and public 1.0.24 0b2ac81e51, INHERITED: the kept row was read again after the seal,
    // DATABASE_SHUTDOWN, 503 notRecorded for a message the next server answers). Arbiter fd-stopexact8: the 202 is made at the keep.
    expect(outcome(await sendAsServerCloses("Server restart late sealed", "arriving-sealed"))).toEqual({ ...KEPT, keptAt: "send", ...sentAndForced, forced: ["[fixture] the send was answered 202 (sealed: false)", "[fixture] the arriving start goes on after the seal: true"] });
  }, 240_000);

  it("SERVER-RESTART-LATE-SEALED-ORDER: the kept send's 202 queued is written before the close seals messages.db (the 'sealed' close step)", async () => {
    // arbiter fd-stopexact8 item 9: the kept answer is logged before "sealed" (v6a: the answer is computed after the seal, 503)
    const result = await sendAsServerCloses("Server restart late sealed order", "arriving-sealed");
    const at = (needle: string) => result.closeLog.indexOf(needle);
    const order = { answered: at("[fixture] the send was answered 202") >= 0, keptLine: at("waits for the next start (kept at send)") >= 0, sealedStep: at("event=server-shutdown step=sealed") >= 0,
      keptBeforeAnswer: at("waits for the next start (kept at send)") < at("[fixture] the send was answered 202"), answerBeforeSealed: at("[fixture] the send was answered 202") < at("event=server-shutdown step=sealed") };
    expect(order, JSON.stringify(outcome(result))).toEqual({ answered: true, keptLine: true, sealedStep: true, keptBeforeAnswer: true, answerBeforeSealed: true });
  }, 240_000);

  it("SERVER-RESTART-LATE-REPEAT-CLOSE: the close's writer gate runs twice (the first keeps the lease) while the send waits at its start: 202 queued, one handoff, one reply", async () => {
    // arbiter fd-stopexact8 item 9 REPEAT-CLOSE (438d066ff9: the second gate's re-read dropped the kept row; v6a: the answer read after the seal, 503)
    expect(outcome(await sendAsServerCloses("Server restart late repeat close", "arriving-repeat"))).toEqual({ ...KEPT, keptAt: "send", ...sentAndForced, forced: ["[fixture] the send was answered 202 (sealed: false)", "[fixture] the first writer gate keeps the lease", "[fixture] the arriving start goes on at the second writer gate: true"] });
  }, 240_000);

  it("SERVER-RESTART-LATE-KEEP-THROWS: the close's write putting the starting send back to waiting throws: the send is answered as failed (never 202 queued) and nothing runs it", async () => {
    // arbiter fd-stopexact8 item 7: a keep whose queue write throws is reported failed and not run (guards kept() made before the queue write)
    const result = await sendAsServerCloses("Server restart late keep throws", "arriving-sealed", () => writeFileSync(file("arm-keep-throws"), ""));
    expect({ failed: result.sent.status >= 400, queued: result.sent.queued, keptAt: result.keptAt, forced: result.forced.slice(0, 1), exited: result.exited, handedAfterRestart: result.handedAfterRestart, replies: result.replies }, JSON.stringify(outcome(result)))
      .toEqual({ failed: true, queued: false, keptAt: "none", forced: ["[fixture] the keep write throws"], exited: true, handedAfterRestart: 1, replies: 1 });
  }, 240_000);

  it("SERVER-RESTART-LATE-SEALED-QUESTION: the same send to a bot with an open multiple-choice question it does not answer: the committed 202 queued stands (no relist of the question after the seal turns it into a 500)", async () => {
    // v6a / 1.0.24 (INHERITED): 503 notRecorded for a kept send the next server still runs. 1.0.25 q1025-cut5: the close drain seals messages.db
    // only once this send (its relist included) is answered, so the relist reads an open database and the receipt is wired before the seal.
    // SERVER-RESTART:arriving-sealed-question (963b6f72f1: routeDecisionQuestion's relistQuestions read messages.db after the seal and threw DATABASE_SHUTDOWN: 500, and a retry without a sendId ran the message twice)
    const openQuestion = (bot: { id: string; threadId: string }) => {
      const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"));
      try {
        db.exec("PRAGMA busy_timeout=10000");
        db.prepare("INSERT INTO approval_records(id,source_kind,thread_id,request_key,request_id,bot_id,actor_kind,actor_via,level,why,evidence,registration_hash,deny_rev,input_hash,action_hash,chat_message_id,state,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)")
          .run("question-open-1", "engine", bot.threadId, "question-key-1", "question-request-1", bot.id, "owner", "owner-typed", "unlimited", "question", JSON.stringify({ action: { question: "Which colour?", options: ["Red", "Blue"] } }), "h", "[]", "i", "a", "question-message-1", "open", Date.now());
      } finally { db.close(); }
      writeFileSync(file("arm-relist-close"), "");
    };
    expect(outcome(await sendAsServerCloses("Server restart late sealed question", "arriving-sealed", openQuestion))).toEqual({ ...KEPT, keptAt: "send", ...sentAndForced, forced: ["[fixture] the relist of the open question runs as the server closes (sealed: false)", "[fixture] the send was answered 202 (sealed: false)", "[fixture] the arriving start goes on after the seal: true"] });
  }, 240_000);

  it("SERVER-RESTART-LATE-SEALED-CANCELLED: the owner's cancel of the kept row commits after the keep, before the seal: the send keeps its 202 queued, the cancel commits, and the next server does not run it", async () => {
    // arbiter fd-stopexact8 item 7: a cancel committing after the keep is the ordinary "202 queued, then cancelled" (the next server runs nothing)
    const result = await sendAsServerCloses("Server restart late sealed cancelled", "arriving-cancelled");
    expect({ queuedAnswer: result.sent.queued, forced: result.forced, keptAt: result.keptAt, exited: result.exited, handedAfterRestart: result.handedAfterRestart, replies: result.replies }, JSON.stringify(result))
      .toEqual({ queuedAnswer: true, forced: ["[fixture] the kept row was cancelled before the seal: true", "[fixture] the send was answered 202 (sealed: false)", "[fixture] the arriving start goes on after the seal: true"], keptAt: "send", exited: true, handedAfterRestart: 1, replies: 1 });
  }, 240_000);

  /** 1.0.25 S-e (arbiter fd-stopexact10): the owner sends twice on one thread; the first send's start runs past the seal, so the second
   * (recorded "sending", never marked dispatched) is decided after messages.db is sealed. `first` is the first send's body extra. */
  const twoSendsAsServerCloses = async (name: string, moment: "two-send" | "two-send-keep-throws", first: Record<string, unknown>, stop = false) => {
    const bot = await newBot(name, INSTANCE);
    await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "an earlier question" });
    await expect.poll(() => replies(bot.threadId), { timeout: 60_000 }).toBe(1);
    await idle(bot);
    const closing = fixture.child, closingLog = fixture.info.logPath;
    rmSync(file("closed-at"), { force: true });
    rmSync(file("two-first-waiting"), { force: true });
    rmSync(file("two-second-waiting"), { force: true });
    writeFileSync(file(`arm-${moment}`), "");
    if (stop) writeFileSync(file("arm-two-send-stop"), "");
    const firstSent = raw("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "the first of two sends", ...first }).catch(() => ({ status: 0, body: {} as any }));
    for (let waited = 0; waited < 20_000 && !existsSync(file("two-first-waiting")); waited += 20) await sleep(20);
    const secondSent = raw("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: QUESTION }).catch(() => ({ status: 0, body: {} as any }));
    let stopped: Promise<unknown> = Promise.resolve();
    if (stop) {
      for (let waited = 0; waited < 20_000 && !existsSync(file("two-second-waiting")); waited += 20) await sleep(20);
      stopped = raw("POST", `/api/bots/${bot.id}/interrupt`, { threadId: bot.threadId }).catch(() => undefined);
    }
    const [a, b] = await Promise.all([firstSent, secondSent, stopped]);
    const result = await afterRestart(bot.threadId, closing, closingLog, b);
    const closeLog = existsSync(closingLog) ? readFileSync(closingLog, "utf8") : "";
    const forced = closeLog.split("\n").filter(line => line.includes("[fixture] ")).map(line => line.slice(line.indexOf("[fixture] ")));
    // every send's answer is written before the close's "sealed" step (the close drain), and that step was reached
    const sealedAt = closeLog.indexOf("event=server-shutdown step=sealed"), lastAnswer = closeLog.lastIndexOf("[fixture] the send was answered");
    const answeredBeforeSealed = sealedAt >= 0 && lastAnswer >= 0 && lastAnswer < sealedAt;
    // the first send's own line (written by the closing server's start before the seal), counted once: never a second copy
    const firstRuns = (await lines(bot.threadId)).filter(message => message.role === "user" && message.text === "the first of two sends").length;
    return { ...result, answeredBeforeSealed, first: { status: a.status, queued: a.body?.queued === true, noticeCode: a.body?.noticeCode }, second: { status: b.status, queued: b.body?.queued === true, noticeCode: b.body?.noticeCode }, firstLines: firstRuns, forced };
  };
  const SECOND_SAVED = { status: 202, queued: true, noticeCode: "savedForRestart" };
  it("SERVER-RESTART-TWO-SEND-SEALED: the owner's second send waits behind a first whose keep write throws and whose start runs past the seal: the second is answered 202 queued (saved, runs when Murage is back) and the next server runs it once", async () => {
    // arbiter fd-stopexact10 S-e (ef452ec9cf: the second send's handler meets the sealed messages.db and answers 503 notRecorded, "nothing was
    // sent", though its row is still "sending" and the next start runs it: a new press runs it twice). 1.0.25 q1025-cut5: the first start goes on
    // at the close drain (messages.db open), so the closing engine's refusal of the first (409, no line, never run) is answered before the seal
    const result = await twoSendsAsServerCloses("Server restart two sends sealed", "two-send-keep-throws", {});
    expect({ second: result.second, forced: result.forced.filter(line => !line.startsWith("[fixture] the send was answered")), ownerLines: result.ownerLines, handedAfterRestart: result.handedAfterRestart, replies: result.replies, first: result.first, firstLines: result.firstLines, failureRows: result.failureRows }, JSON.stringify(result))
      .toEqual({ second: SECOND_SAVED, forced: ["[fixture] the keep write throws", "[fixture] the first start goes on at the close drain, the second send waiting behind it (sealed: false)"], ownerLines: 1, handedAfterRestart: 2, replies: 2, first: { status: 409, queued: false, noticeCode: undefined }, firstLines: 0, failureRows: [] });
  }, 240_000);

  it("SERVER-RESTART-DRAIN-LATE: the same two sends, the first start going on 2 s after the close reached its drain: the close seals messages.db only after the second send is answered (202 queued, saved), and the next server runs it once", async () => {
    // 1.0.25 q1025-cut5 (MAIN-RULING :17654, ONE close drain): base 210d955c29 seals while both sends are still being answered; the second is
    // answered only after the seal ("sealed: true", the per-site savedForRestart special case), the close log's "sealed" step before its answer
    writeFileSync(file("arm-drain-late"), "");
    const result = await twoSendsAsServerCloses("Server restart drain late", "two-send-keep-throws", {});
    const answered = result.forced.filter(line => line.startsWith("[fixture] the send was answered")).map(line => line.slice(line.indexOf("(")));
    expect({ second: result.second, answered, answeredBeforeSealed: result.answeredBeforeSealed, ownerLines: result.ownerLines, handedAfterRestart: result.handedAfterRestart, replies: result.replies, first: result.first, firstLines: result.firstLines }, JSON.stringify(result))
      .toEqual({ second: SECOND_SAVED, answered: ["(sealed: false)", "(sealed: false)"], answeredBeforeSealed: true, ownerLines: 1, handedAfterRestart: 2, replies: 2, first: { status: 409, queued: false, noticeCode: undefined }, firstLines: 0 });
  }, 240_000);

  it("SERVER-RESTART-DEADLINE-SEALED: the same two sends, the first start going on only once messages.db is sealed (the shutdown deadline's exit): no answer is ever made from the sealed database (the connections drop), never a 500 or 503", async () => {
    // Astra pre-push (q1025-cut5 0b9dd80f19, index.ts exit path): the deadline's exit runs the writer gate (the seal) with the sends still pending;
    // base 210d955c29 answers after the seal (the per-site savedForRestart special case, "sealed: true")
    writeFileSync(file("arm-after-seal"), "");
    const result = await twoSendsAsServerCloses("Server restart deadline sealed", "two-send-keep-throws", {});
    const answeredAfterSeal = result.forced.filter(line => line.startsWith("[fixture] the send was answered") && line.endsWith("(sealed: true)"));
    expect({ answeredAfterSeal, exited: result.exited, statuses: [result.first.status, result.second.status] }, JSON.stringify(result))
      .toEqual({ answeredAfterSeal: [], exited: true, statuses: [0, 0] });
  }, 240_000);

  it("SERVER-RESTART-TWO-SEND-UNTRACKED: the same two sends, the first a Post in… send the close does not keep (untracked), its start running past the seal: the second is answered 202 queued and the next server runs it once", async () => {
    // arbiter fd-stopexact10 item 3 (the untracked first send: no keep, no write failure needed). ef452ec9cf: 503 notRecorded for the second.
    const result = await twoSendsAsServerCloses("Server restart two sends untracked", "two-send", { postTo: { venueId: "venue-two-send" } });
    expect({ second: result.second, ownerLines: result.ownerLines, handedAfterRestart: result.handedAfterRestart, replies: result.replies, failureRows: result.failureRows }, JSON.stringify(result))
      .toEqual({ second: SECOND_SAVED, ownerLines: 1, handedAfterRestart: 2, replies: 2, failureRows: [] });
  }, 240_000);

  it("SERVER-RESTART-TWO-SEND-STOPPED: the same two sends, the owner pressing Stop while the second waits: the second is decided during the close but keeps today's 503 notRecorded, never the saved 202 (the next start holds a stopped row as a refused chip and never runs it)", async () => {
    // MAIN-RULING q1025-lateseal (B): the S-e condition is !dispatched AND not stopped AND sealed (send-store markStopped; recover refuses it notConfirmed).
    // 6b08086c00: the second send is answered 202 savedForRestart, though the next server never runs it.
    const result = await twoSendsAsServerCloses("Server restart two sends stopped", "two-send-keep-throws", {}, true);
    expect({ second: result.second, forced: result.forced.filter(line => line.startsWith("[fixture] the owner pressed Stop")), ownerLines: result.ownerLines, handedAfterRestart: result.handedAfterRestart }, JSON.stringify(result))
      .toEqual({ second: { status: 503, queued: false, noticeCode: "notRecorded" }, forced: ["[fixture] the owner pressed Stop while the second send waited"], ownerLines: 0, handedAfterRestart: 1 });
  }, 240_000);

  it("SERVER-RESTART-DISPATCHED-SEALED: a send already marked dispatched whose start meets the sealed messages.db keeps today's refusal (503 notRecorded), never the saved 202, and the next server does not run it", async () => {
    // arbiter fd-stopexact10 item 7 DISPATCHED-SEALED: the first (untracked) send of the pair passed markDispatched before the seal; the
    // next start never runs a dispatched row, so "saved, runs when Murage is back" would be false for it
    const result = await twoSendsAsServerCloses("Server restart dispatched sealed", "two-send", { postTo: { venueId: "venue-dispatched" } });
    // 1.0.25 q1025-cut5: its start goes on at the close drain (messages.db open): the closing engine refuses it (409, the refused chip, no line),
    // never the saved 202; the next server hands over only the earlier question and the second send
    expect({ first: result.first, firstLines: result.firstLines, handedAfterRestart: result.handedAfterRestart, replies: result.replies }, JSON.stringify(result))
      .toEqual({ first: { status: 409, queued: false, noticeCode: undefined }, firstLines: 0, handedAfterRestart: 2, replies: 2 });
  }, 240_000);

  it("SERVER-RESTART-UNSEALED-REFUSED: a send whose admission fails before it is marked dispatched while messages.db is still open (no close) keeps today's 503 notRecorded and its refused chip, never the saved 202", async () => {
    // arbiter fd-stopexact10 S-e: the saved 202 holds only once messages.db is sealed (its row then stays "sending" for the next start); with
    // the database open the settle refuses the row, so "runs when Murage is back" would be false
    const bot = await newBot("Admission throws unsealed", INSTANCE);
    await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "an earlier question" });
    await expect.poll(() => replies(bot.threadId), { timeout: 60_000 }).toBe(1);
    await idle(bot);
    rmSync(file("admission-thrown"), { force: true });
    writeFileSync(file("arm-admission-throws"), "");
    const sent = await raw("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "the send whose admission fails" });
    const pending = (await api("GET", `/api/bots/${bot.id}/tasks/${bot.threadId}`)).task;
    const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"));
    let row: unknown;
    try { db.exec("PRAGMA busy_timeout=10000"); row = db.prepare("SELECT status FROM owner_sends WHERE thread_id=? AND text=?").get(bot.threadId, "the send whose admission fails"); } finally { db.close(); }
    const thrownWhileSealed = existsSync(file("admission-thrown")) ? readFileSync(file("admission-thrown"), "utf8") : "hook not reached";
    expect({ thrownWhileSealed, status: sent.status, queued: sent.body?.queued === true, noticeCode: sent.body?.noticeCode, row, busy: pending?.busy === true, replies: await replies(bot.threadId) }, JSON.stringify(sent.body))
      .toEqual({ thrownWhileSealed: "false", status: 503, queued: false, noticeCode: "notRecorded", row: { status: "refused" }, busy: false, replies: 1 });
  }, 120_000);

  /** ASTRA :17802 (MAIN-RULING :17826 (2)): routeDecisionQuestion relisted after the committed send and let the relist's failure overturn its
   * receipt, so the owner saw an error for a message that ran, and pressing Send again delivered it twice. A bot with an open question; its
   * relist's read throws once while messages.db is open (no close); the owner's send is made with `send` (its own send id, or none). */
  const sendWhoseRelistThrows = async (name: string, questionId: string, send: { text: string; sendId?: string }) => {
    const bot = await newBot(name, INSTANCE);
    await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "an earlier question" });
    await expect.poll(() => replies(bot.threadId), { timeout: 60_000 }).toBe(1);
    await idle(bot);
    const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"));
    try {
      db.exec("PRAGMA busy_timeout=10000");
      db.prepare("INSERT INTO approval_records(id,source_kind,thread_id,request_key,request_id,bot_id,actor_kind,actor_via,level,why,evidence,registration_hash,deny_rev,input_hash,action_hash,chat_message_id,state,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)")
        .run(questionId, "engine", bot.threadId, `${questionId}-key`, `${questionId}-request`, bot.id, "owner", "owner-typed", "unlimited", "question", JSON.stringify({ action: { question: "Which colour?", options: ["Red", "Blue"] } }), "h", "[]", "i", "a", `${questionId}-message`, "open", Date.now());
    } finally { db.close(); }
    rmSync(file("relist-thrown"), { force: true });
    writeFileSync(file("arm-relist-throws"), "");
    const sent = await raw("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, ...send });
    await expect.poll(() => replies(bot.threadId), { timeout: 60_000 }).toBe(2);
    await idle(bot);
    return { bot, sent, thrownWhileSealed: existsSync(file("relist-thrown")) ? readFileSync(file("relist-thrown"), "utf8") : "hook not reached" };
  };
  const ownerLinesOf = async (threadId: string, text: string) => (await lines(threadId)).filter(message => message.role === "user" && message.text === text).length;

  it("RELIST-THROWS: the relist of an open question fails after the owner's send committed (no close): the answer carries the committed send, and a retry with the same send id runs nothing again", async () => {
    const send = { text: "the send whose relist fails", sendId: "relist-throws-send-1" };
    const { bot, sent, thrownWhileSealed } = await sendWhoseRelistThrows("Relist throws", "question-relist-1", send);
    const retried = await raw("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, ...send });
    await sleep(1_000);
    await idle(bot);
    expect({ thrownWhileSealed, answered: sent.status < 300, committed: sent.body?.ok === true && sent.body?.message?.text === send.text && sent.body?.message?.sendId === send.sendId,
      retrySameSend: retried.status < 300 && retried.body?.existing === true,
      handed: dispatches(bot.threadId), ownerLines: await ownerLinesOf(bot.threadId, send.text), replies: await replies(bot.threadId) }, JSON.stringify({ sent, retried }))
      .toEqual({ thrownWhileSealed: "false", answered: true, committed: true, retrySameSend: true, handed: 2, ownerLines: 1, replies: 2 });
  }, 120_000);

  it("RELIST-THROWS-NO-SEND-ID: the same failed relist after a send made without a send id: the owner, answered with the committed send, never presses Send again, so the message is delivered once", async () => {
    // the owner's client presses Send again only when the answer is an error; a send without a send id is a NEW send, so a lost receipt is a second delivery
    const send = { text: "the unkeyed send whose relist fails" };
    const { bot, sent, thrownWhileSealed } = await sendWhoseRelistThrows("Relist throws unkeyed", "question-relist-2", send);
    const resent = sent.status >= 300 ? await raw("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, ...send }) : undefined;
    for (let waited = 0; resent && waited < 30_000 && await replies(bot.threadId) < 3; waited += 250) await sleep(250);
    await sleep(1_000);
    await idle(bot);
    expect({ thrownWhileSealed, answered: sent.status < 300, handed: dispatches(bot.threadId), ownerLines: await ownerLinesOf(bot.threadId, send.text), replies: await replies(bot.threadId) }, JSON.stringify({ sent, resent }))
      .toEqual({ thrownWhileSealed: "false", answered: true, handed: 2, ownerLines: 1, replies: 2 });
  }, 120_000);

  it("SERVER-RESTART-STEER-SEALED: the owner's line typed into a running turn, its row marked dispatched before the steer, meets the sealed messages.db at the steer: today's refusal (503 notRecorded) stands, never the saved 202 (the engine may have the words; the next start never runs a dispatched row)", async () => {
    // arbiter fd-stopexact10 item 7, the steer site of the dispatched flag (server/index.ts steer path: markDispatched, then dispatched = true)
    const bot = await newBot("Server restart steer sealed", STEERHELD);
    await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "an earlier question" });
    await expect.poll(() => replies(bot.threadId), { timeout: 60_000 }).toBe(1);
    await idle(bot);
    await holdFirstTurn(bot);
    const closing = fixture.child, closingLog = fixture.info.logPath;
    rmSync(file("closed-at"), { force: true });
    writeFileSync(file("arm-steer-sealed"), "");
    const sent = await raw("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: QUESTION }).catch(() => ({ status: 0, body: {} as any }));
    rmSync(file("hold-on"), { force: true });
    for (let waited = 0; waited < 20_000 && !exited(closing); waited += 50) await sleep(50);
    const forced = existsSync(closingLog) ? readFileSync(closingLog, "utf8").split("\n").filter(line => line.includes("[fixture] ")).map(line => line.slice(line.indexOf("[fixture] "))) : [];
    await fixture.restart();
    await login();
    expect({ status: sent.status, queued: sent.body?.queued === true, noticeCode: sent.body?.noticeCode, forced: forced.filter(line => line.startsWith("[fixture] the steer meets")) }, JSON.stringify({ body: sent.body, forced }))
      .toEqual({ status: 503, queued: false, noticeCode: "notRecorded", forced: ["[fixture] the steer meets the close drain (rows before the close: dispatched; sealed: false)"] });
  }, 240_000);

  /** The owner's room send with the close armed at `moment`: what the closing server answered, and what the next server did with the line. */
  const roomSendAsServerCloses = async (name: string, moment: "room-closing" | "room-sealed") => {
    const bot = await newBot(name, INSTANCE);
    const room = (await api("POST", "/api/groups", { name, memberIds: [bot.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: bot.id } } })).group as { id: string; threadId: string };
    const roomReplies = async () => (await lines(room.threadId)).filter(message => message.role === "bot" && message.kind === "text" && message.text === "Hello from late").length;
    await api("POST", `/api/groups/${room.id}/messages`, { text: "an earlier question", sendId: `${moment}-early` });
    await expect.poll(roomReplies, { timeout: 60_000 }).toBe(1);
    const closing = fixture.child, closingLog = fixture.info.logPath;
    writeFileSync(file(`arm-${moment}`), "");
    const sent = await raw("POST", `/api/groups/${room.id}/messages`, { text: QUESTION, sendId: `${moment}-late` }).catch(() => ({ status: 0, body: {} as any }));
    for (let waited = 0; waited < 20_000 && !exited(closing); waited += 50) await sleep(50);
    const forced = existsSync(closingLog) ? readFileSync(closingLog, "utf8").split("\n").filter(line => line.includes("[fixture] ")).map(line => line.slice(line.indexOf("[fixture] "))) : [];
    await fixture.restart();
    await login();
    // a line the next server runs is answered well inside this bound (the earlier question's reply above took one turn)
    for (let waited = 0; waited < 20_000 && await roomReplies() < 2; waited += 200) await sleep(200);
    const after = await lines(room.threadId);
    return { exited: exited(closing), status: sent.status, queued: sent.body?.queued === true, ownerLines: after.filter(message => message.role === "user" && message.text === QUESTION).length, replies: await roomReplies(), forced };
  };
  it("SERVER-RESTART-ROOM-LATE: the owner's room send reaching its route after the close began, before the seal: the line is committed and answered 202 in the same tick (never 'nothing was sent' for a recorded line)", async () => {
    // The room route has no keep and no answer made after it: startGroupTurn commits the line and the receipt carries it, synchronously.
    // NOT asserted here: whether the next server runs the line. It does not (replies stay 1, observed 90 s): arbiter fd-stopexact8 item 12,
    // "a send arriving after close began, on a thread nothing kept, still starts against the closing engines", parked for MC63 (board OPEN line).
    const result = await roomSendAsServerCloses("Server restart room late", "room-closing");
    expect({ status: result.status, ownerLines: result.ownerLines, forced: result.forced }, JSON.stringify(result))
      .toEqual({ status: 202, ownerLines: 1, forced: ["[fixture] the room send reaches its route (sealed: false)", "[fixture] the send was answered 202 (sealed: false)"] });
  }, 240_000);
  it("SERVER-RESTART-ROOM-LATE-SEALED: the owner's room send reaching its route only after the closing server sealed messages.db: the answer matches the line's fate", async () => {
    // nothing can be recorded after the seal: the send is refused (500 DATABASE_SHUTDOWN, the same sendId retried later is a new attempt) and never run
    const result = await roomSendAsServerCloses("Server restart room late sealed", "room-sealed");
    expect(result).toEqual({ exited: true, status: 500, queued: false, ownerLines: 0, replies: 1, forced: ["[fixture] the room send reaches its route (sealed: true)", "[fixture] the send was answered 500 (sealed: true)"] });
  }, 240_000);

  /** The first turn of this bot is at the engine and held there, so the owner's next message waits in the queue. */
  const holdFirstTurn = async (bot: { id: string; threadId: string }) => {
    rmSync(file("hold-waiting"), { force: true });
    writeFileSync(file("hold-on"), "");
    await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "an earlier question" });
    await expect.poll(() => existsSync(file("hold-waiting")) && readFileSync(file("hold-waiting"), "utf8") === bot.threadId, { timeout: 60_000 }).toBe(true);
  };
  it("SERVER-RESTART-QUEUED: a waiting message started from the queue and still being prepared when the close begins is kept and answered by the next server", async () => {
    const bot = await newBot("Server restart queued", HELD);
    const threadId = bot.threadId;
    // the first turn is at the engine (held), so the owner's next message waits in the queue
    await holdFirstTurn(bot);
    const sent = await raw("POST", `/api/bots/${bot.id}/messages`, { threadId, text: QUESTION });
    expect({ status: sent.status, queued: sent.body?.queued === true }, JSON.stringify(sent.body)).toEqual({ status: 202, queued: true });
    // the first turn is let through and answers; the queue starts the waiting line, and the close lands in that turn's preparation
    const closing = fixture.child, closingLog = fixture.info.logPath;
    rmSync(file("closed-at"), { force: true });
    writeFileSync(file("arm-prepared"), "");
    rmSync(file("hold-on"));
    // SERVER-RESTART:queued (base 027bb2e2a3: "stopped: Murage closed while this was running", and the line never runs)
    expect(await afterRestart(threadId, closing, closingLog, sent)).toEqual({ ...KEPT, keptAt: "close" });
  }, 240_000);

  /** A message accepted as waiting (202 queued) behind a running turn; the queue starts it and the close lands at `moment` of that start, before its turn is admitted. */
  const queuedStartAsServerCloses = async (name: string, moment: "arriving" | "admitting") => {
    const bot = await newBot(name, HELD);
    const threadId = bot.threadId;
    await holdFirstTurn(bot);
    const sent = await raw("POST", `/api/bots/${bot.id}/messages`, { threadId, text: QUESTION });
    expect({ status: sent.status, queued: sent.body?.queued === true }, JSON.stringify(sent.body)).toEqual({ status: 202, queued: true });
    const closing = fixture.child, closingLog = fixture.info.logPath;
    rmSync(file("closed-at"), { force: true });
    writeFileSync(file(`arm-${moment}`), "");
    rmSync(file("hold-on"));
    return afterRestart(threadId, closing, closingLog, sent);
  };

  it("SERVER-RESTART-QUEUED-REFUSED: a waiting message whose start the closing server refuses before admission (its engines are gone) is kept and answered by the next server", async () => {
    // SERVER-RESTART:queued-refused (base feb735eb8e: the accepted message gets "stopped: Murage closed while this was running" and never runs)
    expect(await queuedStartAsServerCloses("Server restart queued refused", "arriving")).toEqual({ ...KEPT, keptAt: "queue" });
  }, 240_000);

  it("SERVER-RESTART-QUEUED-ADMITTING: a waiting message whose start reaches admission in the tick the close began is not admitted by the closing server; the next server answers it once", async () => {
    // SERVER-RESTART:queued-admitting
    expect(await queuedStartAsServerCloses("Server restart queued admitting", "admitting")).toEqual({ ...KEPT, keptAt: "queue" });
  }, 240_000);

  it("SERVER-RESTART-ADMITTING: a send that reaches admission in the tick the close began is not admitted by the closing server; it waits and the next server answers it once", async () => {
    // SERVER-RESTART:admitting
    expect(await sendAsServerCloses("Server restart admitting", "admitting")).toMatchObject({ ...KEPT, keptAt: "send", sent: { status: 202, queued: true } });
  }, 240_000);

  it("SERVER-RESTART-QUEUED-MIXED: the owner's waiting message is kept when a line sent without the app's proof waits with it in the same start", async () => {
    const bot = await newBot("Server restart queued mixed", HELD);
    const threadId = bot.threadId;
    await holdFirstTurn(bot);
    const sent = await raw("POST", `/api/bots/${bot.id}/messages`, { threadId, text: QUESTION });
    const other = await fetch(`${fixture.info.url}/api/bots/${bot.id}/messages`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ threadId, text: UNPROVEN_QUESTION }) });
    const otherBody = await other.json().catch(() => ({})) as any;
    expect({ owner: sent.status, ownerQueued: sent.body?.queued === true, other: other.status, otherQueued: otherBody?.queued === true }, JSON.stringify([sent.body, otherBody])).toEqual({ owner: 202, ownerQueued: true, other: 202, otherQueued: true });
    const closing = fixture.child, closingLog = fixture.info.logPath;
    rmSync(file("closed-at"), { force: true });
    writeFileSync(file("arm-arriving"), "");
    rmSync(file("hold-on"));
    // SERVER-RESTART:queued-mixed (base feb735eb8e and 6305656e28: "stopped: Murage closed while this was running", neither line runs)
    // H122, MAIN :28844/:28926: different sender contexts must drain as separate turns after restart.
    expect(await afterRestart(threadId, closing, closingLog, sent, 3)).toEqual({ ...KEPT, keptAt: "queue", handedAfterRestart: 3, replies: 3 });
    expect(mixedPrompts(threadId)).toEqual([{ owner: true, unproven: false }, { owner: false, unproven: true }]);
  }, 240_000);

  it("SERVER-RESTART-QUEUED-MIXED-PREPARED: the same two lines, their turn admitted and still being prepared when the close begins, are kept and answered by the next server", async () => {
    const bot = await newBot("Server restart queued mixed prepared", HELD);
    const threadId = bot.threadId;
    await holdFirstTurn(bot);
    const sent = await raw("POST", `/api/bots/${bot.id}/messages`, { threadId, text: QUESTION });
    const other = await fetch(`${fixture.info.url}/api/bots/${bot.id}/messages`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ threadId, text: UNPROVEN_QUESTION }) });
    const otherBody = await other.json().catch(() => ({})) as any;
    expect({ owner: sent.status, ownerQueued: sent.body?.queued === true, other: other.status, otherQueued: otherBody?.queued === true }, JSON.stringify([sent.body, otherBody])).toEqual({ owner: 202, ownerQueued: true, other: 202, otherQueued: true });
    const closing = fixture.child, closingLog = fixture.info.logPath;
    rmSync(file("closed-at"), { force: true });
    writeFileSync(file("arm-prepared"), "");
    rmSync(file("hold-on"));
    // SERVER-RESTART:queued-mixed-prepared (base feb735eb8e and 1ea9c33624: "stopped: Murage closed while this was running", neither line runs)
    expect(await afterRestart(threadId, closing, closingLog, sent, 3)).toEqual({ ...KEPT, keptAt: "close", handedAfterRestart: 3, replies: 3 });
    expect(mixedPrompts(threadId)).toEqual([{ owner: true, unproven: false }, { owner: false, unproven: true }]);
  }, 240_000);

  const ownerSendStatuses = () => {
    const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true });
    try { return (db.prepare("SELECT status FROM owner_sends WHERE text = ?").all(QUESTION) as Array<{ status: string }>).map(row => row.status); }
    finally { db.close(); }
  };
  const SITE_LOG = (site: string, threadId: string) => `[turn] held for rebuild (${site}) on thread ${threadId}`;
  /** One answered turn, then the owner's send is refused by the fence at its late write (the memory mode moves while the engine holds its write), the held turn is
   * kept at `moment` by a real SIGTERM, and the next server starts on the same folder. What the owner reads and what ran where. */
  const lateRefusedAsServerCloses = async (name: string, moment: "latehold" | "latestart") => {
    await api("POST", "/api/memory/action", { action: "configure", mode: "active" }); // each cell starts with memory on (an earlier cell may have failed before its restore)
    const bot = await newBot(name, moment === "latehold" ? LATEFENCE : LATEFENCE2);
    const gate = file(moment === "latehold" ? "gate" : "gateb"), seen = new Set<string>();
    rmSync(gate, { force: true }); rmSync(`${gate}.waiting`, { force: true });
    const waiting = () => { try { return readFileSync(`${gate}.waiting`, "utf8"); } catch { return ""; } };
    const pass = async (refuse?: () => Promise<unknown>) => {
      await expect.poll(() => { const id = waiting(); return id !== "" && !seen.has(id); }, { timeout: 60_000 }).toBe(true);
      seen.add(waiting());
      if (refuse) await refuse();
      writeFileSync(gate, "");
    };
    // the owner's own direct turn is sent with the pins it was built with (1.0.23 ownerfence a4f2476422), so a role change no longer refuses
    // its late write; a memory mode change does (directMemoryModeMoved: MEMORY_CONTEXT_REVOKED at the write, a rebuild while unwritten)
    await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "an earlier question" });
    await pass();
    await expect.poll(() => replies(bot.threadId), { timeout: 60_000 }).toBe(1);
    await idle(bot);
    const closing = fixture.child, closingLog = fixture.info.logPath;
    rmSync(file("closed-at"), { force: true });
    writeFileSync(file(`arm-${moment}`), "");
    const sent = await raw("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: QUESTION });
    await pass(() => api("POST", "/api/memory/action", { action: "configure", mode: "off" }));
    for (let waited = 0; waited < 20_000 && !exited(closing); waited += 50) await sleep(50);
    const closeLog = existsSync(closingLog) ? readFileSync(closingLog, "utf8") : "";
    const handedBeforeRestart = dispatches(bot.threadId);
    await fixture.restart();
    await login();
    await api("POST", "/api/memory/action", { action: "configure", mode: "active" });
    // the next server gets time to run the message if the close wrongly left it waiting (a rerun would be a second dispatch and a second reply)
    await sleep(8_000);
    const after = await lines(bot.threadId);
    const from = after.findIndex(message => message.role === "user" && message.text === QUESTION);
    const rows = after.slice(from < 0 ? 0 : from).filter(message => message.role === "bot" && message.kind === "activity");
    return {
      exited: exited(closing), closedAtThisThread: existsSync(file("closed-at")) && readFileSync(file("closed-at"), "utf8") === bot.threadId,
      siteLines: ["late-lease", "late-fold", "setup"].filter(site => closeLog.includes(SITE_LOG(site, bot.threadId))),
      sendAnswer: sent.status,
      ownerLines: after.filter(message => message.role === "user" && message.text === QUESTION).length,
      stoppedRows: rows.filter(message => message.tool?.name === "stopped: Murage closed while this was running").length,
      errorRows: rows.filter(message => String(message.tool?.name ?? "").startsWith("error:")).length,
      sendStatuses: ownerSendStatuses().filter(status => status === "queued" || status === "started"),
      keptAt: /waits? for the next start \(kept at (\w+)\)/.exec(closeLog)?.[1] ?? "none",
      handedAfterRestart: dispatches(bot.threadId) - handedBeforeRestart,
      replies: after.filter(message => message.role === "bot" && message.kind === "text" && message.text === "Hello from late").length,
    };
  };
  // a late-write refusal hold (the engine accepted a provider turn) is not kept: the close line, once, and the message never runs again
  const expectClosedWithItsLine = (late: Awaited<ReturnType<typeof lateRefusedAsServerCloses>>) => {
    expect(late.stoppedRows, "exactly one close line").toBe(1);
    expect(late.errorRows, "no error row").toBe(0);
    expect(late.sendStatuses, "its send row is neither waiting nor started").toEqual([]);
    expect({ keptAt: late.keptAt, handedAfterRestart: late.handedAfterRestart, replies: late.replies }, "never run again").toEqual({ keptAt: "none", handedAfterRestart: 0, replies: 1 });
    expect({ exited: late.exited, closedAtThisThread: late.closedAtThisThread, sendAnswer: late.sendAnswer, ownerLines: late.ownerLines }).toEqual({ exited: true, closedAtThisThread: true, sendAnswer: 202, ownerLines: 1 });
    expect(late.siteLines, "the hold site this cell went through (the terminal fold)").toEqual(["late-fold"]);
  };
  it("LATE-HOLD: a turn refused at its late write and held for its rebuild when the close begins gets the close line once, is not kept and never runs again", async () => {
    // LATE-HOLD (13de5e8117: the turn is kept at the close, its dying rebuild is refused, and settleWithCard marks the requeued row failed: no row, no answer)
    expectClosedWithItsLine(await lateRefusedAsServerCloses("Late hold", "latehold"));
  }, 240_000);
  it("LATE-START: the same turn, the close beginning at its rebuild's own start, gets the close line once and never runs again", async () => {
    expectClosedWithItsLine(await lateRefusedAsServerCloses("Late start", "latestart"));
  }, 240_000);
});
