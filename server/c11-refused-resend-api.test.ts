import { engineLimitLine } from "../shared/web-read-routing.ts";
import { existsSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, beforeAll, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { REQUIRED_CONTROLS, ToolLimitStore } from "./drivers/acp/opencode-tool-budget.ts";
import { prepareFixtureRecall } from "./testing/recall-ready-fixture.ts";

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
beforeAll(async () => {
  fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: `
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
    const { BUILT_IN_DRIVERS }=await import(${JSON.stringify(pathToFileURL(join(dir, "drivers/builtIn.ts")).href)});
    const { createAcpDriver }=await import(${JSON.stringify(pathToFileURL(join(dir, "drivers/acp/core.ts")).href)});
    const driver=createAcpDriver({driverKind:'c11Fixture',displayName:'C11 fixture',models:{default:'opencode/mock',options:[{id:'opencode/mock',label:'Mock'}]},defaultCli:'unused',nativeSource:'c11.fixture',loginNote:'unused',spawnArgs:()=>[],pickAuthMethod:()=>null,authFailure:'continue',isAuthenticated:()=>true,fluxReach:()=>"elsewhere",mcpListedWait:true,toolBudget:{routeKey:()=> 'a'.repeat(64)},transformEnv:env=>{env.OPENCODE_CONFIG_CONTENT=JSON.stringify({permission:{'*':'ask'}})}});
    const create=driver.create;
    driver.create=async input=>{
      const instance=await create(input),send=instance.adapter.sendTurn.bind(instance.adapter);
      instance.adapter.onEvent(event=>{if(event.type==='turn.completed'&&event.stopReason==='submission_refused')fs.writeFileSync(input.environment.FAKE_C11_LOG+'.terminal','');});
      const interrupt=instance.adapter.interruptTurn.bind(instance.adapter);
      // C11-ROOM: every session retire the engine receives, by its route, and every interrupt that names no turn id
      const reset=instance.adapter.resetSession?.bind(instance.adapter);
      if(reset)instance.adapter.resetSession=async(...args)=>{fs.appendFileSync(input.environment.FAKE_C11_LOG+'.reset',String(args[1]?.route)+'\\n');return reset(...args);};
      instance.adapter.interruptTurn=async(...args)=>{fs.appendFileSync(input.environment.FAKE_C11_LOG+'.stop','x');if(args[1]===undefined){fs.appendFileSync(input.environment.FAKE_C11_LOG+'.stopnoid','x');if(input.environment.FAKE_C11_NOID_STOP_UNCONFIRMED)return {closeConfirmed:false,reason:'stop-failed'};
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
        const value=await send({...turn,...(input.environment.FAKE_C11_UNCONFIRMED?{onEngineWrite:undefined,attemptWritten:undefined}:{})});
        const gate=input.environment.FAKE_C11_HANDBACK;
        // roomnohandback: only the instance's first turn is held at its handback (the refused one); later turns hand back at once
        if(gate&&!fs.existsSync(gate)&&!(input.environment.FAKE_C11_HANDBACK_ONCE&&fs.existsSync(gate+'.waiting'))){fs.writeFileSync(gate+'.waiting','');await new Promise(resolve=>{const poll=setInterval(()=>{if(fs.existsSync(gate)){clearInterval(poll);resolve();}},5);});}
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
    cfg.instances.c11={driver:'c11Fixture',displayName:'C11 fixture',config:{cli:${JSON.stringify(join(dir, "testing/fake-acp-cli.ts"))}},environment:{FAKE_ACP_MODE:'c11-budget',FAKE_C11_LOG:path.join(data,'c11.jsonl'),FAKE_C11_SPEC:JSON.stringify({native:11,limit:40,awaitCatalogExit:true,recoveryGate:path.join(data,'c11-gate'),catalogs:{agents:[...controls,...Array.from({length:40},(_,i)=>'extra'+i)],'murage-memory':[]}})}};
    for(const variant of ['early','confirmed','uncertain','correction','unwritten','duplicate','stopped','teardowncard','concurrentA','concurrentB','restart','retained','refuse','roomunwritten','roompinned','roomqueue','roomconfirmed','roomuncertain','roomstop','roomclose','earlystop','earlyclose','earlystopfirst','earlystopnever','earlystopheld','roomnoview','roomclosenever','roomcloseunconfirmed','directclosenever','directcloseunconfirmed','directcloseheld','roomnohandback','roomnohandbackstuck','roomnohandbackrace','roomnohandbackraceok','roomnohandbacklate']){
      const item=structuredClone(cfg.instances.c11);
      item.environment.FAKE_C11_LOG=path.join(data,variant+'.jsonl');
      const spec=JSON.parse(item.environment.FAKE_C11_SPEC);spec.recoveryGate=path.join(data,variant+'-gate');item.environment.FAKE_C11_SPEC=JSON.stringify(spec);
      if(variant==='concurrentB'){spec.limit=48;item.environment.FAKE_C11_SPEC=JSON.stringify(spec);}
      if(variant==='early')item.environment.FAKE_C11_HANDBACK=path.join(data,'early-handback');
      else if((variant==='uncertain'||variant==='roomuncertain'))item.environment.FAKE_C11_UNCONFIRMED='1';
      else if(variant==='correction'||variant==='unwritten'||variant==='roomunwritten'||variant==='roompinned'||variant==='roomqueue'){if(variant==='correction'){spec.native=14;spec.initialGate=path.join(data,variant+'-initial');}else{spec.initialGate=path.join(data,variant+'-initial');delete spec.recoveryGate;}item.environment.FAKE_C11_SPEC=JSON.stringify(spec);}
      else if(variant==='duplicate')item.environment.FAKE_C11_DUPLICATE='1';
      else if(variant==='stopped'||variant==='teardowncard')item.environment.FAKE_C11_TEARDOWN=path.join(data,variant+'-teardown');
      else if(variant==='roomstop'||variant==='roomclose')item.environment.FAKE_C11_CLOSE_GATE=path.join(data,variant+'-close');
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
      if(variant==='earlystopheld'){item.environment.FAKE_C11_HANDBACK=path.join(data,variant+'-handback');item.environment.FAKE_C11_TEARDOWN=path.join(data,variant+'-teardown');item.environment.FAKE_C11_CLOSE_GATE=path.join(data,variant+'-close');}
      cfg.instances[variant]=item;
    }
    fs.writeFileSync(file,JSON.stringify(cfg));
  ` });
  gate = join(fixture.info.dataDir, "c11-gate"); log = join(fixture.info.dataDir, "c11.jsonl");
  const proof = await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string };
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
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
  if (variant === "roomuncertain") { expect(errors[1].memoryNote).toBe("resend"); expect(errors[1].tool.name).toBe(RESEND_LINE); expect(errors[1].from?.botId).toBe(bot.id); const asked = messages.filter(m => m.role === "user"); expect(asked).toHaveLength(1); expect(errors[1].resendOf).toEqual({ messageId: asked[0].id, threadId: room.threadId, botId: bot.id }); }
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
  await expect.poll(busy, { timeout: 30000 }).toBe(false);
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
// owner through only when that lease had an id). Stuck row: when the engine cannot confirm the id-less stop the session is not retired
// and the fence stays (fail closed: the refused turn's child may still run), so the owner is refused as before c11. Race row: a late
// handback that names the turn while the retire is still pending does not open the fence before the retire ends. Late row: a handback
// that names the turn AFTER the retire failed does not open the fence either (the failed stop proved nothing closed; base let it pass).
it.each([["roomnohandback", true], ["roomnohandbackstuck", false], ["roomnohandbackrace", false], ["roomnohandbackraceok", false], ["roomnohandbacklate", false]] as const)("C11-ROOM the owner's next room message after a member refused before handback, whose close ended with no id, is answered once its session is retired %s", async (variant, retired) => {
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
  const second = "Owner message after a close with no id";
  expect((await api("POST", `/api/groups/${room.id}/messages`, { text: second })).status).toBe(202);
  const afterSecond = async () => { const all = await messages(), at = all.findIndex(m => m.role === "user" && m.text === second); return at < 0 ? [] : all.slice(at + 1); };
  await expect.poll(async () => (await afterSecond()).some(m => m.role === "bot"), { timeout: 30000 }).toBe(true);
  await expect.poll(busy, { timeout: 30000 }).toBe(false);
  const said = (await afterSecond()).map(m => `${m.role}:${m.kind}:${m.text ?? m.tool?.name ?? ""}`.slice(0, 140));
  console.log(`C11ROOM ${variant} ${JSON.stringify(said)}`);
  if (!retired) {
    expect((await afterSecond()).some(m => /could not get ready/.test(JSON.stringify(m))), `the fence stays: the owner is refused; rows ${JSON.stringify(said)}`).toBe(true);
    expect(existsSync(log + ".stopnoid"), "setup: the id-less stop reached the engine").toBe(true);
    expect(existsSync(log + ".reset") && readFileSync(log + ".reset", "utf8").split("\n").includes("refused-no-id"), "no retire after an unconfirmed or still pending id-less stop").toBe(false);
    expect((await afterSecond()).some(m => m.role === "bot" && m.provenance === "provider"), "no engine output on the still-fenced thread").toBe(false);
    writeFileSync(handback, "release"); writeFileSync(join(fixture.info.dataDir, variant + "-noid"), "release");
    return;
  }
  expect((await afterSecond()).filter(m => blockedRow(m) || /MEMORY_CONTEXT_REVOKED|could not get ready/.test(JSON.stringify(m))).map(m => m.tool?.name ?? m.memoryNote ?? m.text), "a refusal of the owner's own room message by the earlier refused turn's lease").toEqual([]);
  expect((await afterSecond()).some(m => m.role === "bot" && m.provenance === "provider" && m.text === "Fixture complete"), `the engine's answer to the owner's message; rows ${JSON.stringify(said)}`).toBe(true);
  // fenced: the refused turn was not rebuilt into the session whose close ended unconfirmed
  expect(readFileSync(fixture.info.logPath, "utf8")).not.toContain(`thread ${room.threadId}; re-preparing`);
  // c11 (a): the refused turn had no id to interrupt, so its thread's engine session is retired (an interrupt naming no turn, then the reset)
  expect(existsSync(log + ".reset") && readFileSync(log + ".reset", "utf8").split("\n").includes("refused-no-id"), "the thread's engine session was retired for the no-id refusal").toBe(true);
  expect(existsSync(log + ".stopnoid"), "the retire stops the thread's engine turn with no id").toBe(true);
  writeFileSync(handback, "release");
}, 90000);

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
