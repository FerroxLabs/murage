import { engineLimitLine } from "../shared/web-read-routing.ts";
import { existsSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { REQUIRED_CONTROLS, ToolLimitStore } from "./drivers/acp/opencode-tool-budget.ts";
import { prepareFixtureRecall } from "./testing/recall-ready-fixture.ts";
import { LEDGER_REFUSAL_LINE } from "./ledger-refusal-line.ts";
import { TURN_INTERRUPTED_NOTE } from "./turn-outcome.ts";
import { PROVIDER_STOP_UNCONFIRMED_LINE } from "../shared/engine-close-copy.ts";

let fixture: VerificationServer, headers: Record<string, string>, gate: string, log: string;
// D7 (MurageMain ruling): a blocked rebuild after an UNCERTAIN submission is ONE row, the resend line, in place of the old card. A confirmed
// submission keeps its card.
const RESEND_LINE = "The AI may already be working on this message, so Murage did not send it twice. Use Send again to send it now.";
const blockedRow = (m: any) => m.tool?.name?.startsWith("error:") || m.memoryNote === "resend";

const dir = dirname(fileURLToPath(import.meta.url));
const api = async (method: string, path: string, body?: unknown) => {
  const response = await fetch(`${fixture.info.url}${path}`, { method, headers: { "content-type": "application/json", ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: response.status, body: await response.json() as any };
};
// Every refusal here needs a turn that holds memory. A turn sent before its recall view is built starts without recall after 300 ms (by design)
// and no roster change can refuse it, so each test waits for the view of the bot it sends to before sending (the fixture rule other suites use).
// The server keeps at most 128 recall views and this file's bots fill them: a new view then waits for the upkeep to reclaim an old one, so the
// wait repeats while the server answers that its view storage is full (a state, not a time limit).
const recallReady = async (bot: { id: string }, threadId: string) => {
  for (;;) {
    try { return await prepareFixtureRecall(fixture.info.dataDir, bot.id, threadId); }
    catch (error) { if (!String(error).includes("MEMORY_RECALL_STORAGE_LIMIT")) throw error; await new Promise(resolve => setTimeout(resolve, 100)); }
  }
};
// The one refused-terminal settle (settleRefusedLeaseTerminal) as the server saw it: an arm per ticket it decides, and the decision itself.
const settles = () => { const f = join(fixture.info.dataDir, "refused-settle.jsonl"); return existsSync(f) ? readFileSync(f, "utf8").trim().split("\n").map(line => JSON.parse(line) as { step: "register" | "arm" | "decide"; turnId: string }) : []; };
const rows = () => existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").map(line => JSON.parse(line)) : [];
// LF01 owner gate (_small/DESIGN-OWNERGATE-1026.md section 2 + 5, MAIN-RULING n4:24996): SR09's fence stays while a refused turn with no id
// may still run, so the owner's send N there is refused, but with ONE plain row, the existing not-started line (memoryRecall.murageNotStarted,
// src/lib/recall-copy.ts), never the raw code or engine text, and no prompt of it reaches an engine (A1). It starts the id-less stop of that
// refused turn again (A2, SR09 (b)) unless one is still in flight. N+1, once that stop is seen closed, is answered (A3: each row's own asserts).
// The fixture's id-less stop answers 'not confirmed' until the row writes <log>.noidok (a go file, not a count: the owner's own Stop in the
// Stop-held row would spend a count, M1 of FABLE-DESIGN n4:24238). Turning these rows green does NOT close C09 (H204: Claude, Muse,
// Antigravity, BoxAgent never confirm that stop).
const NOT_STARTED_LINE = "Murage couldn't start this reply. Send it again.";
const noidStops = () => existsSync(log + ".stopnoid") ? readFileSync(log + ".stopnoid", "utf8").length : 0;
const noidRetired = () => existsSync(log + ".reset") && readFileSync(log + ".reset", "utf8").split("\n").includes("refused-no-id");
const fencedOwnerSend = async (send: (text: string) => Promise<number>, messages: () => Promise<any[]>, text: string, restarts: boolean) => {
  const prompts = rows().filter(r => r.event === "prompt").length, stops = noidStops();
  expect(await send(text)).toBe(202);
  const afterN = async () => { const all = await messages(), at = all.findIndex(m => m.role === "user" && m.text === text); return at < 0 ? [] : all.slice(at + 1).filter(m => m.role === "bot"); };
  await expect.poll(async () => (await afterN()).length, { timeout: 30000, message: "A1 the owner's send refused at the fence gets a row" }).toBeGreaterThan(0);
  await new Promise(resolve => setTimeout(resolve, 1000));
  const said = (await afterN()).map(m => m.text ?? m.tool?.name);
  console.log(`LF01 ${text} ${JSON.stringify(said)}`);
  // A1: one row, the plain line (base: the raw MEMORY_CONTEXT_REVOKED code direct, the catch-all 'could not get ready' line in a room)
  expect(said, "A1 the owner's send refused at the fence shows one plain not-started row").toEqual([NOT_STARTED_LINE]);
  // that row is a failed activity row: a room shows it as Murage's row with Tool calls off, localized (room-fenced-refusal-1026.dom.test.ts)
  expect((await afterN()).map(m => `${m.kind}:${m.tool?.ok}`), "A1 the row is a failed activity row").toEqual(["activity:false"]);
  expect(rows().filter(r => r.event === "prompt").length, "A1 no prompt of the refused send reached an engine").toBe(prompts);
  // A2: that send started the id-less stop of the refused turn once more
  if (restarts) await expect.poll(noidStops, { timeout: 15000, message: "A2 the owner's refused send starts the id-less stop again" }).toBeGreaterThan(stops);
};
beforeAll(async () => {
  const oldRoot = process.env.SH02_UPGRADE_BASE && resolve(process.env.SH02_UPGRADE_BASE);
  if (oldRoot) expect(JSON.parse(readFileSync(join(oldRoot, "package.json"), "utf8")).version).toBe("1.0.25");
  const nativeUpgrade = oldRoot && process.platform === "win32";
  const addon = process.env.C03_WIN_EXCLUSION_ADDON;
  if (nativeUpgrade && !addon) throw new Error("SH02 on Windows needs C03_WIN_EXCLUSION_ADDON");
  const parentEnv = nativeUpgrade ? { ...process.env, MURAGE_TEST_DOOR_TOKEN: undefined } : process.env;
  fixture = await launchVerificationServer(parentEnv, undefined, {
    ...(oldRoot ? { serverRoot: oldRoot } : {}),
    ...(nativeUpgrade ? { env: { NODE_ENV: "test", MURAGE_ENGINE_EXCLUSION_PATH: addon } } : {}),
    instrumentationSource: `
    // doorrefuse: the one status check with this task id arrives on a path no route has
    { const { Server } = process.getBuiltinModule('node:http'), emit = Server.prototype.emit;
      Server.prototype.emit = function (event, req, ...rest) {
        if (event === 'request' && req.url?.startsWith('/api/internal/delegations/c09-door-no-route')) req.url = '/api/internal/no-such-route';
        return emit.call(this, event, req, ...rest);
      }; }
    if (process.cwd() !== ${JSON.stringify(oldRoot ?? null)}) {
    process.env.NODE_ENV='test'; globalThis[Symbol.for('murage.hostPower.testUnwrapped')]=true;
    await import(${JSON.stringify(new URL("./testing/recall-ready-preload.mjs", import.meta.url).href)});
    const fs=await import('node:fs'), path=await import('node:path');
    globalThis[Symbol.for('murage.refusedSettle.trace')]=(step,turnId)=>fs.appendFileSync(path.join(process.env.MURAGE_DATA_DIR,'refused-settle.jsonl'),JSON.stringify({step,turnId})+'\\n');
    const { RoomPendingStop }=await import(${JSON.stringify(pathToFileURL(join(dir, "room-turn-timeout.ts")).href)});
    const roomStop=RoomPendingStop.prototype.stop;
    RoomPendingStop.prototype.stop=function(...args){fs.appendFileSync(path.join(process.env.MURAGE_DATA_DIR,'room-owner-stop'),'x');return roomStop.apply(this,args);};
    const { TurnSubmissionBoundary }=await import(${JSON.stringify(pathToFileURL(join(dir, "turn-dispatch-guard.ts")).href)});
    const proto=TurnSubmissionBoundary.prototype, before=proto.beforeSubmit, retry=Object.getOwnPropertyDescriptor(proto,'canRetry').get;
    const queued=new WeakSet();
    const arm=path.join(process.env.MURAGE_DATA_DIR,'stale-refusal-arm');
    proto.beforeSubmit=function(validate){
      if(!fs.existsSync(arm))return before.call(this,validate);
      const mode=fs.readFileSync(arm,'utf8');fs.unlinkSync(arm);
      if(mode==='retained'){this.alsoCheck(()=>{throw new Error('retained session changed');});return before.call(this,validate);}
      if(mode==='refuse'){const error=new Error('delegation submitted refusal');this.refuse(error);throw error;}
      // A sealed refusal can no longer release, so the stale release is recorded first: one attempt is released (no write), then the refusal lands.
      before.call(this,()=>{});if(mode==='action')queued.add(this);
      return before.call(this,()=>{throw new Error('MEMORY_CONTEXT_REVOKED');});
    };
    Object.defineProperty(proto,'canRetry',{get(){
      const value=retry.call(this);
      // Inject stale terminal eligibility after a release, to independently exercise the queued action guard.
      if(queued.has(this)){queued.delete(this);return true;}
      return value;
    }});
    // MC63 09:01Z capped room: while this marker exists every recall read answers that the view is not built yet (the view held absent).
    const { RecallReadiness }=await import(${JSON.stringify(pathToFileURL(join(dir, "memory/recall-readiness.ts")).href)});
    const { RecallViewLost }=await import(${JSON.stringify(pathToFileURL(join(dir, "memory/recall-recovery.ts")).href)});
    const noView=path.join(process.env.MURAGE_DATA_DIR,'noview-arm'),access=RecallReadiness.prototype.access;
    RecallReadiness.prototype.access=function(read,...rest){
      if(!fs.existsSync(noView))return access.call(this,read,...rest);
      return access.call(this,()=>{fs.appendFileSync(noView+'.reads',(rest[2]?.rebuild?'r':'x'));throw new RecallViewLost('held absent');},...rest);
    };
    const { SendStore }=await import(${JSON.stringify(pathToFileURL(join(dir, "send-store.ts")).href)});
    const markStopped=SendStore.prototype.markStopped;
    SendStore.prototype.markStopped=function(threadId){
      const result=markStopped.call(this,threadId);
      fs.appendFileSync(path.join(process.env.MURAGE_DATA_DIR,'owner-stops'),threadId+'\\n');return result;
    };
    // C09 cleanup row: while this marker exists, the next lease abandon throws once (the confirmed refusal's cleanup fails; index.ts confirmed().catch)
    const { ProjectTurnLeases }=await import(${JSON.stringify(pathToFileURL(join(dir, "project-turn-leases.ts")).href)});
    const abandon=ProjectTurnLeases.prototype.abandon,cleanupArm=path.join(process.env.MURAGE_DATA_DIR,'cleanup-fail-arm');
    ProjectTurnLeases.prototype.abandon=function(...args){if(fs.existsSync(cleanupArm)){fs.renameSync(cleanupArm,cleanupArm+'.fired');throw new Error('injected cleanup failure');}return abandon.apply(this,args);};
    // SH02: the lease's own refusal cause line (ledger-refusal.ts), so a cause row shows which cause it reached
    const warn=console.warn;console.warn=function(...args){if(String(args[0]).startsWith('[memory] ledger refusal cause='))fs.appendFileSync(path.join(process.env.MURAGE_DATA_DIR,'refusal-causes.log'),String(args[0])+'\\n');return warn.apply(this,args);};
    const { BUILT_IN_DRIVERS }=await import(${JSON.stringify(pathToFileURL(join(dir, "drivers/builtIn.ts")).href)});
    const { createAcpDriver }=await import(${JSON.stringify(pathToFileURL(join(dir, "drivers/acp/core.ts")).href)});
    const driver=createAcpDriver({driverKind:'c11Fixture',asksBeforeReads:true,displayName:'C11 fixture',models:{default:'opencode/mock',options:[{id:'opencode/mock',label:'Mock'}]},defaultCli:'unused',nativeSource:'c11.fixture',loginNote:'unused',spawnArgs:()=>[],pickAuthMethod:()=>null,authFailure:'continue',isAuthenticated:()=>true,fluxReach:()=>"elsewhere",mcpListedWait:true,toolBudget:{routeKey:()=> 'a'.repeat(64)},transformEnv:env=>{env.OPENCODE_CONFIG_CONTENT=JSON.stringify({permission:{'*':'ask'}})}});
    const create=driver.create;
    driver.create=async input=>{
      const instance=await create(input),send=instance.adapter.sendTurn.bind(instance.adapter);
      instance.adapter.onEvent(event=>{if(event.type==='turn.completed'&&event.stopReason==='submission_refused')fs.writeFileSync(input.environment.FAKE_C11_LOG+'.terminal','');});
      const interrupt=instance.adapter.interruptTurn.bind(instance.adapter);
      // C11-ROOM: every session retire the engine receives, by its route, and every interrupt that names no turn id
      const reset=instance.adapter.resetSession?.bind(instance.adapter);
      if(reset)instance.adapter.resetSession=async(...args)=>{fs.appendFileSync(input.environment.FAKE_C11_LOG+'.reset',String(args[1]?.route)+'\\n');return reset(...args);};
      instance.adapter.interruptTurn=async(...args)=>{fs.appendFileSync(input.environment.FAKE_C11_LOG+'.stop','x');if(args[1]===undefined){fs.appendFileSync(input.environment.FAKE_C11_LOG+'.stopnoid','x');if(input.environment.FAKE_C11_NOID_STOP_UNCONFIRMED){if(!fs.existsSync(input.environment.FAKE_C11_LOG+'.noidok'))return {closeConfirmed:false,reason:'stop-failed'};return interrupt(...args);}
        const noidGate=input.environment.FAKE_C11_NOID_STOP_GATE;if(noidGate){await new Promise(resolve=>{const poll=setInterval(()=>{if(fs.existsSync(noidGate)){clearInterval(poll);resolve();}},5);});return interrupt(...args);}}
        // Q2 room: the engine's close (every interrupt of this instance, the lease's and the owner's) is held until the test opens the gate.
        const closeGate=input.environment.FAKE_C11_CLOSE_GATE;
        if(closeGate&&!fs.existsSync(closeGate)){fs.writeFileSync(closeGate+'.waiting','');await new Promise(resolve=>{const poll=setInterval(()=>{if(fs.existsSync(closeGate)){clearInterval(poll);resolve();}},5);});}
        // q1024-steerhang: the first turn's close never confirms (its process went away mid-cancel): HANG never answers, FAIL answers unconfirmed.
        // Only that turn's close: later turns of the instance close normally.
        const closeFault=input.environment.FAKE_C11_CLOSE_FAULT,faulted=input.environment.FAKE_C11_LOG+'.closefault';
        if(closeFault&&(!fs.existsSync(faulted)||fs.readFileSync(faulted,'utf8')===String(args[1]))){
          fs.writeFileSync(faulted,String(args[1]));
          if(closeFault==='hang'||closeFault==='hangall')return new Promise(()=>{});
          await interrupt(...args);return {closeConfirmed:false};
        }
        return interrupt(...args);};
      const faultedTeardown=instance.adapter.awaitTurnTeardown?.bind(instance.adapter);
      if(input.environment.FAKE_C11_CLOSE_FAULT)instance.adapter.awaitTurnTeardown=async(...args)=>{const faulted=input.environment.FAKE_C11_LOG+'.closefault';
        if(fs.existsSync(faulted)&&fs.readFileSync(faulted,'utf8')===String(args[1])){
          // hangall: the engine's own teardown never answers either (a stop proof with no bound of its own)
          if(input.environment.FAKE_C11_CLOSE_FAULT==='hangall')return new Promise(()=>{});
          return {closeConfirmed:false};}
        return faultedTeardown?faultedTeardown(...args):{closeConfirmed:false};};
      const teardown=instance.adapter.awaitTurnTeardown?.bind(instance.adapter);
      if(input.environment.FAKE_C11_TEARDOWN&&teardown)instance.adapter.awaitTurnTeardown=async(...args)=>{
        const result=await teardown(...args),gate=input.environment.FAKE_C11_TEARDOWN;
        if(fs.existsSync(input.environment.FAKE_C11_LOG+'.terminal')&&!fs.existsSync(gate)){
          fs.writeFileSync(gate+'.waiting','');await new Promise(resolve=>{const poll=setInterval(()=>{if(fs.existsSync(gate)){clearInterval(poll);resolve();}},5);});
        }return result;
      };
      if(input.environment.FAKE_C11_DUPLICATE){const subscribe=instance.adapter.onEvent.bind(instance.adapter);instance.adapter.onEvent=listener=>subscribe((event,source)=>{listener(event,source);if(event.type==='turn.completed'){listener(event,source);setTimeout(()=>{listener(event,source);fs.writeFileSync(input.environment.FAKE_C11_LOG+'.duplicated','');},50);}});}
      instance.adapter.sendTurn=async turn=>{
        const gate=input.environment.FAKE_C11_HANDBACK;
        // roomnohandback: only the instance's first turn is held at its handback (the refused one); later turns hand back at once
        const holding=gate&&!fs.existsSync(gate)&&!(input.environment.FAKE_C11_HANDBACK_ONCE&&fs.existsSync(gate+'.waiting'));
        // The fake engine accepts the turn now. Only its reply to the server is delayed.
        const value=await send({...turn,...(holding?{whenAccepted:undefined}:{}),...(input.environment.FAKE_C11_UNCONFIRMED?{onEngineWrite:undefined,attemptWritten:undefined}:{})});
        if(holding){fs.writeFileSync(gate+'.waiting','');await new Promise(resolve=>{const poll=setInterval(()=>{if(fs.existsSync(gate)){clearInterval(poll);resolve();}},5);});}
        // earlystopnever: the engine's child exits before it hands the turn id back: the close resolves now (no handback, no timer)
        if(gate&&fs.existsSync(gate)&&fs.readFileSync(gate,'utf8')==='close'){turn.admissionNotLaunched?.();throw new Error('engine closed before handback');}
        return value;
      };return instance;
    };
    BUILT_IN_DRIVERS.push(driver);
    const data=process.env.MURAGE_DATA_DIR, file=path.join(data,'config.json'), cfg=JSON.parse(fs.readFileSync(file,'utf8'));
    // A setup-time local-to-off switch interrupts the adapter and would pre-write the Stop acknowledgment.
    cfg.computer={...cfg.computer,defaultForNewBots:'off'};
    const controls=${JSON.stringify(REQUIRED_CONTROLS.filter(n => n !== "project_propose"))};
    // ENGINES-C11-1018:15: the provider consumes every catalog page before its session can prompt.
    cfg.instances.c11={driver:'c11Fixture',displayName:'C11 fixture',config:{cli:${JSON.stringify(join(dir, "testing/fake-acp-cli.ts"))}},environment:{...(process.platform==='win32'?{PATH:path.dirname(process.execPath)}:{}),FAKE_ACP_MODE:'c11-budget',FAKE_C11_LOG:path.join(data,'c11.jsonl'),FAKE_C11_SPEC:JSON.stringify({native:11,limit:40,awaitCatalogExit:true,recoveryGate:path.join(data,'c11-gate'),catalogs:{agents:[...controls,...Array.from({length:40},(_,i)=>'extra'+i)],'murage-memory':[]}})}};
    for(const variant of ['early','confirmed','uncertain','correction','unwritten','duplicate','stopped','teardowncard','concurrentA','concurrentB','restart','retained','refuse','roomunwritten','roompinned','roomqueue','roomconfirmed','roomuncertain','roomstop','roomclose','earlystop','earlyclose','earlystopfirst','earlystopnever','earlystopheld','roomnoview','roomclosenever','roomcloseunconfirmed','directclosenever','directcloseunconfirmed','directcloseheld','roomnohandback','roomnohandbackstuck','roomnohandbackrace','roomnohandbackraceok','roomnohandbacklate','roomcleanupfail','directcleanupfail','directcleanupfail-watermark','directnohandbacklate','directnohandbackok','directnohandbacknever','directnohandbackstop','directnohandbacksecond','directnohandbackrestart','plainrestart','plainbacklog','plainclose','plaintext','directnohandbackclose','acpprompt','relaydeny','directnohandbackinside','doordeny','doorrefuse']){
      const item=structuredClone(cfg.instances.c11);
      item.environment.FAKE_C11_LOG=path.join(data,variant+'.jsonl');
      const spec=JSON.parse(item.environment.FAKE_C11_SPEC);spec.recoveryGate=path.join(data,variant+'-gate');item.environment.FAKE_C11_SPEC=JSON.stringify(spec);
      if(variant==='concurrentB'){spec.limit=48;item.environment.FAKE_C11_SPEC=JSON.stringify(spec);}
      if(variant==='early')item.environment.FAKE_C11_HANDBACK=path.join(data,'early-handback');
      else if((variant==='uncertain'||variant==='roomuncertain'))item.environment.FAKE_C11_UNCONFIRMED='1';
      else if(variant==='correction'||variant==='unwritten'||variant==='roomunwritten'||variant==='roompinned'||variant==='roomqueue'){if(variant==='correction'){spec.native=14;spec.initialGate=path.join(data,variant+'-initial');}else{spec.initialGate=path.join(data,variant+'-initial');delete spec.recoveryGate;}item.environment.FAKE_C11_SPEC=JSON.stringify(spec);}
      else if(variant==='duplicate')item.environment.FAKE_C11_DUPLICATE='1';
      else if(variant==='stopped'||variant==='teardowncard')item.environment.FAKE_C11_TEARDOWN=path.join(data,variant+'-teardown');
      else if(variant==='roomstop'||variant==='roomclose'||variant==='roomcleanupfail')item.environment.FAKE_C11_CLOSE_GATE=path.join(data,variant+'-close');
      else if(variant==='earlystop'||variant==='earlyclose'||variant==='earlystopfirst'||variant==='earlystopnever'){item.environment.FAKE_C11_HANDBACK=path.join(data,variant+'-handback');item.environment.FAKE_C11_TEARDOWN=path.join(data,variant+'-teardown');}
      if(variant==='roomclosenever')item.environment.FAKE_C11_CLOSE_FAULT='hang';
      if(variant==='roomcloseunconfirmed')item.environment.FAKE_C11_CLOSE_FAULT='unconfirmed';
      // the direct rows send words nobody proved (fewer tools): a lower engine limit still makes their first prompt over the limit, so the turn
      // re-submits through the recovery gate, the late submission a memory refusal lands on
      if(variant.startsWith('direct')){spec.limit=15;item.environment.FAKE_C11_SPEC=JSON.stringify(spec);}
      if(variant==='directclosenever')item.environment.FAKE_C11_CLOSE_FAULT='hangall';
      if(variant==='directcloseunconfirmed')item.environment.FAKE_C11_CLOSE_FAULT='unconfirmed';
      if(variant==='directcloseheld'){item.environment.FAKE_C11_CLOSE_GATE=path.join(data,variant+'-close');spec.limitFile=path.join(data,variant+'-limit');item.environment.FAKE_C11_SPEC=JSON.stringify(spec);}
      if(variant.startsWith('roomnohandback')){item.environment.FAKE_C11_HANDBACK=path.join(data,variant+'-handback');item.environment.FAKE_C11_HANDBACK_ONCE='1';}
      // roomnohandbackstuck: the engine cannot confirm the id-less stop of that thread (a child of the refused turn may still run)
      if(variant==='roomnohandbackstuck')item.environment.FAKE_C11_NOID_STOP_UNCONFIRMED='1';
      // roomnohandbacklate: that id-less stop is not confirmed (the retire fails), then the late handback names the turn, its close unconfirmed
      if(variant==='roomnohandbacklate'){item.environment.FAKE_C11_NOID_STOP_UNCONFIRMED='1';item.environment.FAKE_C11_CLOSE_FAULT='unconfirmed';}
      // roomnohandbackrace(ok): the id-less stop is held (retire pending) while the late handback names the turn, its close unconfirmed (ok: confirmed)
      if(variant.startsWith('roomnohandbackrace')){item.environment.FAKE_C11_NOID_STOP_GATE=path.join(data,variant+'-noid');if(variant==='roomnohandbackrace')item.environment.FAKE_C11_CLOSE_FAULT='unconfirmed';}
      // C09 direct cleanup row: the refused turn's close is held at the gate (then confirmed); limitFile lets the owner's larger tool set through
      if(variant.startsWith('directcleanupfail')){item.environment.FAKE_C11_CLOSE_GATE=path.join(data,variant+'-close');spec.limitFile=path.join(data,variant+'-limit');item.environment.FAKE_C11_SPEC=JSON.stringify(spec);}
      // C12 direct: the refused turn is held at its handback; its id-less stop is not confirmed; the late handback's close is unconfirmed (ok: confirmed)
      if(variant.startsWith('directnohandback')){item.environment.FAKE_C11_HANDBACK=path.join(data,variant+'-handback');item.environment.FAKE_C11_HANDBACK_ONCE='1';item.environment.FAKE_C11_NOID_STOP_UNCONFIRMED='1';item.environment.FAKE_ACP_SPAWN_LOG=path.join(data,variant+'-pids');spec.limitFile=path.join(data,variant+'-limit');item.environment.FAKE_C11_SPEC=JSON.stringify(spec);if(variant==='directnohandbacklate'||variant==='directnohandbacksecond'||variant==='directnohandbackinside')item.environment.FAKE_C11_CLOSE_FAULT='unconfirmed';}
      // C13 W5c/W5d/W5e: an ordinary owner turn (no refusal, limit raised) that shows a tool card and is then held at its prompt: the app dies mid-answer
      if(variant.startsWith('plain')){spec.limitFile=path.join(data,variant+'-limit');spec.promptGate=path.join(data,variant+'-prompt');spec.promptGateFirst=true;spec.quietFile=path.join(data,variant+'-quiet');spec.output=variant==='plainbacklog'?[{sessionUpdate:'tool_call',toolCallId:'w5d-tool',title:'run',kind:'execute',status:'in_progress'},{sessionUpdate:'tool_call_update',toolCallId:'w5d-tool',status:'completed',content:[{type:'content',content:{type:'text',text:'tool result'}}]}]:variant==='plaintext'?[{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'Partial answer'}},{sessionUpdate:'tool_call',toolCallId:'w5g-tool',title:'run',kind:'execute',status:'in_progress'}]:{sessionUpdate:'tool_call',toolCallId:'w5c-tool',title:'run',kind:'execute',status:'in_progress'};item.environment.FAKE_C11_SPEC=JSON.stringify(spec);}
      // C09 row (c2): the prompt is under the engine limit (no recovery pass); murage-memory is left unproven while the arm names it
      if(variant==='acpprompt'){spec.limit=500;spec.unprovenArm=path.join(data,variant+'-unproven');item.environment.FAKE_C11_SPEC=JSON.stringify(spec);}
      // C09 row (c1): one relayed tools/call held until the test's go file (spec.relayCall), under the engine limit
      if(variant==='relaydeny'){spec.limit=500;spec.relayCall=path.join(data,variant+'-call');item.environment.FAKE_C11_SPEC=JSON.stringify(spec);}
      if(variant==='doordeny'||variant==='doorrefuse'){spec.limit=500;spec.relayCall=path.join(data,variant+'-call');spec.relayTarget={server:'agents',tool:'check_delegation',args:{task_id:variant==='doorrefuse'?'c09-door-no-route':'c09-door-unknown-task'}};item.environment.FAKE_C11_SPEC=JSON.stringify(spec);}
      if(variant==='earlystopheld'){item.environment.FAKE_C11_HANDBACK=path.join(data,variant+'-handback');item.environment.FAKE_C11_TEARDOWN=path.join(data,variant+'-teardown');item.environment.FAKE_C11_CLOSE_GATE=path.join(data,variant+'-close');}
      cfg.instances[variant]=item;
    }
    fs.writeFileSync(file,JSON.stringify(cfg));
    }
  ` });
  const signIn = async () => {
    const proof = await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string };
    headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
  };
  await signIn();
  if (oldRoot) {
    const instance = (await api("GET", "/api/instances")).body.instances.find((row: any) => row.instanceId === "verification");
    const created = await api("POST", "/api/bots", { name: "Upgrade fixture", modelSelection: { instanceId: instance.instanceId, model: instance.models.options[0].id } });
    expect(created.status).toBe(201);
    const { id, threadId } = created.body.bot;
    expect((await api("PATCH", `/api/bots/${id}`, { computer: "off", browser: false, composio: false })).status).toBe(200);
    expect((await api("POST", `/api/bots/${id}/messages`, { threadId, text: "Fixture message from before the upgrade" })).status).toBe(202);
    const replies = async (): Promise<string[]> => (await api("GET", `/api/threads/${threadId}/messages?limit=20`)).body.messages
      .filter((row: any) => row.role === "bot" && row.kind === "text").map((row: any) => row.id);
    const oldReplies = await vi.waitFor(async () => {
      const saved = await replies();
      expect(saved).toHaveLength(1);
      return saved;
    }, { timeout: 15_000 });
    await fixture.restart(resolve(dir, ".."));
    await signIn();
    expect(await replies(), "the refusal cases use the older build's actual conversation data folder").toEqual(oldReplies);
  }
  gate = join(fixture.info.dataDir, "c11-gate"); log = join(fixture.info.dataDir, "c11.jsonl");
}, 30000);
afterAll(async () => { await fixture?.close(); });

it.each(["c11", "early", "confirmed", "uncertain", "duplicate", "retained", "refuse"])("T37 c11-refused-resend-no-redispatch production ordering %s", async variant => {
  gate = join(fixture.info.dataDir, variant + "-gate"); log = join(fixture.info.dataDir, variant + ".jsonl");
  rmSync(join(fixture.info.dataDir, "native/opencode-tool-limits.json"), { force: true });
  const create = async (name: string) => {
    const response = await api("POST", "/api/bots", { name, modelSelection: { instanceId: variant, model: "opencode/mock" } });
    expect(response.status).toBe(201);
    const bot = response.body.bot;
    expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false })).status).toBe(200);
    return bot;
  };
  const bot = await create("C11 recovery"), bystander = await create("C11 roster");
  await recallReady(bot, bot.threadId);
  expect((await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "Original owner request" })).status).toBe(202);
  await expect.poll(() => existsSync(gate + ".waiting"), { timeout: 20000 }).toBe(true);
  const messages = async () => (await api("GET", `/api/threads/${bot.threadId}/messages?limit=100`)).body.messages as any[];
  const before = (await messages()).find(m => m.role === "user");
  if (variant !== "early") expect(before.dispatchedIn).toBeTruthy();
  expect(rows().filter(r => r.event === "prompt")).toHaveLength(1);
  const learned = JSON.parse(readFileSync(join(fixture.info.dataDir, "native/opencode-tool-limits.json"), "utf8"));
  expect(learned.routes["a".repeat(64)].limit).toBe(40);
  if (variant === "retained" || variant === "refuse") writeFileSync(join(fixture.info.dataDir, "stale-refusal-arm"), variant);
  else expect((await api("PATCH", `/api/bots/${bystander.id}`, { section: "Moved during recovery" })).status).toBe(200);
  writeFileSync(gate, "release");
  // MAIN-RULING 2026-11-27T02:36:43Z REMOVAL (board :8085): the owner's own direct turn is sent as built, so the roster move during
  // recovery no longer refuses it; only the injected-refusal rows (retained, refuse) still end in a refusal.
  const injected = variant === "retained" || variant === "refuse";
  if (variant === "early") {
    if (injected) await expect.poll(() => existsSync(log + ".terminal"), { timeout: 10000 }).toBe(true);
    writeFileSync(join(fixture.info.dataDir, "early-handback"), "release");
  }
  await expect.poll(async () => (await api("GET", "/api/bots?messages=0")).body.bots.find((b: any) => b.id === bot.id).busy, { timeout: 20000 }).toBe(false);
  if (!injected) {
    // REMOVAL: the turn is answered once, the engine is re-prompted once after its learned limit (2 spawns, 2 prompts), and the owner
    // sees no refusal, resend or notice row; the original message is never written twice.
    await expect.poll(async () => (await messages()).filter(m => m.role === "bot" && m.kind === "text" && m.text === "Fixture complete").length, { timeout: 10000 }).toBe(1);
    const done = await messages();
    expect(done.filter(blockedRow)).toHaveLength(0);
    expect(done.filter(m => m.role === "user")).toHaveLength(1);
    expect(done.find(m => m.role === "user").dispatchedIn).toBeTruthy();
    expect(JSON.stringify(done)).not.toContain(RESEND_LINE);
    expect(JSON.stringify(done)).not.toMatch(/could not start this reply|couldn't start this reply/);
    expect(rows().filter(r => r.event === "spawn")).toHaveLength(2);
    expect(rows().filter(r => r.event === "prompt")).toHaveLength(2);
    expect(rows().filter(r => r.event === "completed")).toHaveLength(1);
    return;
  }
  const anyVariant: string = variant; // the early return above narrows variant to the injected rows; these checks name every row
  await expect.poll(async () => (await messages()).filter(blockedRow).length, { timeout: 10000 }).toBe(1);
  if (anyVariant === "duplicate") await expect.poll(() => existsSync(log + ".duplicated"), { timeout: 10000 }).toBe(true);
  const after = await messages();
  expect(rows().filter(r => r.event === "spawn")).toHaveLength(2);
  expect(rows().filter(r => r.event === "prompt")).toHaveLength(1);
  if (anyVariant === "early") expect(after.find(m => m.id === before.id).dispatchedIn).toBeTruthy();
  else expect(after.find(m => m.id === before.id).dispatchedIn).toBe(before.dispatchedIn);
  const errors = after.filter(blockedRow);
  expect(errors).toHaveLength(1);
  if (anyVariant === "uncertain") {
    expect(errors[0].memoryNote).toBe("resend"); expect(errors[0].tool.name).toBe(RESEND_LINE); expect(errors[0].tool.ok).toBe(true);
    const askedC = after.filter(m => m.role === "user"); expect(askedC).toHaveLength(1); expect(errors[0].resendOf).toEqual({ messageId: askedC[0].id, threadId: bot.threadId, botId: bot.id });
    expect(JSON.stringify(after)).not.toContain("The earlier submission may have started.");
  } else {
    expect(errors[0].tool.name).toContain("The original message was submitted."); expect(errors[0].tool.ok).toBe(false);
    // Q1: an exact native write is confirmed, so the owner is never told to send what the engine already received.
    expect(errors[0].memoryNote).toBeUndefined(); expect(JSON.stringify(after)).not.toContain(RESEND_LINE);
  }
  expect(JSON.stringify(after)).not.toMatch(/could not start this reply|couldn't start this reply/);
  expect(readFileSync(fixture.info.logPath, "utf8")).not.toContain("re-preparing");
}, 60000);


it("C11 fixture session readiness waits for consumed catalogs", async () => {
  const { spawn } = await import("node:child_process");
  const { createInterface } = await import("node:readline");
  const { once } = await import("node:events");
  const config = JSON.parse(readFileSync(join(fixture.info.dataDir, "config.json"), "utf8")).instances.c11;
  const catalogGate = join(fixture.info.dataDir, "catalog-read-gate"), catalogLog = join(fixture.info.dataDir, "catalog-read.jsonl");
  const spec = { ...JSON.parse(config.environment.FAKE_C11_SPEC), catalogReadGate: catalogGate };
  delete spec.recoveryGate;
  const child = spawn(process.execPath, [config.config.cli], { env: { ...process.env, ...config.environment, FAKE_C11_LOG: catalogLog, FAKE_C11_SPEC: JSON.stringify(spec) }, stdio: ["pipe", "pipe", "inherit"] });
  const closed = once(child, "close"), replies = new Map<number, (frame: any) => void>();
  createInterface({ input: child.stdout }).on("line", line => { const frame = JSON.parse(line); replies.get(frame.id)?.(frame); replies.delete(frame.id); });
  let id = 0;
  const request = (method: string, params: object = {}) => new Promise<any>(resolve => {
    replies.set(++id, resolve); child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
  });
  try {
    await request("initialize");
    let ready = false;
    const opening = request("session/new", { mcpServers: [{ name: "agents", env: [{ name: "MURAGE_MCP_LISTED_FILE", value: join(fixture.info.dataDir, "catalog-read-marker") }] }] }).then(() => { ready = true; });
    await expect.poll(() => existsSync(catalogGate + ".waiting"), { timeout: 10000 }).toBe(true);
    // The fake has processed this later RPC; its earlier session reply cannot still be in transit.
    await request("session/set_mode", { sessionId: "c11-session", modeId: "default" });
    expect(ready).toBe(false);
    writeFileSync(catalogGate, "release"); await opening;
    expect(JSON.parse(readFileSync(catalogLog, "utf8").trim().split("\n").at(-1)!).event).toBe("catalog");
  } finally {
    writeFileSync(catalogGate, "release"); child.kill("SIGTERM"); await closed;
  }
}, 30000);

it("T35 correction and recovery update one durable notice", async () => {
  log = join(fixture.info.dataDir, "correction.jsonl"); gate = join(fixture.info.dataDir, "correction-gate");
  const file = join(fixture.info.dataDir, "native/opencode-tool-limits.json");
  rmSync(file, { force: true }); await new ToolLimitStore(file).learn("a".repeat(64), 48, "opencode/mock");
  const created = await api("POST", "/api/bots", { name: "Correction notice", modelSelection: { instanceId: "correction", model: "opencode/mock" } });
  expect(created.status).toBe(201); const bot = created.body.bot;
  expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false })).status).toBe(200);
  await recallReady(bot, bot.threadId);
  expect((await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "Correct and recover" })).status).toBe(202);
  // ENGINES-C11-1018:19: distinguish cold startup from the replacement handshake and its one recovery prompt.
  const initial = join(fixture.info.dataDir, "correction-initial");
  await expect.poll(() => existsSync(initial + ".waiting"), { timeout: 10000 }).toBe(true);
  expect(rows().filter(r => r.event === "prompt")).toHaveLength(0);
  writeFileSync(initial, "release");
  await expect.poll(() => existsSync(gate + ".waiting"), { timeout: 10000 }).toBe(true);
  expect(rows().filter(r => r.event === "prompt").map(r => r.count)).toEqual([47]);
  const before = (await api("GET", `/api/threads/${bot.threadId}/messages?limit=100`)).body.messages.filter((m: any) => m.tool?.name?.startsWith("Some tools were left out"));
  expect(before).toHaveLength(1); expect(before[0].tool.name).toContain("48 tools");
  writeFileSync(gate, "release");
  await expect.poll(() => rows().filter(r => r.event === "prompt").length, { timeout: 10000 }).toBe(2);
  await expect.poll(async () => (await api("GET", "/api/bots?messages=0")).body.bots.find((b: any) => b.id === bot.id).busy, { timeout: 10000 }).toBe(false);
  const messages = (await api("GET", `/api/threads/${bot.threadId}/messages?limit=100`)).body.messages as any[];
  const notices = messages.filter(m => m.tool?.name?.startsWith("Some tools were left out"));
  expect(notices).toHaveLength(1);
  expect(notices[0].id).toBe(before[0].id);
  expect(notices[0].tool.name).toContain("40 tools");
  expect(rows().filter(r => r.event === "spawn")).toHaveLength(3);
  expect(rows().filter(r => r.event === "prompt").map(r => r.count)).toEqual([47, 39]);
}, 30000);


it("T37 no-release control rebuilds after a notice without losing attribution", async () => {
  log = join(fixture.info.dataDir, "unwritten.jsonl");
  const file = join(fixture.info.dataDir, "native/opencode-tool-limits.json");
  rmSync(file, { force: true }); await new ToolLimitStore(file).learn("a".repeat(64), 40, "opencode/mock");
  const create = async (name: string) => {
    const response = await api("POST", "/api/bots", { name, modelSelection: { instanceId: "unwritten", model: "opencode/mock" } });
    expect(response.status).toBe(201); const bot = response.body.bot;
    expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false })).status).toBe(200);
    return bot;
  };
  const bot = await create("Unwritten control"), other = await create("Unwritten bystander");
  await recallReady(bot, bot.threadId);
  expect((await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "Rebuild once if unwritten" })).status).toBe(202);
  const initial = join(fixture.info.dataDir, "unwritten-initial");
  await expect.poll(() => existsSync(initial + ".waiting"), { timeout: 10000 }).toBe(true);
  expect((await api("PATCH", `/api/bots/${other.id}`, { section: "Moved before first write" })).status).toBe(200);
  writeFileSync(initial, "release");
  await expect.poll(() => rows().filter(r => r.event === "prompt").length, { timeout: 20000 }).toBe(1);
  await expect.poll(async () => (await api("GET", "/api/bots?messages=0")).body.bots.find((b: any) => b.id === bot.id).busy, { timeout: 10000 }).toBe(false);
  const messages = (await api("GET", `/api/threads/${bot.threadId}/messages?limit=100`)).body.messages as any[];
  expect(messages.filter(m => m.role === "user")).toHaveLength(1);
  expect(messages.find(m => m.role === "user").dispatchedIn).toBeTruthy();
  expect(messages.filter(m => m.tool?.name?.startsWith("error:"))).toHaveLength(0);
  // MAIN-RULING 2026-11-27T02:36:43Z REMOVAL (board :8085): the owner's own direct turn is sent as built; the roster move no longer revokes it, so it is not rebuilt.
  expect(readFileSync(fixture.info.logPath, "utf8")).not.toContain(`context revoked at a late submission on thread ${bot.threadId}`);
  expect(messages.some(m => m.role === "bot" && m.kind === "text" && m.text === "Fixture complete")).toBe(true);
}, 45000);


it("c11-review-2 capped room rebuilds after notice and refused first fence", async () => {
  log = join(fixture.info.dataDir, "roomunwritten.jsonl");
  const file = join(fixture.info.dataDir, "native/opencode-tool-limits.json");
  rmSync(file, { force: true }); await new ToolLimitStore(file).learn("a".repeat(64), 40, "opencode/mock");
  const create = async (name: string) => {
    const response = await api("POST", "/api/bots", { name, modelSelection: { instanceId: "roomunwritten", model: "opencode/mock" } });
    expect(response.status).toBe(201); const bot = response.body.bot;
    expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false })).status).toBe(200);
    return bot;
  };
  const bot = await create("Unwritten control"); await create("Unwritten bystander");
  const createdRoom = await api("POST", "/api/groups", { name: "Capped room", memberIds: [bot.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: bot.id } } });
  expect(createdRoom.status).toBe(201);
  const room = createdRoom.body.group;
  await recallReady(bot, room.threadId);
  expect((await api("POST", `/api/groups/${room.id}/messages`, { text: "Rebuild once if unwritten" })).status).toBe(202);
  const initial = join(fixture.info.dataDir, "roomunwritten-initial");
  await expect.poll(() => existsSync(initial + ".waiting"), { timeout: 10000 }).toBe(true);
  // A bystander bot's section move no longer moves the room member's authority epoch (authority-epoch.ts: only revocation-relevant writes do), so the late room revoke
  // is driven by a change the room fence still judges: the memory mode moving while the first send is held. The revoke is carried by several redundant fences (removing roomMemoryModeMoved,
  // the pins assert, acceptMemoryReceipt and send-fence.ts:175 together still leaves the row GREEN), so no single product line is claimed; the proof is the trigger NOOP (the mode switch removed turns the row RED here).
  // Epoch narrowing: authority-epoch.ts last changed in 7c40648685 / 6b72418aec (mem-strict, 2026-11-22); the exact commit was not bisected.
  expect((await api("POST", "/api/memory/action", { action: "configure", mode: "off" })).status).toBe(200);
  writeFileSync(initial, "release");
  await expect.poll(() => rows().filter(r => r.event === "prompt").length, { timeout: 20000 }).toBe(1);
  await expect.poll(async () => (await api("GET", "/api/bots?messages=0")).body.bots.find((b: any) => b.id === bot.id).busy, { timeout: 10000 }).toBe(false);
  const messages = (await api("GET", `/api/threads/${room.threadId}/messages?limit=100`)).body.messages as any[];
  expect(messages.filter(m => m.role === "user")).toHaveLength(1);
  expect(messages.some(m => m.role === "bot" && m.kind === "text")).toBe(true);
  expect(messages.filter(m => m.tool?.name?.startsWith("error:"))).toHaveLength(0);
  expect((await api("POST", "/api/memory/action", { action: "configure", mode: "active" })).status).toBe(200);
  expect(readFileSync(fixture.info.logPath, "utf8")).toContain(`context revoked at a late submission on thread ${room.threadId}; re-preparing (1 of 2, room member`);
}, 45000);


it("T37 Stop after refusal prevents a notice or rebuild after teardown", async () => {
  log = join(fixture.info.dataDir, "stopped.jsonl"); gate = join(fixture.info.dataDir, "stopped-gate");
  rmSync(join(fixture.info.dataDir, "native/opencode-tool-limits.json"), { force: true });
  const create = async (name: string) => {
    const response = await api("POST", "/api/bots", { name, modelSelection: { instanceId: "stopped", model: "opencode/mock" } });
    expect(response.status).toBe(201); const bot = response.body.bot;
    expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false })).status).toBe(200); return bot;
  };
  const bot = await create("Stop refused resend"), other = await create("Stop bystander");
  await recallReady(bot, bot.threadId);
  expect((await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "Stop this refused resend" })).status).toBe(202);
  await expect.poll(() => existsSync(gate + ".waiting"), { timeout: 10000 }).toBe(true);
  expect((await api("PATCH", `/api/bots/${other.id}`, { section: "Moved before resend Stop" })).status).toBe(200);
  writeFileSync(gate, "release");
  // MAIN-RULING 2026-11-27T02:36:43Z REMOVAL (board :8085): the owner's own direct turn is sent as built, so there is no refusal close for the owner's Stop to join: the turn is
  // answered once, with no refusal row and no engine interrupt. (Stop vs refusal ordering is witnessed by the rows "Q2 room refusal card waits ... roomstop/roomclose", "q1024-steerhang ... roomclosenever/roomcloseunconfirmed" and "directclosenever/directcloseunconfirmed".)
  writeFileSync(join(fixture.info.dataDir, "stopped-teardown"), "release");
  await expect.poll(async () => (await api("GET", "/api/bots?messages=0")).body.bots.find((b: any) => b.id === bot.id).busy, { timeout: 10000 }).toBe(false);
  const messages = (await api("GET", `/api/threads/${bot.threadId}/messages?limit=100`)).body.messages as any[];
  expect(rows().filter(r => r.event === "prompt")).toHaveLength(2);
  expect(messages.filter(m => m.tool?.name?.startsWith("error:"))).toHaveLength(0);
  expect(messages.filter(blockedRow)).toHaveLength(0);
  expect(existsSync(log + ".stop")).toBe(false);
  expect(readFileSync(fixture.info.logPath, "utf8")).not.toContain(`owner Stop joined the refusal close on thread ${bot.threadId}`);
  expect(messages.filter(m => m.role === "bot" && m.kind === "text" && m.text === "Fixture complete")).toHaveLength(1);
  expect(messages.find(m => m.role === "user").dispatchedIn).toBeTruthy();
}, 45000);

it("Q2 without an owner Stop the refusal card is written once, when the engine has closed", async () => {
  log = join(fixture.info.dataDir, "teardowncard.jsonl"); gate = join(fixture.info.dataDir, "teardowncard-gate");
  rmSync(join(fixture.info.dataDir, "native/opencode-tool-limits.json"), { force: true });
  const create = async (name: string) => {
    const response = await api("POST", "/api/bots", { name, modelSelection: { instanceId: "teardowncard", model: "opencode/mock" } });
    expect(response.status).toBe(201); const bot = response.body.bot;
    expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false })).status).toBe(200); return bot;
  };
  const bot = await create("Card at close"), other = await create("Card bystander");
  await recallReady(bot, bot.threadId);
  const settledBefore = settles().length;
  expect((await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "Refused, never stopped" })).status).toBe(202);
  await expect.poll(() => existsSync(gate + ".waiting"), { timeout: 10000 }).toBe(true);
  expect((await api("PATCH", `/api/bots/${other.id}`, { section: "Moved before the resend" })).status).toBe(200);
  writeFileSync(gate, "release");
  // MAIN-RULING 2026-11-27T02:36:43Z REMOVAL (board :8085): no refusal for the owner's direct turn, so no card at an engine close and no refused ticket to settle: the turn is
  // answered once.
  writeFileSync(join(fixture.info.dataDir, "teardowncard-teardown"), "release");
  const messages = async () => (await api("GET", `/api/threads/${bot.threadId}/messages?limit=100`)).body.messages as any[];
  await expect.poll(async () => (await api("GET", "/api/bots?messages=0")).body.bots.find((b: any) => b.id === bot.id).busy, { timeout: 10000 }).toBe(false);
  const after = await messages();
  expect(after.filter(blockedRow)).toHaveLength(0);
  expect(after.filter(m => m.role === "bot" && m.kind === "text" && m.text === "Fixture complete")).toHaveLength(1);
  expect(existsSync(log + ".stop")).toBe(false);
  expect(rows().filter(r => r.event === "prompt")).toHaveLength(2);
  expect(after.find(m => m.role === "user").dispatchedIn).toBeTruthy();
  expect(settles().slice(settledBefore)).toEqual([]);
}, 45000);


it("T13/T37 concurrent threads sharing K keep their own refusal and attribution", async () => {
  const file = join(fixture.info.dataDir, "native/opencode-tool-limits.json");
  rmSync(file, { force: true });
  const bots: any[] = [];
  for (const variant of ["concurrentA", "concurrentB"]) {
    const created = await api("POST", "/api/bots", { name: variant, modelSelection: { instanceId: variant, model: "opencode/mock" } });
    expect(created.status).toBe(201); const bot = created.body.bot; bots.push(bot);
    expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false })).status).toBe(200);
  }
  const messages = async (bot: any) => (await api("GET", `/api/threads/${bot.threadId}/messages?limit=100`)).body.messages as any[];
  const idle = async (bot: any) => (await api("GET", "/api/bots?messages=0")).body.bots.find((b: any) => b.id === bot.id).busy === false;
  // both views are ready together: the second pass proves the first bot's view was not reclaimed for the second's
  for (const bot of [...bots, ...bots]) await recallReady(bot, bot.threadId);
  await Promise.all(bots.map(async bot => expect((await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "Concurrent original" })).status).toBe(202)));
  for (const variant of ["concurrentA", "concurrentB"]) await expect.poll(() => existsSync(join(fixture.info.dataDir, variant + "-gate.waiting")), { timeout: 20000 }).toBe(true);
  const owners = await Promise.all(bots.map(async bot => (await messages(bot)).find(m => m.role === "user")));
  expect(owners.every(m => !!m.dispatchedIn)).toBe(true);
  writeFileSync(join(fixture.info.dataDir, "concurrentB-gate"), "release");
  await expect.poll(() => idle(bots[1]), { timeout: 20000 }).toBe(true);
  expect((await api("PATCH", `/api/bots/${bots[1].id}`, { section: "Revoke only the still-running turn" })).status).toBe(200);
  writeFileSync(join(fixture.info.dataDir, "concurrentA-gate"), "release");
  await expect.poll(() => idle(bots[0]), { timeout: 20000 }).toBe(true);
  const catalogs: string[][] = [];
  for (const [i, variant] of ["concurrentA", "concurrentB"].entries()) {
    log = join(fixture.info.dataDir, variant + ".jsonl");
    // MAIN-RULING 2026-11-27T02:36:43Z REMOVAL (board :8085): neither owner turn is refused by the roster move; each is re-prompted once after the learned limit and answered
    expect(rows().filter(r => r.event === "prompt")).toHaveLength(2);
    const after = await messages(bots[i]);
    expect(after.find(m => m.id === owners[i].id).dispatchedIn).toBe(owners[i].dispatchedIn);
    expect(after.filter(m => m.tool?.name?.startsWith("error:"))).toHaveLength(0);
    catalogs.push(rows().filter(r => r.event === "catalog").map(r => r.marker));
  }
  for (const markers of catalogs) { expect(markers.length).toBeGreaterThan(0); expect(markers.every(marker => typeof marker === "string" && marker.length > 0)).toBe(true); }
  expect(catalogs[0].some(path => catalogs[1].includes(path))).toBe(false);
  expect((await new ToolLimitStore(file).get("a".repeat(64)))?.limit).toBe(40);
}, 60000);

it.each(["terminal", "action"])("T37 stale queued redispatch checks live release at %s", async mode => {
  log = join(fixture.info.dataDir, "c11.jsonl");
  const countBefore = rows().filter(r => r.event === "prompt").length;
  const created = await api("POST", "/api/bots", { name: "Stale " + mode, modelSelection: { instanceId: "c11", model: "opencode/mock" } });
  expect(created.status).toBe(201); const bot = created.body.bot;
  expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false })).status).toBe(200);
  writeFileSync(join(fixture.info.dataDir, "stale-refusal-arm"), mode);
  await recallReady(bot, bot.threadId);
  expect((await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "Stale queue" })).status).toBe(202);
  await expect.poll(async () => (await api("GET", "/api/bots?messages=0")).body.bots.find((b: any) => b.id === bot.id).busy, { timeout: 20000 }).toBe(false);
  const messages = (await api("GET", `/api/threads/${bot.threadId}/messages?limit=100`)).body.messages as any[];
  const errors = messages.filter(blockedRow);
  expect(errors).toHaveLength(1);
  expect(errors[0].memoryNote).toBe("resend"); expect(errors[0].tool.name).toBe(RESEND_LINE);
  expect(errors[0].resendOf).toEqual({ messageId: messages.find(m => m.role === "user").id, threadId: bot.threadId, botId: bot.id });
  expect(JSON.stringify(messages)).not.toContain("The earlier submission may have started.");
  expect(messages.find(m => m.role === "user").dispatchedIn).toBeTruthy();
  expect(rows().filter(r => r.event === "prompt")).toHaveLength(countBefore);
}, 45000);

it("T9/T37 crash and registry recreation retain the original stamp without redispatch", async () => {
  log = join(fixture.info.dataDir, "restart.jsonl"); gate = join(fixture.info.dataDir, "restart-gate");
  const file = join(fixture.info.dataDir, "native/opencode-tool-limits.json");
  rmSync(file, { force: true });
  const created = await api("POST", "/api/bots", { name: "Restart recovery", modelSelection: { instanceId: "restart", model: "opencode/mock" } });
  expect(created.status).toBe(201); const bot = created.body.bot;
  expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false })).status).toBe(200);
  await recallReady(bot, bot.threadId);
  expect((await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "Preserve across crash" })).status).toBe(202);
  await expect.poll(() => existsSync(gate + ".waiting"), { timeout: 20000 }).toBe(true);
  expect((await api("PATCH", `/api/bots/${bot.id}`, { section: "Revoke before crash" })).status).toBe(200);
  writeFileSync(gate, "release");
  await expect.poll(async () => (await api("GET", "/api/bots?messages=0")).body.bots.find((b: any) => b.id === bot.id).busy, { timeout: 20000 }).toBe(false);
  const messages = async () => (await api("GET", `/api/threads/${bot.threadId}/messages?limit=100`)).body.messages as any[];
  const owner = (await messages()).find(m => m.role === "user");
  // MAIN-RULING 2026-11-27T02:36:43Z REMOVAL (board :8085): the roster move does not refuse the owner's turn: it is re-prompted once and answered, with no error row
  expect(owner.dispatchedIn).toBeTruthy(); expect(rows().filter(r => r.event === "prompt")).toHaveLength(2);
  expect((await messages()).filter(m => m.tool?.name?.startsWith("error:"))).toHaveLength(0);
  process.kill(fixture.info.pid, "SIGKILL");
  await fixture.restart();
  const proof = await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string };
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
  expect((await messages()).find(m => m.id === owner.id).dispatchedIn).toBe(owner.dispatchedIn);
  expect(rows().filter(r => r.event === "prompt")).toHaveLength(2);
  expect((await new ToolLimitStore(file).get("a".repeat(64)))?.limit).toBe(40);
  // q1022-idlefix (MAIN-RULING 2026-11-25T12:40:11Z): the bounded fixture wait is the guarded behaviour here: after the crash and the
  // restart, with nobody active, the bot's recall view is ready for the new send. Named assertion, not a fixture Error.
  const recall = await recallReady(bot, bot.threadId).then(() => "ready", (error: unknown) => String((error as Error)?.message ?? error));
  expect(recall, "after a crash and restart on an idle minute the bot's recall view is ready for the next send (a turn never loses memory because the app was idle)").toBe("ready");
  expect((await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "Explicit authorized new send" })).status).toBe(202);
  await expect.poll(() => rows().filter(r => r.event === "prompt").length, { timeout: 20000 }).toBe(3);
  await expect.poll(async () => (await api("GET", "/api/bots?messages=0")).body.bots.find((b: any) => b.id === bot.id).busy, { timeout: 20000 }).toBe(false);
  const after = await messages();
  expect(after.find(m => m.id === owner.id).dispatchedIn).toBe(owner.dispatchedIn);
  expect(after.filter(m => m.role === "user")).toHaveLength(2);
  expect(after.filter(m => m.tool?.name?.startsWith("error:"))).toHaveLength(0);
  expect(rows().filter(r => r.event === "prompt")[2].count).toBeLessThanOrEqual(40);
}, 60000);


it.each(["roomconfirmed", "roomuncertain"])("c11-review-3 room resend refusal preserves submission classification %s", async variant => {
  log = join(fixture.info.dataDir, variant + ".jsonl"); gate = join(fixture.info.dataDir, variant + "-gate");
  rmSync(join(fixture.info.dataDir, "native/opencode-tool-limits.json"), { force: true });
  const created = await api("POST", "/api/bots", { name: variant, modelSelection: { instanceId: variant, model: "opencode/mock" } });
  expect(created.status).toBe(201); const bot = created.body.bot;
  expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false })).status).toBe(200);
  const createdRoom = await api("POST", "/api/groups", { name: variant, memberIds: [bot.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: bot.id } } });
  expect(createdRoom.status).toBe(201); const room = createdRoom.body.group;
  await recallReady(bot, room.threadId);
  expect((await api("POST", `/api/groups/${room.id}/messages`, { text: "Original room request" })).status).toBe(202);
  await expect.poll(() => existsSync(gate + ".waiting"), { timeout: 20000 }).toBe(true);
  expect(rows().filter(r => r.event === "prompt")).toHaveLength(1);
  expect((await api("PATCH", `/api/bots/${bot.id}`, { section: "Moved before room resend" })).status).toBe(200);
  writeFileSync(gate, "release");
  await expect.poll(async () => (await api("GET", "/api/bots?messages=0")).body.bots.find((b: any) => b.id === bot.id).busy, { timeout: 20000 }).toBe(false);
  const messages = (await api("GET", `/api/threads/${room.threadId}/messages?limit=100`)).body.messages as any[];
  const errors = messages.filter(m => m.tool?.ok === false || m.memoryNote === "resend");
  expect(errors).toHaveLength(2);
  expect(errors[0].tool).toEqual({ name: engineLimitLine("c11Fixture"), ok: false });
  if (variant === "roomuncertain") { expect(errors[1].memoryNote).toBe("resend"); expect(errors[1].tool.name).toBe(RESEND_LINE); expect(errors[1].from?.botId).toBe(bot.id); const asked = messages.filter(m => m.role === "user"); expect(asked).toHaveLength(1); expect(errors[1].resendOf).toBeUndefined(); }
  else expect(errors[1].tool.name).toContain("The original message was submitted.");
  expect(JSON.stringify(messages)).not.toMatch(/could not start this reply|couldn't start this reply/);
  expect(rows().filter(r => r.event === "spawn")).toHaveLength(2);
  expect(rows().filter(r => r.event === "prompt")).toHaveLength(1);
}, 45000);

it("Q3 a stale queued message released before any write is not rebuilt and can be sent again", async () => {
  log = join(fixture.info.dataDir, "c11.jsonl");
  // every test resets the shared learned limit; a limit left by an earlier test changes this turn's spawns
  rmSync(join(fixture.info.dataDir, "native/opencode-tool-limits.json"), { force: true });
  const countBefore = rows().filter(r => r.event === "prompt").length, spawnsBefore = rows().filter(r => r.event === "spawn").length;
  const created = await api("POST", "/api/bots", { name: "Stale resend", modelSelection: { instanceId: "c11", model: "opencode/mock" } });
  expect(created.status).toBe(201); const bot = created.body.bot;
  expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false })).status).toBe(200);
  writeFileSync(join(fixture.info.dataDir, "stale-refusal-arm"), "terminal");
  await recallReady(bot, bot.threadId);
  expect((await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "Stale queue" })).status).toBe(202);
  await expect.poll(async () => (await api("GET", "/api/bots?messages=0")).body.bots.find((b: any) => b.id === bot.id).busy, { timeout: 20000 }).toBe(false);
  const messages = (await api("GET", `/api/threads/${bot.threadId}/messages?limit=100`)).body.messages as any[];
  expect(messages.filter(blockedRow)).toHaveLength(1);
  expect(messages.filter(blockedRow)[0].tool.name).toBe(RESEND_LINE);
  expect(rows().filter(r => r.event === "spawn")).toHaveLength(spawnsBefore + 1);
  expect(rows().filter(r => r.event === "prompt")).toHaveLength(countBefore);
  const owner = messages.find(m => m.role === "user");
  expect(owner.text).toBe("Stale queue");
  expect((await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: owner.text })).status).toBe(202);
  await expect.poll(() => rows().filter(r => r.event === "prompt").length, { timeout: 20000 }).toBe(countBefore + 1);
  const again = (await api("GET", `/api/threads/${bot.threadId}/messages?limit=100`)).body.messages as any[];
  expect(again.filter(m => m.role === "user").map(m => m.text)).toEqual(["Stale queue", "Stale queue"]);
}, 45000);

// Q2 room (MurageMain 03:29Z): the refusal card waits for the engine's close. An owner Stop pressed before the close is a normal stopped state
// (no refusal sentence); without one the card is written exactly once, after the close. The lease's own interrupt is never an owner Stop.
it.each(["roomstop", "roomclose"])("Q2 room refusal card waits for the engine's close and is not written after an owner Stop %s", async variant => {
  log = join(fixture.info.dataDir, variant + ".jsonl"); gate = join(fixture.info.dataDir, variant + "-gate");
  const close = join(fixture.info.dataDir, variant + "-close");
  rmSync(join(fixture.info.dataDir, "native/opencode-tool-limits.json"), { force: true });
  const created = await api("POST", "/api/bots", { name: variant, modelSelection: { instanceId: variant, model: "opencode/mock" } });
  expect(created.status).toBe(201); const bot = created.body.bot;
  expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false })).status).toBe(200);
  const createdRoom = await api("POST", "/api/groups", { name: variant, memberIds: [bot.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: bot.id } } });
  expect(createdRoom.status).toBe(201); const room = createdRoom.body.group;
  await recallReady(bot, room.threadId);
  expect((await api("POST", `/api/groups/${room.id}/messages`, { text: "Refused room request" })).status).toBe(202);
  await expect.poll(() => existsSync(gate + ".waiting"), { timeout: 20000 }).toBe(true);
  expect((await api("PATCH", `/api/bots/${bot.id}`, { section: "Moved before room close" })).status).toBe(200);
  writeFileSync(gate, "release");
  // the lease interrupted the engine; its close is held, so the refusal is decided and nothing may be told yet
  await expect.poll(() => existsSync(close + ".waiting"), { timeout: 20000 }).toBe(true);
  const messages = async () => (await api("GET", `/api/threads/${room.threadId}/messages?limit=100`)).body.messages as any[];
  const cards = (list: any[]) => list.filter(m => m.memoryNote === "resend" || m.tool?.name?.includes("The original message was submitted."));
  expect(cards(await messages())).toHaveLength(0);
  if (variant === "roomstop") {
    const stops = readFileSync(log + ".stop", "utf8").length;
    const ownerStop = join(fixture.info.dataDir, "room-owner-stop");
    const joined = () => existsSync(ownerStop) ? readFileSync(ownerStop, "utf8").length : 0, before = joined();
    const stopping = api("POST", `/api/groups/${room.id}/interrupt`, { threadId: room.threadId });
    // The owner cancelled the operation before close; the train shares the lease's exact interrupt receipt.
    await expect.poll(joined, { timeout: 10000 }).toBe(before + 1);
    // The room shares its in-flight engine interrupt; the owner's cancellation is recorded, not a second provider call.
    const ownerStops = join(fixture.info.dataDir, "owner-stops");
    await expect.poll(() => existsSync(ownerStops) && readFileSync(ownerStops, "utf8").split("\n").includes(room.threadId), { timeout: 10000 }).toBe(true);
    expect(readFileSync(log + ".stop", "utf8").length).toBe(stops);
    writeFileSync(close, "release");
    expect((await stopping).status).toBe(200);
  } else writeFileSync(close, "release");
  await expect.poll(async () => (await api("GET", "/api/bots?messages=0")).body.bots.find((b: any) => b.id === bot.id).busy, { timeout: 20000 }).toBe(false);
  if (variant === "roomclose") await expect.poll(async () => cards(await messages()).length, { timeout: 10000 }).toBe(1);
  const after = await messages();
  expect(cards(after)).toHaveLength(variant === "roomstop" ? 0 : 1);
  if (variant === "roomstop") { expect(JSON.stringify(after)).not.toContain(RESEND_LINE); expect(readFileSync(log + ".stop", "utf8")).toBe("x"); }
  expect(rows().filter(r => r.event === "prompt")).toHaveLength(1);
  expect(readFileSync(fixture.info.logPath, "utf8")).not.toContain(`thread ${room.threadId}; re-preparing`);
}, 45000);

// q1024-steerhang (MAIN-RULING 2026-11-27T10:14:50Z (1), option B): an owner turn refused after its prompt was written, whose engine never
// confirms the close (the close hangs, or the engine reports it unconfirmed), is still released. Before, the member's end waited on a
// teardown confirmation that never came: the run stayed counted, the bot stayed busy and the owner's next message never left the queue. Now
// the refusal row is told once, the room is free and the owner's follow-up is taken and answered by the engine in a fresh session. The fence
// stays: the refused turn is not rebuilt, and other audiences stay fenced (the direct rows below).
it.each(["roomclosenever", "roomcloseunconfirmed"])("q1024-steerhang an owner turn whose engine close cannot confirm is released and the queued next owner message is not stranded %s", async variant => {
  log = join(fixture.info.dataDir, variant + ".jsonl"); gate = join(fixture.info.dataDir, variant + "-gate");
  rmSync(join(fixture.info.dataDir, "native/opencode-tool-limits.json"), { force: true });
  const created = await api("POST", "/api/bots", { name: variant, modelSelection: { instanceId: variant, model: "opencode/mock" } });
  expect(created.status).toBe(201); const bot = created.body.bot;
  expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false })).status).toBe(200);
  const createdRoom = await api("POST", "/api/groups", { name: variant, memberIds: [bot.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: bot.id } } });
  expect(createdRoom.status).toBe(201); const room = createdRoom.body.group;
  await recallReady(bot, room.threadId);
  expect((await api("POST", `/api/groups/${room.id}/messages`, { text: "Refused room request" })).status).toBe(202);
  await expect.poll(() => existsSync(gate + ".waiting"), { timeout: 20000 }).toBe(true);
  // the roster moves while the turn holds memory: its context is revoked after the prompt was written, and the lease interrupts the engine
  expect((await api("PATCH", `/api/bots/${bot.id}`, { section: "Moved before an unconfirmed close" })).status).toBe(200);
  writeFileSync(gate, "release");
  await expect.poll(() => existsSync(log + ".closefault"), { timeout: 20000 }).toBe(true);
  // the owner's next message arrives while the refused turn still holds the bot
  expect((await api("POST", `/api/groups/${room.id}/messages`, { text: "Second owner message" })).status).toBe(202);
  const messages = async () => (await api("GET", `/api/threads/${room.threadId}/messages?limit=100`)).body.messages as any[];
  const cards = (list: any[]) => list.filter(m => m.memoryNote === "resend" || m.tool?.name?.includes("The original message was submitted."));
  const busy = async () => Boolean((await api("GET", "/api/bots?messages=0")).body.groups.find((g: any) => g.threadId === room.threadId)?.busyBotId);
  // the refused turn is released although its close never confirmed: the room is free again (before: busy until quit)
  await expect.poll(busy, { timeout: 30000 }).toBe(false);
  // JOINT RULING STOP-VS-REFUSAL: no Stop was confirmed, so the refused turn ends with its refusal row, once
  expect(cards(await messages())).toHaveLength(1);
  // the follow-up queued behind it is not stranded: it was taken off the queue and is in the transcript
  const followAt = async () => (await messages()).findIndex(m => m.role === "user" && m.text === "Second owner message");
  expect(await followAt()).toBeGreaterThan(-1);
  // option B (owner turns are never held): the owner's follow-up is ANSWERED by the engine, in a fresh session, not refused by the fence
  // that keeps the unconfirmed session (before: "could not get ready" for it and every later owner message)
  await expect.poll(async () => { const list = await messages(); return list.slice(await followAt() + 1).some(m => m.role === "bot" && m.provenance === "provider" && m.text === "Fixture complete"); }, { timeout: 30000 }).toBe(true);
  expect((await messages()).slice(await followAt() + 1).filter(m => blockedRow(m) || /could not get ready|MEMORY_CONTEXT_REVOKED/.test(JSON.stringify(m)))).toEqual([]);
  // fenced: the refused turn was not rebuilt into the session whose close is unconfirmed
  expect(readFileSync(fixture.info.logPath, "utf8")).not.toContain(`thread ${room.threadId}; re-preparing`);
}, 60000);

// q1024-steerhang direct (MAIN-RULING 2026-11-27T10:14:50Z (1), the lead at settleRefusedLeaseTerminal): a turn on the bot's own thread,
// POST /api/bots/:id/messages, refused at its late submission after the prompt was written. The close never answers and neither does the engine's own teardown (directclosenever), or
// the close is reported unconfirmed (directcloseunconfirmed). Before, the ticket's decision waited on a confirmation that never came: the run
// stayed counted, the bot stayed busy and the owner's next message never left the queue.
it.each(["directclosenever", "directcloseunconfirmed"])("q1024-steerhang direct a refused turn whose engine close cannot confirm is released and the next message queued behind it is not stranded %s", async variant => {
  log = join(fixture.info.dataDir, variant + ".jsonl"); gate = join(fixture.info.dataDir, variant + "-gate");
  rmSync(join(fixture.info.dataDir, "native/opencode-tool-limits.json"), { force: true });
  const created = await api("POST", "/api/bots", { name: variant, modelSelection: { instanceId: variant, model: "opencode/mock" } });
  expect(created.status).toBe(201); const bot = created.body.bot;
  expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false })).status).toBe(200);
  await recallReady(bot, bot.threadId);
  // words nobody proved are the owner's (a loopback caller without the desktop secret): the turn reads memory as a non-owner audience, so a
  // revoke of what it holds ends it as a ledger refusal (the owner's own proven words keep their turn: 1.0.20 revokekeep)
  const send = async (text: string) => (await fetch(`${fixture.info.url}/api/bots/${bot.id}/messages`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ threadId: bot.threadId, text }) })).status;
  expect(await send("Refused request")).toBe(202);
  await expect.poll(() => existsSync(gate + ".waiting"), { timeout: 20000 }).toBe(true);
  // the bot's roster section moves while its re-submission is held (the first prompt is already written): the thread's authority moves, the
  // turn's context is revoked at the late submission, and the lease interrupts the engine
  expect((await api("PATCH", `/api/bots/${bot.id}`, { section: "Moved before an unconfirmed close" })).status).toBe(200);
  writeFileSync(gate, "release");
  await expect.poll(() => existsSync(log + ".closefault"), { timeout: 20000 }).toBe(true);
  // the next message arrives while the refused turn still holds the bot
  expect(await send("Next message")).toBe(202);
  const messages = async () => (await api("GET", `/api/threads/${bot.threadId}/messages?limit=100`)).body.messages as any[];
  const busy = async () => Boolean((await api("GET", "/api/bots?messages=0")).body.bots.find((b: any) => b.id === bot.id)?.busy);
  const cards = (list: any[]) => list.filter(m => m.memoryNote === "resend" || m.tool?.name?.includes("The original message was submitted."));
  // the refused turn is released although its close never confirmed: the bot is free again (before: busy until quit)
  try { await expect.poll(busy, { timeout: 30000 }).toBe(false); }
  catch (error) {
    const trace = join(fixture.info.dataDir, "refused-settle.jsonl");
    console.error("refused direct turn", {
      messages: (await messages()).map(m => m.tool?.name ?? m.text),
      settlement: existsSync(trace) ? readFileSync(trace, "utf8").slice(-2000) : "",
      events: readFileSync(fixture.info.logPath, "utf8").split("\n").filter(line => line.includes(bot.threadId)).slice(-30),
    });
    throw error;
  }
  // JOINT RULING STOP-VS-REFUSAL: no Stop was confirmed, so the refused turn ends with its refusal row, once
  expect(cards(await messages())).toHaveLength(1);
  // the next message queued behind it is not stranded: it left the queue and its turn ran to a visible outcome after the refusal row
  await expect.poll(async () => { const list = await messages(), at = list.indexOf(cards(list)[0]); return list.slice(at + 1).some(m => m.role === "bot"); }, { timeout: 30000 }).toBe(true);
  // the fence stays for every audience but the owner's: words nobody proved are refused on the fenced thread, never answered in it
  const outcome = (await messages()).slice((await messages()).indexOf(cards(await messages())[0]) + 1);
  expect(outcome.some(m => m.tool?.name === "error: MEMORY_CONTEXT_REVOKED")).toBe(true);
  expect(outcome.some(m => m.provenance === "provider")).toBe(false);
  // fenced: the refused turn was not rebuilt into the session whose close is unconfirmed
  expect(readFileSync(fixture.info.logPath, "utf8")).not.toContain(`thread ${bot.threadId}; re-preparing`);
}, 60000);

// W-CLOSE (q1025 owner-no-memrefusal, SIMPLIFY row 17, index.ts beginInternalTurn): a turn refused at its late submission whose engine close is
// still running, then the owner's own message (desktop secret). The owner's message is answered once that close ends, whether it ends inside the
// 5 s close timer (confirmed: the lease is gone) or after it (unconfirmed: option B lets only the owner through), never refused while it waits.
// The refused turn keeps its one card. directcloseheld holds the lease's close at FAKE_C11_CLOSE_GATE; after the refusal the test raises the
// engine's limit (limitFile) and drops the learned 15, so the owner's larger tool set is not stopped by the cap of the refused words.
it.each([["inside the 5 s close timer", 1_000], ["after the 5 s close timer", 8_000]] as const)("W-CLOSE the owner's message sent while a refused turn is closing is answered after the close, %s", async (_when, holdMs) => {
  const variant = "directcloseheld";
  log = join(fixture.info.dataDir, variant + ".jsonl"); gate = join(fixture.info.dataDir, variant + "-gate");
  const close = join(fixture.info.dataDir, variant + "-close"), limit = join(fixture.info.dataDir, variant + "-limit");
  for (const file of [log, log + ".stop", log + ".terminal", gate, gate + ".waiting", close, close + ".waiting", limit, join(fixture.info.dataDir, "native/opencode-tool-limits.json")]) rmSync(file, { force: true });
  const created = await api("POST", "/api/bots", { name: `${variant} ${holdMs}`, modelSelection: { instanceId: variant, model: "opencode/mock" } });
  expect(created.status).toBe(201); const bot = created.body.bot;
  expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false })).status).toBe(200);
  await recallReady(bot, bot.threadId);
  // the refused turn: words nobody proved (no desktop secret), revoked at the late submission (as in the steerhang direct rows above)
  expect((await fetch(`${fixture.info.url}/api/bots/${bot.id}/messages`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ threadId: bot.threadId, text: "Refused request" }) })).status).toBe(202);
  await expect.poll(() => existsSync(gate + ".waiting"), { timeout: 20000 }).toBe(true);
  expect((await api("PATCH", `/api/bots/${bot.id}`, { section: "Moved before a held close" })).status).toBe(200);
  writeFileSync(gate, "release");
  await expect.poll(() => existsSync(close + ".waiting"), { timeout: 20000 }).toBe(true);
  writeFileSync(limit, "200"); rmSync(join(fixture.info.dataDir, "native/opencode-tool-limits.json"), { force: true });
  // the owner's own message while the refused turn's engine is still closing
  const second = "Owner message during the close";
  const messages = async () => (await api("GET", `/api/threads/${bot.threadId}/messages?limit=100`)).body.messages as any[];
  const before = new Set((await messages()).map(m => m.id));
  expect((await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: second })).status).toBe(202);
  await new Promise(resolve => setTimeout(resolve, holdMs));
  const afterSecond = async () => { const all = await messages(), at = all.findIndex(m => m.role === "user" && m.text === second); return at < 0 ? [] : all.slice(at + 1); };
  // inside the timer nothing answered the owner's message while the refused turn's close is still held: it waits for the close (past the
  // timer option B lets the owner's turn begin before the close ends, so that row checks only that it is answered and never refused).
  // Counted against the rows before the send, not after the owner's row: the waiting message is held, not yet in the thread.
  if (holdMs < 5_000) expect((await messages()).filter(m => m.role === "bot" && !before.has(m.id) && !m.tool?.name?.includes("The original message was submitted.") && m.memoryNote !== "resend").map(m => `${m.kind}:${m.text ?? m.tool?.name ?? ""}`.slice(0, 80)), "an answer or refusal before the close ended").toEqual([]);
  // c11 (SIMPLIFY row 17): past the timer the refused turn's engine close stays held until the owner is answered (option B, no wait on that close)
  if (holdMs < 5_000) writeFileSync(close, "release");
  await expect.poll(async () => (await afterSecond()).some(m => m.role === "bot" && (m.kind === "text" || blockedRow(m))), { timeout: 30000 }).toBe(true);
  writeFileSync(close, "release");
  const said = (await afterSecond()).map(m => `${m.role}:${m.kind}:${m.text ?? m.tool?.name ?? ""}`.slice(0, 140));
  console.log(`WCLOSE ${holdMs} ${JSON.stringify(said)}`);
  expect((await afterSecond()).filter(blockedRow).map(m => m.tool?.name ?? m.memoryNote), "a refusal of the owner's message sent during the close").toEqual([]);
  expect((await afterSecond()).some(m => m.role === "bot" && m.kind === "text" && m.text === "Fixture complete"), `the engine's answer to the owner's message; rows ${JSON.stringify(said)}`).toBe(true);
  expect((await messages()).filter(m => m.tool?.name?.includes("The original message was submitted.") || m.memoryNote === "resend"), "the refused turn keeps its one card").toHaveLength(1);
}, 90000);

// C11-ROOM (SIMPLIFY row 17, fd-deleteaudit 7.3 c11, index.ts beginInternalTurn): a room member's turn on the owner's message is refused
// (its roster moved while it held memory) BEFORE the engine handed its turn id back, and the id never comes: the 5 s close timer ends the
// refusal's close unconfirmed with no id and the member is finished. The owner's next message to the same room thread is the owner's own
// turn: it is answered, never refused with MEMORY_CONTEXT_REVOKED by the lease of the earlier refused turn (before c11 the fence let the
// owner through only when that lease had an id). Stuck row: the engine cannot confirm the id-less stop, so the session is not retired.
// Race row: a late handback names the turn while the retire is still pending. Late row: a handback names the turn AFTER the retire failed.
// LF01 (DESIGN-OWNERGATE-1026, MAIN-RULING n4:24996): in the four rows whose retire is not done (stuck, race, raceok, late) SR09's fence stays:
// the owner's send N is refused with one plain row (fencedOwnerSend), its id-less stop is let through or released, and N+1 is answered.
it.each([["roomnohandback", true], ["roomnohandbackstuck", false], ["roomnohandbackrace", false], ["roomnohandbackraceok", false], ["roomnohandbacklate", false]] as const)("C11-ROOM the owner's next room message after a member refused before handback, whose close ended with no id, is answered once its stop is seen closed %s", async (variant, retired) => {
  log = join(fixture.info.dataDir, variant + ".jsonl"); gate = join(fixture.info.dataDir, variant + "-gate");
  const handback = join(fixture.info.dataDir, variant + "-handback");
  rmSync(join(fixture.info.dataDir, "native/opencode-tool-limits.json"), { force: true });
  const created = await api("POST", "/api/bots", { name: variant, modelSelection: { instanceId: variant, model: "opencode/mock" } });
  expect(created.status).toBe(201); const bot = created.body.bot;
  expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false })).status).toBe(200);
  const createdRoom = await api("POST", "/api/groups", { name: variant, memberIds: [bot.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: bot.id } } });
  expect(createdRoom.status).toBe(201); const room = createdRoom.body.group;
  await recallReady(bot, room.threadId);
  expect((await api("POST", `/api/groups/${room.id}/messages`, { text: "Refused room request" })).status).toBe(202);
  await expect.poll(() => existsSync(gate + ".waiting"), { timeout: 20000 }).toBe(true);
  expect(existsSync(handback + ".waiting"), "setup: the first turn is held before its handback").toBe(true);
  // the roster moves while the turn holds memory: its context is revoked at the late submission, before the engine named its turn
  expect((await api("PATCH", `/api/bots/${bot.id}`, { section: "Moved before a handback that never comes" })).status).toBe(200);
  writeFileSync(gate, "release");
  const messages = async () => (await api("GET", `/api/threads/${room.threadId}/messages?limit=100`)).body.messages as any[];
  const busy = async () => Boolean((await api("GET", "/api/bots?messages=0")).body.groups.find((g: any) => g.threadId === room.threadId)?.busyBotId);
  // the 5 s close timer ends the refused member (no id, close unconfirmed): the room is free
  await expect.poll(busy, { timeout: 30000 }).toBe(false);
  expect(existsSync(handback), "setup: the refused turn never handed its id back").toBe(false);
  if (variant.startsWith("roomnohandbackrace")) {
    await expect.poll(() => existsSync(log + ".stopnoid"), { timeout: 15000 }).toBe(true);
    // the late handback names the refused turn; its own close is then answered unconfirmed (the lease keeps that id, closeUnconfirmed)
    writeFileSync(handback, "release");
    await expect.poll(() => existsSync(log + ".stop") && readFileSync(log + ".stop", "utf8").length >= 2, { timeout: 15000 }).toBe(true); await new Promise(resolve => setTimeout(resolve, 1000));
  }
  if (variant === "roomnohandbacklate") {
    // the id-less stop (where there is one) is answered unconfirmed at once, so its retire has failed before the late handback; the
    // handback's own close is then answered unconfirmed (the lease keeps that id). Not polled hard: the owner's refusal is the assertion.
    for (let i = 0; i < 150 && !existsSync(log + ".stopnoid"); i++) await new Promise(resolve => setTimeout(resolve, 100));
    await new Promise(resolve => setTimeout(resolve, 500));
    writeFileSync(handback, "release");
    await expect.poll(() => existsSync(log + ".closefault"), { timeout: 15000 }).toBe(true); await new Promise(resolve => setTimeout(resolve, 1000));
  }
  if (!retired) {
    // setup: the owner meets the state that bricked the thread on base: the id-less stop reached the engine and the session was never retired
    expect(existsSync(log + ".stopnoid"), "setup: the id-less stop reached the engine").toBe(true);
    expect(noidRetired(), "setup: no retire after an unconfirmed or still pending id-less stop").toBe(false);
    const send = async (text: string) => (await api("POST", `/api/groups/${room.id}/messages`, { text })).status;
    // stuck: while the engine cannot confirm the stop, each owner send is refused with its own row and starts the stop again
    if (variant === "roomnohandbackstuck") {
      // A5 (DESIGN-OWNERGATE-1026 section 5): a non-owner send at the fence is refused as today and starts no id-less stop. Sent with no
      // owner proof (requestOrigin: unproven, the audience a forwarded send has), so no server-wide companion token is needed.
      const other = "Non-owner message at the fence";
      const revoked = () => readFileSync(fixture.info.logPath, "utf8").split("\n").filter(l => l.includes(`turn failed on thread=${room.threadId} `) && l.includes("MEMORY_CONTEXT_REVOKED")).length;
      const revokedBefore = revoked(), stopsBefore = noidStops(), seen = new Set((await messages()).map(m => m.id));
      expect((await fetch(`${fixture.info.url}/api/groups/${room.id}/messages`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: other }) })).status).toBe(202);
      await expect.poll(revoked, { timeout: 15000, message: "setup: the non-owner send was refused at the fence" }).toBeGreaterThan(revokedBefore);
      await new Promise(resolve => setTimeout(resolve, 3000));
      // the unproven words are not listed to the owner, so the rows it caused are the ones that were not there before it
      const fresh = (await messages()).filter(m => !seen.has(m.id) && m.role === "bot").map(m => m.text ?? m.tool?.name);
      console.log(`LF01 A5 ${JSON.stringify(fresh)}`);
      expect(fresh, "A5 a non-owner send at the fence reads as today, never the owner's not-started line").not.toContain(NOT_STARTED_LINE);
      expect(fresh, "A5 the non-owner's refusal keeps today's room line").toContain(`${variant} could not answer: it could not get ready. Try again in a moment.`);
      expect(noidStops(), "A5 a non-owner send at the fence starts no id-less stop").toBe(stopsBefore);
      await fencedOwnerSend(send, messages, "Owner message while the stop cannot confirm", true);
    }
    const race = variant.startsWith("roomnohandbackrace");
    if (!race) writeFileSync(log + ".noidok", "");
    await fencedOwnerSend(send, messages, "Owner message at the fence", !race);
    // race rows: the held id-less stop is released and ends; the others: the stop the owner's send started is seen closed
    if (race) writeFileSync(join(fixture.info.dataDir, variant + "-noid"), "release");
    await expect.poll(noidRetired, { timeout: 20000, message: "setup: the id-less stop was seen closed and the session retired" }).toBe(true);
    await expect.poll(busy, { timeout: 30000 }).toBe(false);
  }
  const second = "Owner message after a close with no id";
  expect((await api("POST", `/api/groups/${room.id}/messages`, { text: second })).status).toBe(202);
  const afterSecond = async () => { const all = await messages(), at = all.findIndex(m => m.role === "user" && m.text === second); return at < 0 ? [] : all.slice(at + 1); };
  await expect.poll(async () => (await afterSecond()).some(m => m.role === "bot"), { timeout: 30000 }).toBe(true);
  await expect.poll(busy, { timeout: 30000 }).toBe(false);
  const said = (await afterSecond()).map(m => `${m.role}:${m.kind}:${m.text ?? m.tool?.name ?? ""}`.slice(0, 140));
  console.log(`C11ROOM ${variant} ${JSON.stringify(said)}`);
  expect((await afterSecond()).filter(m => blockedRow(m) || /MEMORY_CONTEXT_REVOKED|could not get ready/.test(JSON.stringify(m))).map(m => m.tool?.name ?? m.memoryNote ?? m.text), "a refusal of the owner's own room message by the earlier refused turn's lease").toEqual([]);
  expect((await afterSecond()).some(m => m.role === "bot" && m.provenance === "provider" && m.text === "Fixture complete"), `the engine's answer to the owner's message; rows ${JSON.stringify(said)}`).toBe(true);
  // fenced: the refused turn was not rebuilt into the session whose close ended unconfirmed
  expect(readFileSync(fixture.info.logPath, "utf8")).not.toContain(`thread ${room.threadId}; re-preparing`);
  writeFileSync(join(fixture.info.dataDir, variant + "-noid"), "release");
  if (!retired) { writeFileSync(handback, "release"); return; }
  // c11 (a): the refused turn had no id to interrupt, so its thread's engine session is retired (an interrupt naming no turn, then the reset)
  expect(existsSync(log + ".reset") && readFileSync(log + ".reset", "utf8").split("\n").includes("refused-no-id"), "the thread's engine session was retired for the no-id refusal").toBe(true);
  expect(existsSync(log + ".stopnoid"), "the retire stops the thread's engine turn with no id").toBe(true);
  writeFileSync(handback, "release");
}, 90000);

// C09 (MAIN-RULING n4:20907) cleanup row: a room member's turn is refused (its roster moved while it held memory) and its engine close is
// CONFIRMED, but the confirmed close's cleanup fails once (index.ts confirmed().catch puts the lease back in the thread's fence). Base: that
// lease (closeUnconfirmed false) refused every later owner turn in the room. The owner's next message is answered.
it("C09 the owner's next room message after a refused turn whose confirmed close failed its cleanup is answered", async () => {
  const variant = "roomcleanupfail";
  log = join(fixture.info.dataDir, variant + ".jsonl"); gate = join(fixture.info.dataDir, variant + "-gate");
  const close = join(fixture.info.dataDir, variant + "-close"), arm = join(fixture.info.dataDir, "cleanup-fail-arm");
  rmSync(join(fixture.info.dataDir, "native/opencode-tool-limits.json"), { force: true });
  const created = await api("POST", "/api/bots", { name: variant, modelSelection: { instanceId: variant, model: "opencode/mock" } });
  expect(created.status).toBe(201); const bot = created.body.bot;
  expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false })).status).toBe(200);
  const createdRoom = await api("POST", "/api/groups", { name: variant, memberIds: [bot.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: bot.id } } });
  expect(createdRoom.status).toBe(201); const room = createdRoom.body.group;
  await recallReady(bot, room.threadId);
  expect((await api("POST", `/api/groups/${room.id}/messages`, { text: "Refused room request" })).status).toBe(202);
  await expect.poll(() => existsSync(gate + ".waiting"), { timeout: 20000 }).toBe(true);
  expect((await api("PATCH", `/api/bots/${bot.id}`, { section: "Moved before a confirmed close" })).status).toBe(200);
  writeFileSync(gate, "release");
  await expect.poll(() => existsSync(close + ".waiting"), { timeout: 20000 }).toBe(true);
  writeFileSync(arm, "x"); writeFileSync(close, "release");
  const busy = async () => Boolean((await api("GET", "/api/bots?messages=0")).body.groups.find((g: any) => g.threadId === room.threadId)?.busyBotId);
  await expect.poll(busy, { timeout: 30000 }).toBe(false);
  await expect.poll(() => existsSync(arm + ".fired"), { timeout: 15000 }).toBe(true);
  const messages = async () => (await api("GET", `/api/threads/${room.threadId}/messages?limit=100`)).body.messages as any[];
  const second = "Owner message after a confirmed close whose cleanup failed";
  expect((await api("POST", `/api/groups/${room.id}/messages`, { text: second })).status).toBe(202);
  const afterSecond = async () => { const all = await messages(), at = all.findIndex(m => m.role === "user" && m.text === second); return at < 0 ? [] : all.slice(at + 1); };
  await expect.poll(async () => (await afterSecond()).some(m => m.role === "bot"), { timeout: 30000 }).toBe(true);
  await expect.poll(busy, { timeout: 30000 }).toBe(false);
  const said = (await afterSecond()).map(m => `${m.role}:${m.kind}:${m.text ?? m.tool?.name ?? ""}`.slice(0, 140));
  console.log(`C09CLEANUP ${JSON.stringify(said)}`);
  expect((await afterSecond()).filter(m => blockedRow(m) || /MEMORY_CONTEXT_REVOKED|could not get ready/.test(JSON.stringify(m))).map(m => m.tool?.name ?? m.memoryNote ?? m.text), "a refusal of the owner's own room message by the earlier refused turn's lease").toEqual([]);
  expect((await afterSecond()).some(m => m.role === "bot" && m.provenance === "provider" && m.text === "Fixture complete"), `the engine's answer to the owner's message; rows ${JSON.stringify(said)}`).toBe(true);
}, 90000);

// C09 direct (MAIN-RULING n4:20907; Opus/Fable 6661056c32 H1): the bot's own thread, POST /api/bots/:id/messages. A turn on words nobody proved
// (no desktop secret: a non-owner audience) is refused at its late submission; its engine close is CONFIRMED, but the confirmed close's
// cleanup fails once (index.ts confirmed().catch puts the lease back in the thread's fence). Base: that lease (closeUnconfirmed false)
// refused the owner's next direct message and every one after it ("could not get ready"). The owner's own message (desktop secret) is
// answered. (An id-less refusal on this route does not reach the owner: SITES.md direct row.)
// SH02 (CONTRACT n4:21174, MAIN-RULING n4:21292 (2)): one row per cause the refused turn is told with LEDGER_REFUSAL_LINE, each made on the
// real send route by an owner action while the turn waits at its late submission; the lease's own cause line (ledger-refusal.ts, once per
// refusal) shows the row reached its cause. SH02-CAUSES not tabled here: thread-deny (only a deleted conversation writes it, capture.ts
// captureThreadDeletion: there is no next turn in that thread); tombstone (both owner Forgets, source and record, reach this fence as
// watermark first: probed); retained-budget (BUDGET_REFUSAL_LINE, and release-budget.ts keepOwner keeps owner turns); "denied"/"revoked"
// (no verdict state of that name). COVERED BY THE LEASE CLASS (MAIN-RULING n4:21473 (1)), not open: own-flag deny-line deny-range footprint
// footprint-wide deny-session session-forgotten scope-deny murage-anchor door-epoch pack-ineligible no-lineage thread-not-ready pending
// lookup-error not-built retained-over late-attach. Every lease cause is told at one line (ledger-refusal.ts:83 onLedgerRefused) and fenced
// by one gate that reads no cause (index.ts:3783 filters refusedLeases by thread, :3794 tests closeEnded; grep -n "refusedLeases.set"
// server/index.ts = :3915 :3968 :4076 :4094, none takes a reason), so these two rows run the same lines another cause would. The entry
// points that refuse WITHOUT that gate have their own rows below (C09_ENTRY_ROWS, :21473 (2)).
const SH02_ROWS: ReadonlyArray<readonly [string, string, (bot: { id: string; threadId: string }) => Promise<void>]> = [
  ["directcleanupfail", "withheld:deny-memory", async bot => { expect((await api("PATCH", `/api/bots/${bot.id}`, { section: "Moved before a confirmed close" })).status).toBe(200); }],
  ["directcleanupfail-watermark", "withheld:watermark", async bot => {
    // the owner forgets the refused message itself (its capture, as the Memory screen's Forget does)
    let id: string | undefined;
    await expect.poll(() => { const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true });
      try { id = (db.prepare("SELECT s.id FROM memory_sources s JOIN memory_source_versions v ON v.source_id=s.id AND v.revision=s.revision WHERE s.thread_id=? AND instr(v.payload,?)>0 LIMIT 1").get(bot.threadId, "Refused request") as { id?: string } | undefined)?.id; return Boolean(id); } finally { db.close(); } }, { timeout: 20000, message: "setup: the refused message's capture" }).toBe(true);
    expect((await api("POST", "/api/memory/action", { action: "forget", kind: "source", id })).status).toBe(200);
  }],
];
const causes = () => { const f = join(fixture.info.dataDir, "refusal-causes.log"); return existsSync(f) ? readFileSync(f, "utf8").trim().split("\n").filter(Boolean) : []; };
it.each(SH02_ROWS)("C09 direct the owner's next message after a refused turn whose confirmed close failed its cleanup is answered %s %s", async (variant, cause, move) => {
  // a capture to forget exists only while memory is on; it stays on for the rest of the file (the roster row keeps the earlier mode)
  if (variant !== "directcleanupfail") expect((await api("POST", "/api/memory/action", { action: "configure", mode: "active" })).status).toBe(200);
  log = join(fixture.info.dataDir, variant + ".jsonl"); gate = join(fixture.info.dataDir, variant + "-gate");
  const close = join(fixture.info.dataDir, variant + "-close"), limit = join(fixture.info.dataDir, variant + "-limit"), arm = join(fixture.info.dataDir, "cleanup-fail-arm");
  rmSync(join(fixture.info.dataDir, "native/opencode-tool-limits.json"), { force: true });
  const created = await api("POST", "/api/bots", { name: variant, modelSelection: { instanceId: variant, model: "opencode/mock" } });
  expect(created.status).toBe(201); const bot = created.body.bot;
  expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false })).status).toBe(200);
  await recallReady(bot, bot.threadId);
  expect((await fetch(`${fixture.info.url}/api/bots/${bot.id}/messages`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ threadId: bot.threadId, text: "Refused request" }) })).status).toBe(202);
  await expect.poll(() => existsSync(gate + ".waiting"), { timeout: 20000 }).toBe(true);
  const seen = causes().length;
  await move(bot);
  writeFileSync(gate, "release");
  await expect.poll(() => existsSync(close + ".waiting"), { timeout: 20000 }).toBe(true);
  console.log(`SH02CAUSE ${variant} ${JSON.stringify(causes().slice(seen))}`);
  expect(causes().slice(seen), "setup: the refused turn's cause").toContain(`[memory] ledger refusal cause=${cause}`);
  writeFileSync(arm, "x"); writeFileSync(close, "release");
  const busy = async () => Boolean((await api("GET", "/api/bots?messages=0")).body.bots.find((b: any) => b.id === bot.id)?.busy);
  await expect.poll(busy, { timeout: 30000 }).toBe(false);
  // setup: the confirmed close's cleanup failed (the lease went back into the fence)
  await expect.poll(() => existsSync(arm + ".fired"), { timeout: 15000 }).toBe(true);
  writeFileSync(limit, "200"); rmSync(join(fixture.info.dataDir, "native/opencode-tool-limits.json"), { force: true });
  const messages = async () => (await api("GET", `/api/threads/${bot.threadId}/messages?limit=100`)).body.messages as any[];
  const second = "Owner message after a confirmed close whose cleanup failed";
  expect((await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: second })).status).toBe(202);
  const afterSecond = async () => { const all = await messages(), at = all.findIndex(m => m.role === "user" && m.text === second); return at < 0 ? [] : all.slice(at + 1); };
  await expect.poll(async () => (await afterSecond()).some(m => m.role === "bot"), { timeout: 30000 }).toBe(true);
  await expect.poll(busy, { timeout: 30000 }).toBe(false);
  const said = (await afterSecond()).map(m => `${m.role}:${m.kind}:${m.text ?? m.tool?.name ?? ""}`.slice(0, 140));
  console.log(`C09DIRECT ${JSON.stringify(said)}`);
  expect((await afterSecond()).filter(m => blockedRow(m) || /MEMORY_CONTEXT_REVOKED|could not get ready/.test(JSON.stringify(m))).map(m => m.tool?.name ?? m.memoryNote ?? m.text), "a refusal of the owner's own direct message by the earlier refused turn's lease").toEqual([]);
  expect((await afterSecond()).some(m => m.role === "bot" && m.provenance === "provider" && m.text === "Fixture complete"), `the engine's answer to the owner's message; rows ${JSON.stringify(said)}`).toBe(true);
}, 90000);

// C09 entry points that refuse WITHOUT the lease gate (MAIN-RULING n4:21473 (2)), POST /api/bots/:id/messages on the bot's own thread. A
// turn meets one refusal at that entry point; the refusing site's own cause line (refusal-causes.log) shows the row reached it. Then the
// owner's next message must be answered. (c) the ACP driver's own mount gate (drivers/acp/core.ts "not listed by the engine ... refusing
// this turn", then refuseDirect): words nobody proved (no desktop secret: a non-owner audience keeps murage-memory required) while the
// engine never brings murage-memory up. On this route refuseDirect hands the refusal to the turn's lease (site=lease.ledger), so it never
// logs site=acp-prompt. The arm is gone before the owner's message. (b) has its own row below (doorrefuse); (a), the session continuation
// check, is traced in the lane's SITES.md (ruling (2) last sentence): the first rebuild drops the resumed cursor and its session proof.
const C09_ENTRY_ROWS: ReadonlyArray<readonly [string, string, string]> = [
  ["acpprompt", "(c) ACP driver mount gate refusal", "Murage's MCP servers not listed by the engine"],
];
it.each(C09_ENTRY_ROWS)("C09 entry the owner's next message after a refusal at %s is answered: %s", async (variant, _entry, site) => {
  log = join(fixture.info.dataDir, variant + ".jsonl"); gate = join(fixture.info.dataDir, variant + "-gate");
  const unproven = join(fixture.info.dataDir, variant + "-unproven");
  const created = await api("POST", "/api/bots", { name: variant, modelSelection: { instanceId: variant, model: "opencode/mock" } });
  expect(created.status).toBe(201); const bot = created.body.bot;
  expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false })).status).toBe(200);
  await recallReady(bot, bot.threadId);
  const seen = causes().length;
  writeFileSync(unproven, "murage-memory");
  const messages = async () => (await api("GET", `/api/threads/${bot.threadId}/messages?limit=100`)).body.messages as any[];
  const busy = async () => Boolean((await api("GET", "/api/bots?messages=0")).body.bots.find((b: any) => b.id === bot.id)?.busy);
  expect((await fetch(`${fixture.info.url}/api/bots/${bot.id}/messages`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ threadId: bot.threadId, text: "Refused request at the entry point" }) })).status).toBe(202);
  const driverRefused = () => readFileSync(fixture.info.logPath, "utf8").includes(`thread=${bot.threadId}: ${site}`);
  await expect.poll(driverRefused, { timeout: 60000, message: `setup: the ACP driver's own gate refused the turn (${site})` }).toBe(true);
  await expect.poll(busy, { timeout: 30000 }).toBe(false);
  expect(causes().slice(seen)).toContain("[memory] ledger refusal cause=checking:not-built");
  expect((await messages()).filter(m => m.text === LEDGER_REFUSAL_LINE), "one visible refusal from the ACP mount gate").toHaveLength(1);
  rmSync(unproven, { force: true });
  console.log(`C09ENTRY ${variant} causes ${JSON.stringify(causes().slice(seen))} first ${JSON.stringify((await messages()).map(m => `${m.role}:${m.kind}:${m.text ?? m.tool?.name ?? ""}`.slice(0, 120)))}`);
  const second = "Owner message after a refusal at an entry point";
  expect((await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: second })).status).toBe(202);
  const afterSecond = async () => { const all = await messages(), at = all.findIndex(m => m.role === "user" && m.text === second); return at < 0 ? [] : all.slice(at + 1); };
  await expect.poll(async () => (await afterSecond()).some(m => m.role === "bot"), { timeout: 30000 }).toBe(true);
  await expect.poll(busy, { timeout: 30000 }).toBe(false);
  const said = (await afterSecond()).map(m => `${m.role}:${m.kind}:${m.text ?? m.tool?.name ?? ""}`.slice(0, 140));
  console.log(`C09ENTRY ${variant} second ${JSON.stringify(said)}`);
  expect((await afterSecond()).filter(m => blockedRow(m) || m.text === LEDGER_REFUSAL_LINE || /MEMORY_CONTEXT_REVOKED|could not get ready/.test(JSON.stringify(m))).map(m => m.tool?.name ?? m.memoryNote ?? m.text), "a refusal of the owner's next message after the entry point's refusal").toEqual([]);
  expect((await afterSecond()).some(m => m.role === "bot" && m.provenance === "provider" && m.text === "Fixture complete"), `the engine's answer to the owner's next message; rows ${JSON.stringify(said)}`).toBe(true);
}, 150000);

// C09 entry (c1), the ACP mount relay's own denial (drivers/acp/core.ts "cause=acp-mount-relay-denied": an ingress refusal of a relayed
// call seals the relay with no native error, cli-mount-relay.ts RelayedMount.fail -> relay.seal -> the attach callback). Words nobody
// proved (no desktop secret) reach the engine; the engine holds one tools/call on its relayed murage-memory connection (a non-owner turn
// mounts no agents server) until the owner moves the bot's roster section (the turn's context is gone), then sends it. Then the owner's
// next message must be answered.
it("C09 entry the owner's next message after the ACP mount relay denied a relayed call is answered", async () => {
  const variant = "relaydeny";
  log = join(fixture.info.dataDir, variant + ".jsonl"); gate = join(fixture.info.dataDir, variant + "-gate");
  const call = join(fixture.info.dataDir, variant + "-call");
  const created = await api("POST", "/api/bots", { name: variant, modelSelection: { instanceId: variant, model: "opencode/mock" } });
  expect(created.status).toBe(201); const bot = created.body.bot;
  expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false })).status).toBe(200);
  await recallReady(bot, bot.threadId);
  const seen = causes().length;
  writeFileSync(call + ".arm", "");
  const messages = async () => (await api("GET", `/api/threads/${bot.threadId}/messages?limit=100`)).body.messages as any[];
  const busy = async () => Boolean((await api("GET", "/api/bots?messages=0")).body.bots.find((b: any) => b.id === bot.id)?.busy);
  expect((await fetch(`${fixture.info.url}/api/bots/${bot.id}/messages`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ threadId: bot.threadId, text: "Refused request at the mount relay" }) })).status).toBe(202);
  await expect.poll(() => existsSync(call + ".waiting"), { timeout: 30000, message: "setup: the engine holds its relayed call" }).toBe(true);
  expect((await api("PATCH", `/api/bots/${bot.id}`, { section: "Moved before the relayed call" })).status).toBe(200);
  writeFileSync(call, "go");
  await expect.poll(() => causes().slice(seen).some(line => line.includes("cause=acp-mount-relay-denied")), { timeout: 30000, message: "setup: the mount relay denied the call" }).toBe(true);
  await expect.poll(busy, { timeout: 30000 }).toBe(false);
  expect((await messages()).filter(m => m.text === LEDGER_REFUSAL_LINE), "one visible refusal from the ACP mount relay").toHaveLength(1);
  console.log(`C09ENTRY ${variant} causes ${JSON.stringify(causes().slice(seen))} engine ${JSON.stringify(rows().filter(r => /relay/.test(r.event)))} first ${JSON.stringify((await messages()).map(m => `${m.role}:${m.kind}:${m.text ?? m.tool?.name ?? ""}`.slice(0, 120)))}`);
  const second = "Owner message after the mount relay denied a call";
  expect((await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: second })).status).toBe(202);
  const afterSecond = async () => { const all = await messages(), at = all.findIndex(m => m.role === "user" && m.text === second); return at < 0 ? [] : all.slice(at + 1); };
  await expect.poll(async () => (await afterSecond()).some(m => m.role === "bot"), { timeout: 30000 }).toBe(true);
  await expect.poll(busy, { timeout: 30000 }).toBe(false);
  const said = (await afterSecond()).map(m => `${m.role}:${m.kind}:${m.text ?? m.tool?.name ?? ""}`.slice(0, 140));
  console.log(`C09ENTRY ${variant} second ${JSON.stringify(said)}`);
  expect((await afterSecond()).filter(m => blockedRow(m) || m.text === LEDGER_REFUSAL_LINE || /MEMORY_CONTEXT_REVOKED|could not get ready/.test(JSON.stringify(m))).map(m => m.tool?.name ?? m.memoryNote ?? m.text), "a refusal of the owner's next message after the mount relay's denial").toEqual([]);
  expect((await afterSecond()).some(m => m.role === "bot" && m.provenance === "provider" && m.text === "Fixture complete"), `the engine's answer to the owner's next message; rows ${JSON.stringify(said)}`).toBe(true);
}, 150000);

// Beside C09 entry (b): a status check for a task id this installation has no record of (its receipt is kept for about 48 hours). The owner's own turn
// mounts Murage's agents proxy (a real child, relayed); the engine calls its check_delegation with such an id. The call gets the status route's
// own answer, the turn that made it goes on to its reply, and the owner's next message is answered.
it("C09 entry a status check for a task id with no record answers that call and the owner's turn completes", async () => {
  const variant = "doordeny";
  log = join(fixture.info.dataDir, variant + ".jsonl"); gate = join(fixture.info.dataDir, variant + "-gate");
  const call = join(fixture.info.dataDir, variant + "-call");
  const created = await api("POST", "/api/bots", { name: variant, modelSelection: { instanceId: variant, model: "opencode/mock" } });
  expect(created.status).toBe(201); const bot = created.body.bot;
  expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false })).status).toBe(200);
  await recallReady(bot, bot.threadId);
  const seen = causes().length;
  writeFileSync(gate, "release"); // the fixture engine holds every start after a first prompt until this file exists
  writeFileSync(call + ".arm", ""); writeFileSync(call, "go");
  const messages = async () => (await api("GET", `/api/threads/${bot.threadId}/messages?limit=100`)).body.messages as any[];
  const busy = async () => Boolean((await api("GET", "/api/bots?messages=0")).body.bots.find((b: any) => b.id === bot.id)?.busy);
  for (const text of ["Owner request that checks an old task", "Owner message after the task check"]) {
    expect((await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text })).status).toBe(202);
    const after = async () => { const all = await messages(), at = all.findIndex(m => m.role === "user" && m.text === text); return at < 0 ? [] : all.slice(at + 1); };
    await expect.poll(async () => (await after()).some(m => m.role === "bot"), { timeout: 30000 }).toBe(true);
    await expect.poll(busy, { timeout: 30000 }).toBe(false);
    console.log(`C09ENTRY ${variant} causes ${JSON.stringify(causes().slice(seen))} engine ${JSON.stringify(rows().filter(r => /relay/.test(r.event)))} rows ${JSON.stringify((await after()).map(m => `${m.role}:${m.kind}:${m.text ?? m.tool?.name ?? ""}`.slice(0, 140)))}`);
    expect((await after()).filter(m => blockedRow(m) || m.text === LEDGER_REFUSAL_LINE), "a refusal row in the owner's chat").toEqual([]);
    expect((await after()).some(m => m.role === "bot" && m.provenance === "provider" && m.text === "Fixture complete"), "the engine's answer").toBe(true);
  }
  expect(rows().filter(r => r.event === "relaycall").map(r => `${r.server}:${r.tool}`), "setup: the engine called check_delegation once").toEqual(["agents:check_delegation"]);
  expect(rows().find(r => r.event === "relayanswer")?.answer, "the call's own answer").toContain("unknown task id");
  expect(causes().slice(seen).filter(line => line.includes("ledger refusal"))).toEqual([]);
}, 150000);

// C09 entry (b), the bound consuming-http door (server/index.ts /api/internal/ branch: a bound turn's request on a route the dispatcher has
// not registered -> responseBinding.onLedgerRefused({checking, not-built}) + denyConsumingHttp). The engine calls the relayed agents proxy's
// check_delegation, and the fixture server's hook (see doorrefuse in beforeAll) moves that one real request, with the proxy's own
// credential, to a path no route has. Then the owner's next message must be answered.
it("C09 entry the owner's next message after the bound consuming-http door refused a proxy request is answered", async () => {
  const variant = "doorrefuse";
  log = join(fixture.info.dataDir, variant + ".jsonl"); gate = join(fixture.info.dataDir, variant + "-gate");
  const call = join(fixture.info.dataDir, variant + "-call");
  const created = await api("POST", "/api/bots", { name: variant, modelSelection: { instanceId: variant, model: "opencode/mock" } });
  expect(created.status).toBe(201); const bot = created.body.bot;
  expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false })).status).toBe(200);
  await recallReady(bot, bot.threadId);
  const seen = causes().length;
  writeFileSync(gate, "release");
  writeFileSync(call + ".arm", ""); writeFileSync(call, "go");
  const messages = async () => (await api("GET", `/api/threads/${bot.threadId}/messages?limit=100`)).body.messages as any[];
  const busy = async () => Boolean((await api("GET", "/api/bots?messages=0")).body.bots.find((b: any) => b.id === bot.id)?.busy);
  expect((await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "Owner request whose proxy call the door refuses" })).status).toBe(202);
  await expect.poll(() => rows().some(r => r.event === "relaycall" && r.server === "agents" && r.tool === "check_delegation"), { timeout: 30000, message: "setup: the engine called the agents proxy's check_delegation" }).toBe(true);
  await expect.poll(() => causes().slice(seen).some(line => line.includes("cause=checking:not-built")), { timeout: 30000, message: "setup: the door told the turn's lease (not-built)" }).toBe(true);
  // door-only line: denyConsumingHttp (consuming-turn-response.ts) is its only writer
  await expect.poll(() => causes().slice(seen).some(line => line.includes("cause=consuming-http-denied")), { timeout: 30000, message: "setup: the consuming-http door denied the proxy's request" }).toBe(true);
  expect(readFileSync(fixture.info.logPath, "utf8"), "the door names its place").toContain("site=http.internal:unregistered");
  await expect.poll(busy, { timeout: 30000 }).toBe(false);
  expect((await messages()).filter(m => m.text === LEDGER_REFUSAL_LINE), "one visible refusal from the consuming HTTP door").toHaveLength(1);
  console.log(`C09ENTRY ${variant} causes ${JSON.stringify(causes().slice(seen))} engine ${JSON.stringify(rows().filter(r => /relay/.test(r.event)))} first ${JSON.stringify((await messages()).map(m => `${m.role}:${m.kind}:${m.text ?? m.tool?.name ?? ""}`.slice(0, 120)))}`);
  const second = "Owner message after the door refused a proxy request";
  expect((await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: second })).status).toBe(202);
  const afterSecond = async () => { const all = await messages(), at = all.findIndex(m => m.role === "user" && m.text === second); return at < 0 ? [] : all.slice(at + 1); };
  await expect.poll(async () => (await afterSecond()).some(m => m.role === "bot"), { timeout: 30000 }).toBe(true);
  await expect.poll(busy, { timeout: 30000 }).toBe(false);
  const said = (await afterSecond()).map(m => `${m.role}:${m.kind}:${m.text ?? m.tool?.name ?? ""}`.slice(0, 140));
  console.log(`C09ENTRY ${variant} second ${JSON.stringify(said)}`);
  expect((await afterSecond()).filter(m => blockedRow(m) || m.text === LEDGER_REFUSAL_LINE || /MEMORY_CONTEXT_REVOKED|could not get ready/.test(JSON.stringify(m))).map(m => m.tool?.name ?? m.memoryNote ?? m.text), "a refusal of the owner's next message after the door's refusal").toEqual([]);
  expect((await afterSecond()).some(m => m.role === "bot" && m.provenance === "provider" && m.text === "Fixture complete"), `the engine's answer to the owner's next message; rows ${JSON.stringify(said)}`).toBe(true);
}, 150000);

// C12 direct (MAIN-RULING n4:21133 on :21098): POST /api/bots/:id/messages. A turn on words nobody proved (a non-owner audience) is refused at
// its late submission while the engine still holds its handback; the 5 s close timer ends that id-less close unconfirmed, and the id-less stop
// of the retire is not confirmed either. The handback then names the turn and its own close is unconfirmed (directnohandbacklate) or
// confirmed (directnohandbackok, control). Base: the late case never released the bot (busy stayed true, the owner's messages queued). The
// bot is released within the lease's close wait, the refusal row is shown (STOP-VS-REFUSAL: nothing confirmed), the engine whose close did
// not confirm is not reused, and the owner's next message is answered.
it.each(["directnohandbacklate", "directnohandbackok"])("C12 direct a refused turn whose stop and late handback close cannot confirm releases the bot and the owner's next message is answered %s", async variant => {
  log = join(fixture.info.dataDir, variant + ".jsonl"); gate = join(fixture.info.dataDir, variant + "-gate");
  const handback = join(fixture.info.dataDir, variant + "-handback"), limit = join(fixture.info.dataDir, variant + "-limit");
  rmSync(join(fixture.info.dataDir, "native/opencode-tool-limits.json"), { force: true });
  const created = await api("POST", "/api/bots", { name: variant, modelSelection: { instanceId: variant, model: "opencode/mock" } });
  expect(created.status).toBe(201); const bot = created.body.bot;
  expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false })).status).toBe(200);
  await recallReady(bot, bot.threadId);
  expect((await fetch(`${fixture.info.url}/api/bots/${bot.id}/messages`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ threadId: bot.threadId, text: "Refused before its handback" }) })).status).toBe(202);
  await expect.poll(() => existsSync(gate + ".waiting"), { timeout: 20000 }).toBe(true);
  expect((await api("PATCH", `/api/bots/${bot.id}`, { section: "Moved before a late handback" })).status).toBe(200);
  writeFileSync(gate, "release");
  await expect.poll(() => existsSync(handback + ".waiting"), { timeout: 20000 }).toBe(true);
  // setup: the 5 s close timer ended the id-less close and the retire's id-less stop reached the engine unconfirmed, all before the handback
  await expect.poll(() => existsSync(log + ".stopnoid"), { timeout: 15000 }).toBe(true);
  expect(existsSync(log + ".reset") && readFileSync(log + ".reset", "utf8").split("\n").includes("refused-no-id"), "setup: no retire after an unconfirmed id-less stop").toBe(false);
  const refusedLaunches = rows().filter(r => r.event === "spawn").map(r => r.launchId);
  const pidFile = join(fixture.info.dataDir, variant + "-pids"), refusedPids = readFileSync(pidFile, "utf8").trim().split("\n").map(Number);
  const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
  writeFileSync(handback, "release");
  const busy = async () => Boolean((await api("GET", "/api/bots?messages=0")).body.bots.find((b: any) => b.id === bot.id)?.busy);
  await expect.poll(busy, { timeout: 15000 }).toBe(false);
  const messages = async () => (await api("GET", `/api/threads/${bot.threadId}/messages?limit=100`)).body.messages as any[];
  // STOP-VS-REFUSAL: no Stop was confirmed, so the refused turn shows its refusal row (written at its close). MAIN-RULING n4:21474 (OQ1): the
  // close ends at 5 s before this handback, so that row is the generic refusal line, not the per-engine error: row; exactly one row, and no
  // per-engine error: row (ASTRA n4:21544: counting either kind let the pre-ruling row pass)
  const turnRows = async (row: (m: any) => boolean) => { const all = await messages(), at = all.findIndex(m => m.role === "user" && m.text === "Refused before its handback");
    return all.slice(at + 1).filter(m => m.role === "bot" && row(m)).length; };
  const refusalRows = () => turnRows(m => m.text === LEDGER_REFUSAL_LINE), engineErrorRows = () => turnRows(m => m.tool?.name?.startsWith("error:"));
  await expect.poll(refusalRows, { timeout: 15000 }).toBe(1);
  expect(await engineErrorRows(), "per-engine error: rows of the refused turn (MAIN-RULING n4:21474 OQ1: the generic row instead)").toBe(0);
  // the engine that held the refused turn (its close not confirmed) is closed before the owner sends anything: every process launched for it exits.
  // Its closer is the driver's own settle of the refused turn (acp/core.ts finishTurn: the mount relay's finish ends the engine's tree, and
  // stop() closes the process; either one alone is enough), not the lease's close below
  await expect.poll(() => refusedPids.filter(alive), { timeout: 15000 }).toEqual([]);
  // and the lease's close reached the turn id the late handback named (the engine answered that close unconfirmed)
  if (variant === "directnohandbacklate") expect(existsSync(log + ".closefault"), "the late handback's turn id was interrupted").toBe(true);
  writeFileSync(limit, "200"); rmSync(join(fixture.info.dataDir, "native/opencode-tool-limits.json"), { force: true });
  if (variant === "directnohandbacklate") {
    // LF01: send N meets SR09's fence (the id-less stop not seen closed): refused with one plain row; the stop it starts is let through
    writeFileSync(log + ".noidok", "");
    await fencedOwnerSend(async text => (await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text })).status, messages, "Owner message at the fence", true);
    await expect.poll(noidRetired, { timeout: 20000, message: "setup: the id-less stop was seen closed and the session retired" }).toBe(true);
    await expect.poll(busy, { timeout: 30000 }).toBe(false);
  }
  const second = "Owner message after a refused turn whose late close did not confirm";
  expect((await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: second })).status).toBe(202);
  const afterSecond = async () => { const all = await messages(), at = all.findIndex(m => m.role === "user" && m.text === second); return at < 0 ? [] : all.slice(at + 1); };
  await expect.poll(async () => (await afterSecond()).some(m => m.role === "bot"), { timeout: 30000 }).toBe(true);
  await expect.poll(busy, { timeout: 30000 }).toBe(false);
  const said = (await afterSecond()).map(m => `${m.role}:${m.kind}:${m.text ?? m.tool?.name ?? ""}`.slice(0, 140));
  console.log(`C12 ${variant} ${JSON.stringify(said)}`);
  expect((await afterSecond()).filter(m => blockedRow(m) || /MEMORY_CONTEXT_REVOKED|could not get ready/.test(JSON.stringify(m))).map(m => m.tool?.name ?? m.memoryNote ?? m.text), "a refusal of the owner's own direct message").toEqual([]);
  expect((await afterSecond()).some(m => m.role === "bot" && m.provenance === "provider" && m.text === "Fixture complete"), `the engine's answer to the owner's message; rows ${JSON.stringify(said)}`).toBe(true);
  // still exactly one refusal row once the late close and the owner's turn are over (no second row from the late handback's close)
  expect(await refusalRows(), "refusal rows after the owner's turn").toBe(1);
  expect(await engineErrorRows(), "per-engine error: rows after the late close and the owner's turn").toBe(0);
  // and is never reused: the owner's prompt runs on a later launch
  expect(refusedLaunches, "the owner's prompt is not sent to an engine launched for the refused turn").not.toContain(rows().filter(r => r.event === "prompt").at(-1)?.launchId);
}, 90000);

// C13 (MAIN-RULING n4:21434, _small/DESIGN-C13-1026.md W1): as the C12 rows, but the engine NEVER hands the refused turn's id back (its handback
// gate is never opened), so no id close and no late ticket can ever end that turn. The bot is released within the lease's close wait, the turn
// shows exactly one refusal row (nothing confirmed a Stop) and the owner's next direct message is answered on a later launch. Later turns of
// the instance hand back at once (FAKE_C11_HANDBACK_ONCE). Base f106fb2661: busy never ends.
it("C13 direct a refused turn whose engine never hands its id back releases the bot, shows one refusal row, and the owner's next message is answered", async () => {
  const variant = "directnohandbacknever";
  log = join(fixture.info.dataDir, variant + ".jsonl"); gate = join(fixture.info.dataDir, variant + "-gate");
  const handback = join(fixture.info.dataDir, variant + "-handback"), limit = join(fixture.info.dataDir, variant + "-limit");
  rmSync(join(fixture.info.dataDir, "native/opencode-tool-limits.json"), { force: true });
  const created = await api("POST", "/api/bots", { name: variant, modelSelection: { instanceId: variant, model: "opencode/mock" } });
  expect(created.status).toBe(201); const bot = created.body.bot;
  expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false })).status).toBe(200);
  await recallReady(bot, bot.threadId);
  expect((await fetch(`${fixture.info.url}/api/bots/${bot.id}/messages`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ threadId: bot.threadId, text: "Refused and never handed back" }) })).status).toBe(202);
  await expect.poll(() => existsSync(gate + ".waiting"), { timeout: 20000 }).toBe(true);
  expect((await api("PATCH", `/api/bots/${bot.id}`, { section: "Moved before a handback that never comes" })).status).toBe(200);
  writeFileSync(gate, "release");
  await expect.poll(() => existsSync(handback + ".waiting"), { timeout: 20000 }).toBe(true);
  // setup: the 5 s close timer ended the id-less close and the retire's id-less stop reached the engine unconfirmed; the handback never comes
  await expect.poll(() => existsSync(log + ".stopnoid"), { timeout: 15000 }).toBe(true);
  const refusedLaunches = rows().filter(r => r.event === "spawn").map(r => r.launchId);
  const busy = async () => Boolean((await api("GET", "/api/bots?messages=0")).body.bots.find((b: any) => b.id === bot.id)?.busy);
  await expect.poll(busy, { timeout: 15000 }).toBe(false);
  const messages = async () => (await api("GET", `/api/threads/${bot.threadId}/messages?limit=100`)).body.messages as any[];
  // the turn's refusal row: the per-engine error row or the generic refusal line (DESIGN-C13 T1: the generic row), counted together
  const refusalRows = async () => (await messages()).filter(m => m.role === "bot" && (m.tool?.name?.startsWith("error:") || m.text === LEDGER_REFUSAL_LINE)).map(m => m.id);
  await expect.poll(refusalRows, { timeout: 15000 }).toHaveLength(1);
  writeFileSync(limit, "200"); rmSync(join(fixture.info.dataDir, "native/opencode-tool-limits.json"), { force: true });
  // A5: the owner sees unproven input as a redacted activity, so identify the new refusal by id.
  const [original] = await refusalRows(), seen = new Set((await messages()).map(m => m.id));
  const stops = noidStops(), prompts = rows().filter(r => r.event === "prompt").length;
  expect((await fetch(`${fixture.info.url}/api/bots/${bot.id}/messages`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ threadId: bot.threadId, text: "Non-owner message at the fence" }) })).status).toBe(202);
  await expect.poll(busy, { timeout: 15000 }).toBe(false).catch(() => undefined); expect(await busy(), "A5 the direct non-owner send starts no turn (the bot is released)").toBe(false);
  const fresh = (await messages()).filter(m => !seen.has(m.id) && m.role === "bot" && m.tool);
  expect(fresh.map(m => m.tool), "A5 the direct non-owner gets the existing refusal").toMatchObject([{ name: "error: MEMORY_CONTEXT_REVOKED", ok: false }]);
  expect(noidStops(), "A5 the direct non-owner starts no id-less stop").toBe(stops);
  expect(rows().filter(r => r.event === "prompt").length, "A5 no non-owner prompt reaches the engine").toBe(prompts);
  // LF01: send N meets SR09's fence (the id-less stop not seen closed): refused with one plain row; the stop it starts is let through
  writeFileSync(log + ".noidok", "");
  await fencedOwnerSend(async text => (await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text })).status, messages, "Owner message at the fence", true);
  await expect.poll(noidRetired, { timeout: 20000, message: "setup: the id-less stop was seen closed and the session retired" }).toBe(true);
  await expect.poll(busy, { timeout: 30000 }).toBe(false);
  const second = "Owner message after a refused turn that never handed back";
  expect((await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: second })).status).toBe(202);
  const afterSecond = async () => { const all = await messages(), at = all.findIndex(m => m.role === "user" && m.text === second); return at < 0 ? [] : all.slice(at + 1); };
  await expect.poll(async () => (await afterSecond()).some(m => m.role === "bot"), { timeout: 30000 }).toBe(true);
  await expect.poll(busy, { timeout: 30000 }).toBe(false);
  const said = (await afterSecond()).map(m => `${m.role}:${m.kind}:${m.text ?? m.tool?.name ?? ""}`.slice(0, 140));
  console.log(`C13 ${variant} ${JSON.stringify(said)}`);
  expect((await afterSecond()).filter(m => blockedRow(m) || /MEMORY_CONTEXT_REVOKED|could not get ready/.test(JSON.stringify(m))).map(m => m.tool?.name ?? m.memoryNote ?? m.text), "a refusal of the owner's own direct message").toEqual([]);
  expect((await afterSecond()).some(m => m.role === "bot" && m.provenance === "provider" && m.text === "Fixture complete"), `A3 the engine's answer to the owner's message; rows ${JSON.stringify(said)}`).toBe(true);
  expect(await refusalRows(), "only the original refusal and the non-owner's refusal remain").toEqual([original, fresh[0].id]);
  expect(refusedLaunches, "the owner's prompt is not sent to an engine launched for the refused turn").not.toContain(rows().filter(r => r.event === "prompt").at(-1)?.launchId);
}, 120000);

// C13 W2 (DESIGN-C13 T2, _small/DESIGN-C13-1026.md :81): as W1, but the engine hands the refused turn's id back INSIDE the lease's 5 s close
// wait (the handback gate is opened before the timer ends the id-less close), and the close of that id is unconfirmed (FAKE_C11_CLOSE_FAULT):
// no confirmed() releases the run, so the refused arm of the turn's catch releases it once. The turn shows exactly one refusal row and the
// owner's next direct message is answered on a later launch. Base f106fb2661: busy never ends.
it("C13 W2 direct a refused turn handed back inside the close wait whose id close is unconfirmed releases the bot, shows one row, and the owner's next message is answered", async () => {
  const variant = "directnohandbackinside";
  log = join(fixture.info.dataDir, variant + ".jsonl"); gate = join(fixture.info.dataDir, variant + "-gate");
  const handback = join(fixture.info.dataDir, variant + "-handback"), limit = join(fixture.info.dataDir, variant + "-limit");
  rmSync(join(fixture.info.dataDir, "native/opencode-tool-limits.json"), { force: true });
  const created = await api("POST", "/api/bots", { name: variant, modelSelection: { instanceId: variant, model: "opencode/mock" } });
  expect(created.status).toBe(201); const bot = created.body.bot;
  expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false })).status).toBe(200);
  await recallReady(bot, bot.threadId);
  expect((await fetch(`${fixture.info.url}/api/bots/${bot.id}/messages`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ threadId: bot.threadId, text: "Refused and handed back inside the close wait" }) })).status).toBe(202);
  await expect.poll(() => existsSync(gate + ".waiting"), { timeout: 20000 }).toBe(true);
  expect((await api("PATCH", `/api/bots/${bot.id}`, { section: "Moved before a handback inside the close wait" })).status).toBe(200);
  writeFileSync(gate, "release");
  await expect.poll(() => existsSync(handback + ".waiting"), { timeout: 20000 }).toBe(true);
  // setup: the turn is refused (the engine's submission_refused terminal) before its id is handed back, and the handback then comes at once:
  // the 5 s timer has not ended the id-less close (no id-less stop yet)
  await expect.poll(() => existsSync(log + ".terminal"), { timeout: 4000, interval: 20 }).toBe(true);
  expect(existsSync(log + ".stopnoid"), "setup: the handback opens before the 5 s close timer").toBe(false);
  const refusedLaunches = rows().filter(r => r.event === "spawn").map(r => r.launchId);
  writeFileSync(handback, "release");
  // setup: the close reached the handed-back turn id and the engine answered it unconfirmed
  await expect.poll(() => existsSync(log + ".closefault") && readFileSync(log + ".closefault", "utf8") !== "undefined", { timeout: 15000 }).toBe(true);
  const busy = async () => Boolean((await api("GET", "/api/bots?messages=0")).body.bots.find((b: any) => b.id === bot.id)?.busy);
  await expect.poll(busy, { timeout: 15000 }).toBe(false);
  const messages = async () => (await api("GET", `/api/threads/${bot.threadId}/messages?limit=100`)).body.messages as any[];
  // the turn's refusal row: the handback's per-engine error row or the generic refusal line (DESIGN-C13 T2), counted together
  const refusalRows = async () => { const all = await messages(), at = all.findIndex(m => m.role === "user" && m.text === "Refused and handed back inside the close wait");
    return all.slice(at + 1).filter(m => m.role === "bot" && (m.tool?.name?.startsWith("error:") || m.text === LEDGER_REFUSAL_LINE)).length; };
  // the row is written within the close wait; it is counted exactly once below, after the owner's turn (a second row has had time to land)
  await expect.poll(refusalRows, { timeout: 15000 }).toBeGreaterThan(0);
  console.log(`C13 W2 refused rows ${JSON.stringify((await messages()).filter(m => m.role === "bot").map(m => m.tool?.name ?? m.text))}`);
  writeFileSync(limit, "200"); rmSync(join(fixture.info.dataDir, "native/opencode-tool-limits.json"), { force: true });
  const second = "Owner message after a refused turn handed back inside the close wait";
  expect((await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: second })).status).toBe(202);
  const afterSecond = async () => { const all = await messages(), at = all.findIndex(m => m.role === "user" && m.text === second); return at < 0 ? [] : all.slice(at + 1); };
  await expect.poll(async () => (await afterSecond()).some(m => m.role === "bot"), { timeout: 30000 }).toBe(true);
  await expect.poll(busy, { timeout: 30000 }).toBe(false);
  const said = (await afterSecond()).map(m => `${m.role}:${m.kind}:${m.text ?? m.tool?.name ?? ""}`.slice(0, 140));
  console.log(`C13 ${variant} ${JSON.stringify(said)}`);
  expect((await afterSecond()).filter(m => blockedRow(m) || /MEMORY_CONTEXT_REVOKED|could not get ready/.test(JSON.stringify(m))).map(m => m.tool?.name ?? m.memoryNote ?? m.text), "a refusal of the owner's own direct message").toEqual([]);
  expect((await afterSecond()).some(m => m.role === "bot" && m.provenance === "provider" && m.text === "Fixture complete"), `the engine's answer to the owner's message; rows ${JSON.stringify(said)}`).toBe(true);
  expect(await refusalRows(), "refusal rows after the owner's turn").toBe(1);
  expect(refusedLaunches, "the owner's prompt is not sent to an engine launched for the refused turn").not.toContain(rows().filter(r => r.event === "prompt").at(-1)?.launchId);
}, 120000);

// C13 W4 (DESIGN-C13 T4, deletion 2; JOINT RULING STOP-VS-REFUSAL): as W1, but the owner pressed Stop first and that Stop is still HELD (the
// engine never confirms the id-less stop) when the refused turn's close ends unconfirmed: the Stop is not a fact, so the refusal row is shown.
// Base f106fb2661: busy never ends; with the stopping clause restored the turn ends with neither a row nor a confirmed Stop.
it("C13 direct a refused turn the owner stopped (Stop held) whose engine never hands its id back shows one refusal row and is released", async () => {
  const variant = "directnohandbackstop";
  log = join(fixture.info.dataDir, variant + ".jsonl"); gate = join(fixture.info.dataDir, variant + "-gate");
  const handback = join(fixture.info.dataDir, variant + "-handback"), limit = join(fixture.info.dataDir, variant + "-limit");
  rmSync(join(fixture.info.dataDir, "native/opencode-tool-limits.json"), { force: true });
  const created = await api("POST", "/api/bots", { name: variant, modelSelection: { instanceId: variant, model: "opencode/mock" } });
  expect(created.status).toBe(201); const bot = created.body.bot;
  expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false })).status).toBe(200);
  await recallReady(bot, bot.threadId);
  expect((await fetch(`${fixture.info.url}/api/bots/${bot.id}/messages`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ threadId: bot.threadId, text: "Stopped, refused and never handed back" }) })).status).toBe(202);
  await expect.poll(() => existsSync(gate + ".waiting"), { timeout: 20000 }).toBe(true);
  // the owner's Stop: its id-less stop reaches the engine, which never confirms it (FAKE_C11_NOID_STOP_UNCONFIRMED), so it stays HELD
  const stopping = api("POST", `/api/bots/${bot.id}/interrupt`, { threadId: bot.threadId }).catch(() => undefined);
  await expect.poll(() => existsSync(log + ".stopnoid"), { timeout: 15000 }).toBe(true);
  expect((await api("PATCH", `/api/bots/${bot.id}`, { section: "Moved after a held Stop" })).status).toBe(200);
  writeFileSync(gate, "release");
  await expect.poll(() => existsSync(handback + ".waiting"), { timeout: 20000 }).toBe(true);
  const refusedLaunches = rows().filter(r => r.event === "spawn").map(r => r.launchId);
  const busy = async () => Boolean((await api("GET", "/api/bots?messages=0")).body.bots.find((b: any) => b.id === bot.id)?.busy);
  await expect.poll(busy, { timeout: 15000 }).toBe(false);
  await stopping;
  const messages = async () => (await api("GET", `/api/threads/${bot.threadId}/messages?limit=100`)).body.messages as any[];
  // a fresh bot's thread: the refused turn's row is the generic refusal line (T4); the held Stop's own notice is not a refusal row
  const refusalRows = async () => (await messages()).filter(m => m.role === "bot" && m.text === LEDGER_REFUSAL_LINE).length;
  await expect.poll(refusalRows, { timeout: 15000 }).toBe(1);
  expect((await messages()).some(m => m.tool?.name === PROVIDER_STOP_UNCONFIRMED_LINE), "setup: the owner's Stop stayed held").toBe(true);
  writeFileSync(limit, "200"); rmSync(join(fixture.info.dataDir, "native/opencode-tool-limits.json"), { force: true });
  // LF01: send N meets SR09's fence (the id-less stop not seen closed): refused with one plain row; the stop it starts is let through
  writeFileSync(log + ".noidok", "");
  await fencedOwnerSend(async text => (await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text })).status, messages, "Owner message at the fence", true);
  await expect.poll(noidRetired, { timeout: 20000, message: "setup: the id-less stop was seen closed and the session retired" }).toBe(true);
  await expect.poll(busy, { timeout: 30000 }).toBe(false);
  const second = "Owner message after a held Stop of a refused turn";
  expect((await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: second })).status).toBe(202);
  const afterSecond = async () => { const all = await messages(), at = all.findIndex(m => m.role === "user" && m.text === second); return at < 0 ? [] : all.slice(at + 1); };
  await expect.poll(async () => (await afterSecond()).some(m => m.role === "bot" && m.provenance === "provider" && m.text === "Fixture complete"), { timeout: 30000 }).toBe(true);
  expect(await refusalRows(), "refusal rows after the owner's turn").toBe(1);
  expect(refusedLaunches, "the owner's prompt is not sent to an engine launched for the refused turn").not.toContain(rows().filter(r => r.event === "prompt").at(-1)?.launchId);
}, 120000);

// C13 W3b (_small/DESIGN-C13-1026.md :82, MAIN-RULING n4:21434 one row per trigger): as W1, but the refused turn's late handback (its close
// unconfirmed, as C12 late) comes while the owner's SECOND turn runs: that turn's engine is held at its start (the c11 recovery gate) until the
// late id has been closed. The late handback ends only the refused turn: the owner's turn is answered and the refused turn keeps one row.
// Base f106fb2661: the refused turn is never released (busy).
it("C13 direct a refused turn whose late handback comes while the owner's next turn runs keeps one refusal row and the owner's turn is answered", async () => {
  const variant = "directnohandbacksecond";
  log = join(fixture.info.dataDir, variant + ".jsonl"); gate = join(fixture.info.dataDir, variant + "-gate");
  const handback = join(fixture.info.dataDir, variant + "-handback"), limit = join(fixture.info.dataDir, variant + "-limit");
  rmSync(join(fixture.info.dataDir, "native/opencode-tool-limits.json"), { force: true });
  const created = await api("POST", "/api/bots", { name: variant, modelSelection: { instanceId: variant, model: "opencode/mock" } });
  expect(created.status).toBe(201); const bot = created.body.bot;
  expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false })).status).toBe(200);
  await recallReady(bot, bot.threadId);
  expect((await fetch(`${fixture.info.url}/api/bots/${bot.id}/messages`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ threadId: bot.threadId, text: "Refused, handed back during the next turn" }) })).status).toBe(202);
  await expect.poll(() => existsSync(gate + ".waiting"), { timeout: 20000 }).toBe(true);
  expect((await api("PATCH", `/api/bots/${bot.id}`, { section: "Moved before a handback during the next turn" })).status).toBe(200);
  writeFileSync(gate, "release");
  await expect.poll(() => existsSync(handback + ".waiting"), { timeout: 20000 }).toBe(true);
  await expect.poll(() => existsSync(log + ".stopnoid"), { timeout: 15000 }).toBe(true);
  const busy = async () => Boolean((await api("GET", "/api/bots?messages=0")).body.bots.find((b: any) => b.id === bot.id)?.busy);
  await expect.poll(busy, { timeout: 15000 }).toBe(false);
  const messages = async () => (await api("GET", `/api/threads/${bot.threadId}/messages?limit=100`)).body.messages as any[];
  // MAIN-RULING n4:21474 (OQ1): a handback after the 5 s shows the generic refusal line, never the per-engine error: row (counted apart)
  const refusalRows = async () => { const all = await messages(), at = all.findIndex(m => m.role === "user" && m.text === "Refused, handed back during the next turn");
    return all.slice(at + 1).filter(m => m.role === "bot" && m.text === LEDGER_REFUSAL_LINE).length; };
  await expect.poll(refusalRows, { timeout: 15000 }).toBe(1);
  expect(existsSync(log + ".closefault"), "setup: no id close before the late handback").toBe(false);
  // LF01: send N meets SR09's fence (the id-less stop not seen closed): refused with one plain row; the stop it starts is let through, so
  // N+1 below runs, and the late handback then comes while it runs
  writeFileSync(log + ".noidok", "");
  await fencedOwnerSend(async text => (await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text })).status, messages, "Owner message at the fence", true);
  await expect.poll(noidRetired, { timeout: 20000, message: "setup: the id-less stop was seen closed and the session retired" }).toBe(true);
  await expect.poll(busy, { timeout: 30000 }).toBe(false);
  // the owner's next turn starts on a new launch and is held at its engine's start, so the late handback below comes while it runs
  rmSync(gate, { force: true }); rmSync(gate + ".waiting", { force: true });
  writeFileSync(limit, "200"); rmSync(join(fixture.info.dataDir, "native/opencode-tool-limits.json"), { force: true });
  const second = "Owner message while the refused turn is handed back late";
  expect((await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: second })).status).toBe(202);
  await expect.poll(() => existsSync(gate + ".waiting"), { timeout: 20000, message: "setup: the owner's turn is held at its engine's start" }).toBe(true);
  expect(await busy(), "setup: the owner's turn is running").toBe(true);
  writeFileSync(handback, "release");
  // the late handback's turn id is closed (the engine answers that close unconfirmed) while the owner's turn still runs
  await expect.poll(() => existsSync(log + ".closefault"), { timeout: 15000 }).toBe(true);
  expect(await busy(), "the owner's turn still runs after the late close").toBe(true);
  writeFileSync(gate, "release");
  const afterSecond = async () => { const all = await messages(), at = all.findIndex(m => m.role === "user" && m.text === second); return at < 0 ? [] : all.slice(at + 1); };
  await expect.poll(async () => (await afterSecond()).some(m => m.role === "bot" && m.provenance === "provider" && m.text === "Fixture complete"), { timeout: 30000 }).toBe(true);
  await expect.poll(busy, { timeout: 30000 }).toBe(false);
  const said = (await afterSecond()).map(m => `${m.role}:${m.kind}:${m.text ?? m.tool?.name ?? ""}`.slice(0, 140));
  console.log(`C13 ${variant} ${JSON.stringify(said)}`);
  expect((await afterSecond()).filter(m => blockedRow(m) || m.text === LEDGER_REFUSAL_LINE || m.tool?.name?.startsWith("error:") || /MEMORY_CONTEXT_REVOKED|could not get ready/.test(JSON.stringify(m))).map(m => m.tool?.name ?? m.memoryNote ?? m.text), "a refusal or error row in the owner's turn").toEqual([]);
  expect(await refusalRows(), "refusal rows of the refused turn after the late handback and the owner's turn").toBe(1);
  expect((await messages()).filter(m => m.role === "bot" && m.tool?.name?.startsWith("error:")).length, "per-engine error: rows in the thread").toBe(0);
}, 120000);

// C13 change 4 (DESIGN-C13 section (i), MAIN-RULING n4:21568): the app dies (SIGKILL) and restarts. headers carry the new process's secret.
const killAndRestart = async () => {
  process.kill(fixture.info.pid, "SIGKILL");
  await fixture.restart();
  const proof = await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string };
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
};
// the boot sweep is background work after listen (its note lands up to ~7 s after the start); a wrong note would land within this wait
const sweepWindow = () => new Promise(resolve => setTimeout(resolve, 12000));
// beginAppClose's Stop line of a 1:1 turn (index.ts APP_CLOSED_STOP_REASON, shown through the host-stopped chip)
const APP_CLOSED_LINE = "Murage closed while this was running";

// C13 W5 + W5b (T5): a refused direct turn never handed back, the app killed inside the 5 s close wait. Boot writes the shipped interrupted note
// (MAIN-RULING n4:21474 OQ2) as the turn's one row; a second kill and restart with no new turn writes nothing more; the owner's next message is answered.
it("C13 W5 direct a refused turn never handed back whose app restarts inside the close wait shows one row, once, and the owner's next message is answered", async () => {
  const variant = "directnohandbackrestart";
  log = join(fixture.info.dataDir, variant + ".jsonl"); gate = join(fixture.info.dataDir, variant + "-gate");
  const handback = join(fixture.info.dataDir, variant + "-handback"), limit = join(fixture.info.dataDir, variant + "-limit");
  rmSync(join(fixture.info.dataDir, "native/opencode-tool-limits.json"), { force: true });
  const created = await api("POST", "/api/bots", { name: variant, modelSelection: { instanceId: variant, model: "opencode/mock" } });
  expect(created.status).toBe(201); const bot = created.body.bot;
  expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false })).status).toBe(200);
  await recallReady(bot, bot.threadId);
  const first = "Refused, then the app restarted";
  expect((await fetch(`${fixture.info.url}/api/bots/${bot.id}/messages`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ threadId: bot.threadId, text: first }) })).status).toBe(202);
  await expect.poll(() => existsSync(gate + ".waiting"), { timeout: 20000 }).toBe(true);
  expect((await api("PATCH", `/api/bots/${bot.id}`, { section: "Moved before a restart" })).status).toBe(200);
  writeFileSync(gate, "release");
  await expect.poll(() => existsSync(handback + ".waiting"), { timeout: 20000 }).toBe(true);
  expect(existsSync(log + ".stopnoid"), "setup: the restart comes inside the 5 s close wait").toBe(false);
  await killAndRestart();
  const busy = async () => Boolean((await api("GET", "/api/bots?messages=0")).body.bots.find((b: any) => b.id === bot.id)?.busy);
  await expect.poll(busy, { timeout: 20000 }).toBe(false);
  const messages = async () => (await api("GET", `/api/threads/${bot.threadId}/messages?limit=100`)).body.messages as any[];
  const after = async (text: string) => { const all = await messages(), at = all.findIndex(m => m.role === "user" && m.text === text); return at < 0 ? [] : all.slice(at + 1); };
  // the refused owner line is shown withheld (not as the owner's text), so the turn's rows are counted over this bot's own thread
  const turnRows = async () => (await messages()).filter(m => m.role === "bot" && (m.tool?.name === TURN_INTERRUPTED_NOTE || m.text === LEDGER_REFUSAL_LINE || m.tool?.name?.startsWith("error:"))).length;
  await expect.poll(turnRows, { timeout: 15000 }).toBe(1);
  expect((await messages()).filter(m => m.tool?.name === TURN_INTERRUPTED_NOTE).length, "W5: the one row is the interrupted note").toBe(1);
  // W5b: a second start with no new turn finds the turn not silent (the note is terminal) and writes nothing
  await killAndRestart();
  await expect.poll(busy, { timeout: 20000 }).toBe(false);
  await sweepWindow();
  expect(await turnRows(), "W5b: rows of the refused turn after a second restart").toBe(1);
  await recallReady(bot, bot.threadId);
  writeFileSync(limit, "200"); rmSync(join(fixture.info.dataDir, "native/opencode-tool-limits.json"), { force: true });
  const second = "Owner message after a restart inside the close wait";
  expect((await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: second })).status).toBe(202);
  await expect.poll(async () => (await after(second)).some(m => m.role === "bot" && m.provenance === "provider" && m.text === "Fixture complete"), { timeout: 30000 }).toBe(true);
  expect(await turnRows(), "rows of the refused turn after the owner's turn").toBe(1);
}, 150000);

// C13 W5c (the CLASS, MAIN-RULING n4:21568 (1)): an ordinary owner turn, no refusal, that showed a tool card (a non-text bot row) and was killed
// mid-answer gets the interrupted note under its line on the next start; the owner's next message is answered.
it("C13 W5c an ordinary direct turn killed after a tool card gets the interrupted note and the owner's next message is answered", async () => {
  const variant = "plainrestart";
  log = join(fixture.info.dataDir, variant + ".jsonl"); gate = join(fixture.info.dataDir, variant + "-gate");
  const held = join(fixture.info.dataDir, variant + "-prompt");
  writeFileSync(join(fixture.info.dataDir, variant + "-limit"), "200"); rmSync(join(fixture.info.dataDir, "native/opencode-tool-limits.json"), { force: true });
  const created = await api("POST", "/api/bots", { name: variant, modelSelection: { instanceId: variant, model: "opencode/mock" } });
  expect(created.status).toBe(201); const bot = created.body.bot;
  expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false })).status).toBe(200);
  await recallReady(bot, bot.threadId);
  const first = "Killed after a tool card";
  expect((await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: first })).status).toBe(202);
  await expect.poll(() => existsSync(held + ".waiting"), { timeout: 20000 }).toBe(true);
  const messages = async () => (await api("GET", `/api/threads/${bot.threadId}/messages?limit=100`)).body.messages as any[];
  const after = async (text: string) => { const all = await messages(), at = all.findIndex(m => m.role === "user" && m.text === text); return at < 0 ? [] : all.slice(at + 1); };
  await expect.poll(async () => (await after(first)).some(m => m.role === "bot" && m.kind !== "text"), { timeout: 15000 }).toBe(true);
  expect((await after(first)).filter(m => m.role === "bot" && m.kind === "text").length, "setup: no answer text before the kill").toBe(0);
  await killAndRestart();
  writeFileSync(gate, "release"); writeFileSync(held, "release");
  const busy = async () => Boolean((await api("GET", "/api/bots?messages=0")).body.bots.find((b: any) => b.id === bot.id)?.busy);
  await expect.poll(busy, { timeout: 20000 }).toBe(false);
  const notes = async () => (await after(first)).filter(m => m.role === "bot" && m.tool?.name === TURN_INTERRUPTED_NOTE).length;
  await expect.poll(notes, { timeout: 15000 }).toBe(1);
  await recallReady(bot, bot.threadId);
  const second = "Owner message after the app died mid-answer";
  expect((await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: second })).status).toBe(202);
  await expect.poll(async () => (await after(second)).some(m => m.role === "bot" && m.provenance === "provider" && m.text === "Fixture complete"), { timeout: 30000 }).toBe(true);
  expect(await notes(), "interrupted notes under the killed turn after the owner's turn").toBe(1);
}, 150000);

// An ordinary owner turn of a plain* variant (W5c-W5e) that showed its tool card and is held at its prompt: the owner's line, and the helpers.
const plainTurn = async (variant: string) => {
  log = join(fixture.info.dataDir, variant + ".jsonl"); gate = join(fixture.info.dataDir, variant + "-gate");
  const held = join(fixture.info.dataDir, variant + "-prompt");
  writeFileSync(join(fixture.info.dataDir, variant + "-limit"), "200"); rmSync(join(fixture.info.dataDir, "native/opencode-tool-limits.json"), { force: true });
  const created = await api("POST", "/api/bots", { name: variant, modelSelection: { instanceId: variant, model: "opencode/mock" } });
  expect(created.status).toBe(201); const bot = created.body.bot;
  expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false })).status).toBe(200);
  await recallReady(bot, bot.threadId);
  const messages = async () => (await api("GET", `/api/threads/${bot.threadId}/messages?limit=100`)).body.messages as any[];
  const after = async (text: string) => { const all = await messages(), at = all.findIndex(m => m.role === "user" && m.text === text); return at < 0 ? [] : all.slice(at + 1); };
  const notes = async (text: string) => (await after(text)).filter(m => m.role === "bot" && m.tool?.name === TURN_INTERRUPTED_NOTE).length;
  const busy = async () => Boolean((await api("GET", "/api/bots?messages=0")).body.bots.find((b: any) => b.id === bot.id)?.busy);
  // sends `text` and waits until its turn showed the tool card and is held at its prompt, with no answer text
  const send = async (text: string) => {
    rmSync(held, { force: true }); rmSync(held + ".waiting", { force: true });
    expect((await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text })).status).toBe(202);
    await expect.poll(() => existsSync(held + ".waiting"), { timeout: 20000 }).toBe(true);
    await expect.poll(async () => (await after(text)).some(m => m.role === "bot" && m.kind !== "text"), { timeout: 15000 }).toBe(true);
    expect((await after(text)).filter(m => m.role === "bot" && m.kind === "text").length, "setup: no answer text before the close").toBe(0);
  };
  const answered = async (text: string) => {
    writeFileSync(gate, "release"); writeFileSync(held, "release");
    expect((await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text })).status).toBe(202);
    await expect.poll(async () => (await after(text)).some(m => m.role === "bot" && m.provenance === "provider" && m.text === "Fixture complete"), { timeout: 30000 }).toBe(true);
  };
  return { bot, held, messages, after, notes, busy, send, answered };
};

// C13 W5d (DESIGN-C13 (i) backlog, MAIN-RULING n4:21568 (2)): an owner turn killed after a tool card (noted at the next start), then a later
// owner turn that ENDS with tool cards only (no answer text), then a second kill: the second start writes nothing, never a second note for the
// older turn after the later turn's rows (its attempt is still open, its line is no longer the newest).
it("C13 W5d a later start never notes an older killed turn after a later turn's rows", async () => {
  const t = await plainTurn("plainbacklog"), older = "Older turn killed after a tool card", later = "Later turn answered with a tool result only";
  await t.send(older);
  await killAndRestart();
  writeFileSync(gate, "release");
  await expect.poll(t.busy, { timeout: 20000 }).toBe(false);
  await expect.poll(() => t.notes(older), { timeout: 15000 }).toBe(1);
  await recallReady(t.bot, t.bot.threadId);
  const quiet = join(fixture.info.dataDir, "plainbacklog-quiet"), ended = () => rows().filter(r => r.event === "completed").length;
  writeFileSync(quiet, "1"); writeFileSync(t.held, "release");
  expect((await api("POST", `/api/bots/${t.bot.id}/messages`, { threadId: t.bot.threadId, text: later })).status).toBe(202);
  await expect.poll(ended, { timeout: 30000 }).toBe(1);
  await expect.poll(t.busy, { timeout: 20000 }).toBe(false);
  expect((await t.after(later)).filter(m => m.role === "bot" && m.kind === "text").length, "setup: the later turn ended with no answer text").toBe(0);
  console.log(`C13 W5d later ${JSON.stringify((await t.after(later)).map(m => `${m.role}:${m.kind}:${m.tool?.name ?? m.text ?? ""}`.slice(0, 120)))}`);
  rmSync(quiet);
  await killAndRestart();
  writeFileSync(gate, "release");
  await expect.poll(t.busy, { timeout: 20000 }).toBe(false);
  await sweepWindow();
  expect(await t.notes(later), "W5d: no note after the later turn's rows").toBe(0);
  expect((await t.messages()).filter(m => m.tool?.name === TURN_INTERRUPTED_NOTE).length, "W5d: notes in the thread").toBe(1);
  await recallReady(t.bot, t.bot.threadId);
  await t.answered("Owner message after a killed turn and a quiet one");
}, 180000);

// C13 W5e (CONTROL, DESIGN-C13 (i)): a graceful close (fixture.restart stops the server, beginAppClose) while the turn is held after its tool card:
// the close writes its own Stop line, so the turn is not silent and the next start writes no interrupted note. Expected GREEN on base too.
it("C13 W5e a graceful close mid-answer shows its close line and no interrupted note", async () => {
  const t = await plainTurn("plainclose"), line = "Turn closed gracefully after a tool card";
  await t.send(line);
  await fixture.restart();
  const proof = await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string };
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
  writeFileSync(gate, "release");
  await expect.poll(t.busy, { timeout: 20000 }).toBe(false);
  await sweepWindow();
  const rows = (await t.after(line)).map(m => `${m.role}:${m.kind}:${m.tool?.name ?? m.text ?? ""}`.slice(0, 120));
  console.log(`C13 W5e ${JSON.stringify(rows)}`);
  expect(rows.filter(r => r.includes(APP_CLOSED_LINE)).length, "W5e: the close's own Stop line").toBe(1);
  expect(await t.notes(line), "W5e: no interrupted note after a graceful close").toBe(0);
  await recallReady(t.bot, t.bot.threadId);
  await t.answered("Owner message after a graceful close");
}, 150000);

// C13 W5g (MAIN-RULING n4:21568 (3), DESIGN-C13 (i) parked row): a turn killed after it streamed part of its answer is not silent: the next start
// writes no note saying there is no answer. Expected GREEN on base too (a release row for the silent check).
it("C13 W5g a turn killed after part of its answer text gets no interrupted note", async () => {
  const t = await plainTurn("plaintext"), line = "Turn killed after part of its answer";
  rmSync(t.held, { force: true }); rmSync(t.held + ".waiting", { force: true });
  expect((await api("POST", `/api/bots/${t.bot.id}/messages`, { threadId: t.bot.threadId, text: line })).status).toBe(202);
  await expect.poll(() => existsSync(t.held + ".waiting"), { timeout: 20000 }).toBe(true);
  await expect.poll(async () => (await t.after(line)).some(m => m.role === "bot" && m.kind === "text" && m.text === "Partial answer"), { timeout: 15000 }).toBe(true);
  await killAndRestart();
  writeFileSync(gate, "release");
  await expect.poll(t.busy, { timeout: 20000 }).toBe(false);
  await sweepWindow();
  expect(await t.notes(line), "W5g: no interrupted note after part of an answer").toBe(0);
  await recallReady(t.bot, t.bot.threadId);
  await t.answered("Owner message after a partial answer");
}, 150000);

// C13 W5e (CONTROL, DESIGN-C13 (i) W5e as written): a graceful close (fixture.restart, beginAppClose) INSIDE the refused turn's 5 s close wait,
// before any handback. The close ends the turn with its own row, so the next start writes no interrupted note: one row, the bot released, the
// owner's next message answered. The attempt's state at the next start is logged (M-NOGUARD is RED here only if it is still open).
it("C13 W5e refused a graceful close inside the refused turn's close wait shows one row and no interrupted note", async () => {
  const variant = "directnohandbackclose";
  log = join(fixture.info.dataDir, variant + ".jsonl"); gate = join(fixture.info.dataDir, variant + "-gate");
  const handback = join(fixture.info.dataDir, variant + "-handback"), limit = join(fixture.info.dataDir, variant + "-limit");
  rmSync(join(fixture.info.dataDir, "native/opencode-tool-limits.json"), { force: true });
  const created = await api("POST", "/api/bots", { name: variant, modelSelection: { instanceId: variant, model: "opencode/mock" } });
  expect(created.status).toBe(201); const bot = created.body.bot;
  expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false })).status).toBe(200);
  await recallReady(bot, bot.threadId);
  expect((await fetch(`${fixture.info.url}/api/bots/${bot.id}/messages`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ threadId: bot.threadId, text: "Refused, then the app closed" }) })).status).toBe(202);
  await expect.poll(() => existsSync(gate + ".waiting"), { timeout: 20000 }).toBe(true);
  expect((await api("PATCH", `/api/bots/${bot.id}`, { section: "Moved before a graceful close" })).status).toBe(200);
  writeFileSync(gate, "release");
  await expect.poll(() => existsSync(handback + ".waiting"), { timeout: 20000 }).toBe(true);
  expect(existsSync(log + ".stopnoid"), "setup: the close comes inside the 5 s close wait").toBe(false);
  await fixture.restart();
  const proof = await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string };
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
  const busy = async () => Boolean((await api("GET", "/api/bots?messages=0")).body.bots.find((b: any) => b.id === bot.id)?.busy);
  await expect.poll(busy, { timeout: 20000 }).toBe(false);
  await sweepWindow();
  { const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true });
    console.log(`C13 W5e refused attempt ${JSON.stringify(db.prepare("SELECT a.phase, a.delivery, b.active, b.sealed FROM send_attempts a LEFT JOIN send_attempt_bindings b ON b.attempt_id=a.attempt_id WHERE a.thread_id=?").all(bot.threadId))}`); db.close(); }
  const messages = async () => (await api("GET", `/api/threads/${bot.threadId}/messages?limit=100`)).body.messages as any[];
  const ended = async () => (await messages()).filter(m => m.role === "bot" && (m.tool?.name === TURN_INTERRUPTED_NOTE || m.text === LEDGER_REFUSAL_LINE || m.tool?.name?.startsWith("error:") || Boolean(m.tool?.name?.includes(APP_CLOSED_LINE))));
  console.log(`C13 W5e refused rows ${JSON.stringify((await ended()).map(m => m.tool?.name ?? m.text))}`);
  expect((await ended()).filter(m => m.tool?.name === TURN_INTERRUPTED_NOTE).length, "W5e refused: no interrupted note after a graceful close").toBe(0);
  expect((await ended()).length, "W5e refused: the turn's one row").toBe(1);
  await recallReady(bot, bot.threadId);
  writeFileSync(limit, "200"); rmSync(join(fixture.info.dataDir, "native/opencode-tool-limits.json"), { force: true });
  const second = "Owner message after a graceful close inside the close wait";
  expect((await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: second })).status).toBe(202);
  await expect.poll(async () => { const all = await messages(), at = all.findIndex(m => m.role === "user" && m.text === second); return at >= 0 && all.slice(at + 1).some(m => m.role === "bot" && m.provenance === "provider" && m.text === "Fixture complete"); }, { timeout: 30000 }).toBe(true);
}, 150000);

// Q2 direct, refusal before the engine handed its turn id back (no late-memory ticket: the lease's confirmation is the decision). The row
// waits for the engine's teardown; an owner Stop pressed first leaves no refusal row; without one the row is written exactly once.
it.each(["earlystop", "earlyclose", "earlystopfirst", "earlystopnever", "earlystopheld"])("Q2 direct owner turn whose roster moved before handback is answered once, with no refusal row %s", async variant => {
  log = join(fixture.info.dataDir, variant + ".jsonl"); gate = join(fixture.info.dataDir, variant + "-gate");
  const handback = join(fixture.info.dataDir, variant + "-handback"), teardown = join(fixture.info.dataDir, variant + "-teardown");
  rmSync(join(fixture.info.dataDir, "native/opencode-tool-limits.json"), { force: true });
  const create = async (name: string) => {
    const response = await api("POST", "/api/bots", { name, modelSelection: { instanceId: variant, model: "opencode/mock" } });
    expect(response.status).toBe(201); const bot = response.body.bot;
    expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false })).status).toBe(200); return bot;
  };
  const bot = await create(variant), other = await create(variant + " roster");
  await recallReady(bot, bot.threadId);
  expect((await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "Refused before handback" })).status).toBe(202);
  await expect.poll(() => existsSync(gate + ".waiting"), { timeout: 20000 }).toBe(true);
  const messages = async () => (await api("GET", `/api/threads/${bot.threadId}/messages?limit=100`)).body.messages as any[];
  // MAIN-RULING 2026-11-27T02:36:43Z REMOVAL (board :8085): the owner's own direct turn is sent as built, so a roster move during recovery
  // no longer refuses it. There is no refusal close for an owner Stop to join or to race (the Stop-vs-refusal ordering of the JOINT RULING
  // STOP-VS-REFUSAL is kept by the rows roomstop, roomclose, roomclosenever, roomcloseunconfirmed, directclosenever, directcloseunconfirmed above): the turn is answered once, with no refusal or status row,
  // whatever the handback and teardown hooks of this variant do.
  expect((await api("PATCH", `/api/bots/${other.id}`, { section: "Moved before handback" })).status).toBe(200);
  writeFileSync(gate, "release");
  writeFileSync(handback, "release"); writeFileSync(teardown, "release");
  await expect.poll(async () => (await api("GET", "/api/bots?messages=0")).body.bots.find((b: any) => b.id === bot.id).busy, { timeout: 20000 }).toBe(false);
  await expect.poll(async () => (await messages()).filter(m => m.role === "bot" && m.kind === "text" && m.text === "Fixture complete").length, { timeout: 25000 }).toBe(1);
  const after = await messages();
  expect(after.filter(blockedRow)).toHaveLength(0);
  expect(after.filter(m => m.murage?.kind === "status")).toHaveLength(0);
  expect(JSON.stringify(after)).not.toContain("The original message was submitted.");
  expect(after.filter(m => m.role === "user")).toHaveLength(1);
  expect(rows().filter(r => r.event === "prompt")).toHaveLength(2);
  expect(rows().filter(r => r.event === "completed")).toHaveLength(1);
}, 45000);

// MC63 RULING 09:01Z: a room turn whose recall view stays absent never hangs. It waits the bounded view wait, takes the expiry fallback as
// direct does, and the owner sees the turn proceed (or a card if the fallback forbids it), never silence. The view is held absent for the
// whole turn (every recall read answers "not built yet"); the turn must reach the engine and end within the bound.
it("MC63 capped room: a room turn whose recall view stays absent takes the bounded fallback and is answered", async () => {
  log = join(fixture.info.dataDir, "roomnoview.jsonl");
  const limits = join(fixture.info.dataDir, "native/opencode-tool-limits.json");
  rmSync(limits, { force: true }); await new ToolLimitStore(limits).learn("a".repeat(64), 40, "opencode/mock");
  const created = await api("POST", "/api/bots", { name: "No view member", modelSelection: { instanceId: "roomnoview", model: "opencode/mock" } });
  expect(created.status).toBe(201); const bot = created.body.bot;
  expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false })).status).toBe(200);
  const createdRoom = await api("POST", "/api/groups", { name: "No view room", memberIds: [bot.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: bot.id } } });
  expect(createdRoom.status).toBe(201); const room = createdRoom.body.group;
  const arm = join(fixture.info.dataDir, "noview-arm");
  writeFileSync(arm, "");
  try {
    const sent = Date.now();
    expect((await api("POST", `/api/groups/${room.id}/messages`, { text: "Answer without a view" })).status).toBe(202);
    // the bound: the 300 ms probe schedule plus one held redispatch; 5 s leaves room for the fixture engine, not for a second wait
    await expect.poll(() => rows().filter(r => r.event === "prompt").length, { timeout: 5000 }).toBe(1);
    await expect.poll(async () => (await api("GET", "/api/bots?messages=0")).body.bots.find((b: any) => b.id === bot.id).busy, { timeout: 5000 }).toBe(false);
    expect(Date.now() - sent).toBeLessThan(10000);
    expect(readFileSync(arm + ".reads", "utf8").length).toBeGreaterThan(0);
    const messages = (await api("GET", `/api/threads/${room.threadId}/messages?limit=100`)).body.messages as any[];
    expect(messages.filter(m => m.role === "user")).toHaveLength(1);
    expect(messages.some(m => m.role === "bot" && m.kind === "text")).toBe(true);
    expect(messages.filter(m => m.tool?.name?.startsWith("error:"))).toHaveLength(0);
    expect(existsSync(join(fixture.info.dataDir, "roomnoview-gate.waiting"))).toBe(false);
  } finally { rmSync(arm, { force: true }); }
}, 45000);

it("SETTLE-1 every refused ticket of this file was settled by exactly one path, once", () => {
  const count = (step: string) => { const m = new Map<string, number>(); for (const s of settles()) if (s.step === step) m.set(s.turnId, (m.get(s.turnId) ?? 0) + 1); return m; };
  const registered = count("register"), arms = count("arm"), decides = count("decide");
  expect(registered.size).toBeGreaterThan(0);
  // Every registered identity must occur once in both trace sets, including the terminal fold's tickets.
  expect([...registered].filter(([turnId, n]) => n !== 1 || arms.get(turnId) !== 1 || decides.get(turnId) !== 1)).toEqual([]);
  expect([...arms.keys(), ...decides.keys()].filter(turnId => !registered.has(turnId))).toEqual([]);
});

it("c11-review-3 pinned capped room rebuilds after queueing, notice and refused first fence", async () => {
  expect((await api("PATCH", "/api/config", { features: { roomsQueue: false } })).status).toBe(200);
  log = join(fixture.info.dataDir, "roompinned.jsonl");
  const file = join(fixture.info.dataDir, "native/opencode-tool-limits.json");
  rmSync(file, { force: true }); await new ToolLimitStore(file).learn("a".repeat(64), 40, "opencode/mock");
  const create = async (name: string, instanceId = "roompinned") => {
    const response = await api("POST", "/api/bots", { name, modelSelection: { instanceId, model: "opencode/mock" } });
    expect(response.status).toBe(201); const bot = response.body.bot;
    expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false })).status).toBe(200);
    return bot;
  };
  const bot = await create("Unwritten control"); await create("Unwritten bystander"); const holder = await create("Queue control", "roomqueue");
  const createdRoom = await api("POST", "/api/groups", { name: "Capped room", memberIds: [holder.id, bot.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: holder.id } } });
  expect(createdRoom.status).toBe(201);
  const room = createdRoom.body.group;
  expect((await api("POST", `/api/groups/${room.id}/messages`, { text: "Hold the room queue" })).status).toBe(202);
  const queueGate = join(fixture.info.dataDir, "roomqueue-initial");
  await expect.poll(() => existsSync(queueGate + ".waiting"), { timeout: 10000 }).toBe(true);
  const queued = await api("POST", `/api/groups/${room.id}/messages`, { text: "Rebuild once if unwritten", sendId: "capped_pinned_123456", responderId: bot.id });
  expect(queued.status).toBe(202); expect(queued.body.queued).toBe(true);
  writeFileSync(queueGate, "release");
  const initial = join(fixture.info.dataDir, "roompinned-initial");
  await expect.poll(() => existsSync(initial + ".waiting"), { timeout: 10000 }).toBe(true);
  const { DatabaseSync } = await import("node:sqlite");
  const receipt = () => {
    const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true });
    try { return db.prepare("SELECT phase, terminal_outcome, binding_epoch FROM send_attempts WHERE thread_id=? AND send_id=?").get(room.threadId, "capped_pinned_123456") as { phase: string; terminal_outcome: string | null; binding_epoch: number }; }
    finally { db.close(); }
  };
  const before = receipt();
  expect(before.phase).not.toBe("terminal"); expect(before.binding_epoch).toBeGreaterThanOrEqual(2);
  // A bystander bot's section move no longer moves the room member's authority epoch (authority-epoch.ts: only revocation-relevant writes do), so the late room revoke
  // is driven by a change the room fence still judges: the memory mode moving while the first send is held. The revoke is carried by several redundant fences (removing roomMemoryModeMoved,
  // the pins assert, acceptMemoryReceipt and send-fence.ts:175 together still leaves the row GREEN), so no single product line is claimed; the proof is the trigger NOOP (the mode switch removed turns the row RED here).
  // Epoch narrowing: authority-epoch.ts last changed in 7c40648685 / 6b72418aec (mem-strict, 2026-11-22); the exact commit was not bisected.
  expect((await api("POST", "/api/memory/action", { action: "configure", mode: "off" })).status).toBe(200);
  writeFileSync(initial, "release");
  await expect.poll(() => rows().filter(r => r.event === "prompt").length, { timeout: 20000 }).toBe(1);
  await expect.poll(async () => (await api("GET", "/api/bots?messages=0")).body.bots.find((b: any) => b.id === bot.id).busy, { timeout: 10000 }).toBe(false);
  const messages = (await api("GET", `/api/threads/${room.threadId}/messages?limit=100`)).body.messages as any[];
  expect(messages.filter(m => m.role === "user")).toHaveLength(2);
  expect(messages.filter(m => m.role === "user" && m.sendId === "capped_pinned_123456")).toHaveLength(1);
  expect(messages.some(m => m.role === "bot" && m.kind === "text")).toBe(true);
  expect(messages.some(m => m.role === "bot" && m.kind === "text" && m.from?.botId === bot.id)).toBe(true);
  expect(messages.find(m => m.sendId === "capped_pinned_123456")).toMatchObject({ sendId: "capped_pinned_123456", responderBotId: bot.id });
  expect(messages.filter(m => m.tool?.name?.startsWith("error:"))).toHaveLength(0);
  expect(receipt()).toMatchObject({ phase: "terminal", terminal_outcome: "completed" });
  expect((await api("POST", "/api/memory/action", { action: "configure", mode: "active" })).status).toBe(200);
  expect(receipt().binding_epoch).toBeGreaterThan(before.binding_epoch);
  expect(readFileSync(fixture.info.logPath, "utf8")).toContain(`context revoked at a late submission on thread ${room.threadId}; re-preparing (1 of 2, room member`);
}, 45000);
