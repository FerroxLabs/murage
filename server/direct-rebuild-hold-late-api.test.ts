// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// DELETION-DRAIN-V2 follow-up 2: the two paths direct-rebuild-hold-api.test.ts leaves out. A routine's turn refused at its send keeps its
// thread while it waits to be rebuilt, and a Stop of that conversation releases it directly: idle at once, nothing started again, and no
// engine interrupt (the held turn has no provider turn, and an interrupt names only the thread). A turn refused at a LATE write (the
// engine handed its id back before the prompt was written, as ACP and Codex do) keeps its thread the same way: a redelivered terminal event
// rebuilds it once, a rebuild refused before its admission frees the thread quietly, and a send in the wait queues behind it. Same fixture
// as direct-rebuild-hold-api.test.ts: 122 seeding audience bulks whose windows stand across starts. Explicit recovery gates keep the tested boundary
// observable even when settle returns early because its write budget is spent.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { OUTSIDE_INPUT_REFUSED_LINE } from "../shared/resend-offer.ts";

const LEGACY_JOBS = 122;
const FIRST_LEGACY_ID = 720001;
const HELD = ["rbroutine"] as const;
const LATE = ["lbtwice", "lbrefuse", "lbqueue", "rblrej", "rblstop", "rblreport", "lbowner"] as const;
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
const login = async () => {
  const proof = await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string };
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
};
const log = () => existsSync(fixture.info.logPath) ? readFileSync(fixture.info.logPath, "utf8") : "";
const count = (text: string, needle: string) => text.split(needle).length - 1;
const messages = async (threadId: string) => (await api("GET", `/api/threads/${threadId}/messages?limit=200`)).messages as any[];
const isReply = (message: any) => message.role === "bot" && message.kind === "text" && message.text === "Hello from late";
const replies = async (threadId: string) => (await messages(threadId)).filter(isReply).length;
const errorLines = (all: any[]) => all.filter(message => String(message.tool?.name ?? "").startsWith("error:")).map(message => String(message.tool.name));
const taskBusy = async (botId: string, threadId: string) => (await api("GET", `/api/bots/${botId}/tasks/${threadId}`)).task?.busy === true;
const dataFile = (name: string) => join(fixture.info.dataDir, name);
const linesOf = (name: string) => existsSync(dataFile(name)) ? readFileSync(dataFile(name), "utf8").trim().split("\n").filter(Boolean) : [];
/** The engine's sendTurn calls on the thread (a dump row without `prompt`), the refused ones included. */
const sends = (instance: string, threadId: string) => linesOf(`${instance}-dump`).map(line => JSON.parse(line)).filter(row => row.threadId === threadId && !row.prompt).length;
const writes = (instance: string, threadId: string) => linesOf(`${instance}-dump`).map(line => JSON.parse(line)).filter(row => row.threadId === threadId && row.prompt).length;
/** Every engine interrupt the instance was asked for on the thread. */
const interrupts = (instance: string, threadId: string) => linesOf(`${instance}-interrupts`).filter(line => line === threadId).length;
/** Every rebuild the server started on the thread: one per refusal it logged, at a send or at a late write. */
const rebuildsLogged = (threadId: string) => count(log(), `during dispatch on thread ${threadId}; re-preparing`) + count(log(), `at a late submission on thread ${threadId}; re-preparing`);

const diagnostic = "Fixture rebuild refused before admission: " + "detail ".repeat(25) + "Action: reconnect the engine and send again.";
const refusalFile = (threadId: string) => join(fixture.info.dataDir, `rebuild-refuse-${threadId}`);
const armRefusal = (threadId: string, hold = false) => writeFileSync(refusalFile(threadId), JSON.stringify({ error: diagnostic, hold }));
const holdRebuild = (threadId: string) => writeFileSync(dataFile("rebuild-wait-" + threadId), "");
const releaseRebuild = async (threadId: string) => {
  writeFileSync(dataFile("rebuild-wait-" + threadId + ".released"), "");
  await expect.poll(() => existsSync(dataFile("rebuild-wait-" + threadId + ".passed")), { timeout: 30000 }).toBe(true);
};
const events = (threadId: string) => {
  const file = join(fixture.info.dataDir, "rebuild-events");
  return existsSync(file) ? readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line)).filter(event => event.threadId === threadId) : [];
};

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

/** HOLD_PREFIX: each send waits, after its prompt was built and before the engine submits it, for its hold file (as in direct-rebuild-hold-api). */
const holds = (instance: string) => {
  let n = 0;
  const file = (k: number) => dataFile(`${instance}-hold-${k}`);
  return {
    async pass(botId: string, threadId: string, revoke?: string) {
      n++;
      await expect.poll(() => existsSync(`${file(n)}.waiting`), { timeout: 60000 }).toBe(true);
      expect(readFileSync(`${file(n)}.waiting`, "utf8")).toBe(threadId);
      if (revoke) await api("PATCH", `/api/bots/${botId}`, { section: revoke });
      writeFileSync(file(n), "");
    },
    idle: () => !existsSync(`${file(n + 1)}.waiting`),
  };
};
/** FAKE_LATE_GATE_EACH: each send hands its id back, then waits before its prompt is written for the instance's gate; a revoke landed in
 * that wait refuses the write (nothing written, the turn settles "submission_refused"). */
const lateGates = (instance: string) => {
  const gate = dataFile(`${instance}-gate`);
  const seen = new Set<string>();
  const waiting = () => { try { return readFileSync(`${gate}.waiting`, "utf8"); } catch { return ""; } };
  return {
    async pass(botId: string, revoke?: string) {
      await expect.poll(() => { const id = waiting(); return id !== "" && !seen.has(id); }, { timeout: 60000 }).toBe(true);
      seen.add(waiting());
      if (revoke) await api("PATCH", `/api/bots/${botId}`, { section: revoke });
      writeFileSync(gate, "");
    },
    /** True while no further send waits at its write. */
    idle: () => { const id = waiting(); return id === "" || seen.has(id); },
  };
};
type Gate = { pass(botId: string, threadId: string): Promise<void>; idle(): boolean };
/** Lets sends through until the thread has `want` replies: a revoke still being walked may refuse a send once more, and its rebuild is let through too. */
const passUntilReply = async (gate: Gate, botId: string, threadId: string, want: number) => {
  for (let attempt = 0; attempt < 3 && await replies(threadId) < want; attempt++) {
    if (attempt) console.log(`[drain-v2 late test] ${threadId}: send refused again, rebuild ${attempt} let through`);
    await gate.pass(botId, threadId);
    await expect.poll(async () => await replies(threadId) >= want || !gate.idle(), { timeout: 60000 }).toBe(true);
  }
  expect(await replies(threadId)).toBe(want);
};
const asGate = (late: ReturnType<typeof lateGates>): Gate => ({ pass: botId => late.pass(botId), idle: late.idle });

const pendingLegacy = () => {
  const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true });
  try { return Number((db.prepare(`SELECT count(*) AS n FROM memory_revoke_jobs j WHERE j.revoke_id BETWEEN ? AND ? AND j.state='seeding'
    AND EXISTS(SELECT 1 FROM memory_deny_pending p WHERE p.revoke_id=j.revoke_id AND p.thread_id='*')`).get(FIRST_LEGACY_ID, FIRST_LEGACY_ID + LEGACY_JOBS - 1) as { n: number }).n); }
  finally { db.close(); }
};
/** 122 audience bulks of an upgrade seed still seeding, whose `*` windows stand across starts (as direct-rebuild-hold-api.test.ts leaves them). */
const ensureLegacyJobs = async () => {
  if (pendingLegacy() < LEGACY_JOBS) {
    const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"));
    db.exec("PRAGMA busy_timeout=10000");
    const root = JSON.stringify({ kind: "bulk", cause: "upgrade-seed" });
    const job = db.prepare("INSERT OR IGNORE INTO memory_revoke_jobs(revoke_id,kind,root,root_lsn,started_lsn,phase,cursor,state) VALUES(?,'bulk',?,1,1,'flow','','seeding')");
    const audience = db.prepare("INSERT OR IGNORE INTO memory_revoke_audience(revoke_id) VALUES(?)");
    const pending = db.prepare("INSERT OR IGNORE INTO memory_deny_pending(thread_id,since_lsn,revoke_id) VALUES('*',1,?)");
    db.exec("BEGIN");
    for (let n = 0; n < LEGACY_JOBS; n++) { const id = FIRST_LEGACY_ID + n; job.run(id, root); audience.run(id); pending.run(id); }
    db.exec("COMMIT");
    db.close();
    await fixture.restart();
    await login();
  }
  expect(pendingLegacy()).toBe(LEGACY_JOBS);
};

const newBot = async (name: string, instanceId: string) => {
  const bot = (await api("POST", "/api/bots", { name, modelSelection: { instanceId, model: "late-1" } })).bot as { id: string; threadId: string };
  await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false });
  return bot;
};
const runById = async (id: string) => (await api("GET", "/api/routines")).runs.find((run: any) => run.id === id);
const startWebhook = async (botId: string, prompt: string) => {
  const { webhook } = await api("POST", "/api/webhooks", { name: "Fixture hook", botId, prompt, runOn: "ember" });
  const { runId } = await api("POST", `/api/webhooks/${webhook.id}/test`, {});
  await expect.poll(async () => Boolean((await runById(runId))?.threadId), { timeout: 30000 }).toBe(true);
  return { runId, threadId: (await runById(runId)).threadId as string };
};
/** Outside-input runs go through the same direct writer but retain its live audience check. */
const refuseLateAndWait = async (instance: string, gate: ReturnType<typeof lateGates>, botId: string, text: string, arm: (threadId: string) => void = () => {}) => {
  const { threadId } = await startWebhook(botId, text);
  arm(threadId);
  await gate.pass(botId, `Revoke before the ${instance} write`);
  const refusals = () => count(log(), `context revoked at a late submission on thread ${threadId}; re-preparing (1 of 2)`);
  await expect.poll(() => refusals() + writes(instance, threadId), { timeout: 30000 }).toBeGreaterThan(0);
  expect({ refused: refusals(), writes: writes(instance, threadId) }).toEqual({ refused: 1, writes: 0 });
  return threadId;
};

describe.skipIf(process.platform === "win32")("DELETION-DRAIN-V2: a routine's refused turn and a turn refused at its late write keep their thread", () => {
  beforeAll(async () => {
    fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: `
      const fs=await import('node:fs'); const path=await import('node:path');
      const {registerHooks}=await import('node:module');
      globalThis.__rebuildLog=event=>fs.appendFileSync(path.join(process.env.MURAGE_DATA_DIR,'rebuild-events'),JSON.stringify(event)+'\\n');
      globalThis.__rebuildWait=async threadId=>{
        const flag=path.join(process.env.MURAGE_DATA_DIR,'rebuild-wait-'+threadId);
        if(!fs.existsSync(flag))return;
        fs.rmSync(flag,{force:true});fs.writeFileSync(flag+'.waiting','');
        await new Promise(resolve=>{const timer=setInterval(()=>{if(!fs.existsSync(flag+'.released'))return;clearInterval(timer);resolve();},10);});
        fs.writeFileSync(flag+'.passed','');
      };
      globalThis.__rebuildRefusal=async threadId=>{
        const flag=path.join(process.env.MURAGE_DATA_DIR,'rebuild-refuse-'+threadId);
        if(!fs.existsSync(flag))return null;
        const plan=JSON.parse(fs.readFileSync(flag,'utf8'));fs.rmSync(flag,{force:true});
        fs.writeFileSync(flag+'.waiting','');
        if(plan.hold)await new Promise(resolve=>{const timer=setInterval(()=>{if(!fs.existsSync(flag+'.released'))return;clearInterval(timer);resolve();},10);});
        globalThis.__rebuildLog({kind:'refused',threadId});
        return plan.error;
      };
      globalThis.__rebuildLateReport=async threadId=>{
        const flag=path.join(process.env.MURAGE_DATA_DIR,'late-report-'+threadId);
        if(!fs.existsSync(flag))return;
        fs.writeFileSync(flag+'.waiting','');
        await new Promise(resolve=>{const timer=setInterval(()=>{if(!fs.existsSync(flag+'.released'))return;clearInterval(timer);resolve();},10);});
        globalThis.__rebuildLog({kind:'report-resumed',threadId});
      };
      registerHooks({load(url,context,next){
        if(!url.endsWith('/server/index.ts'))return next(url,context);
        let source=fs.readFileSync(new URL(url),'utf8');
        const settle='  if (!directRuns.rebuilding(held)) { memoryRefusalCauses.delete(messageId); freeThreadAfterRebuild(held, owner); return { kind: "stopped" }; }';
        if(!source.includes(settle))throw Error('rebuild settle fixture anchor moved');
        source=source.replace(settle,'  await globalThis.__rebuildWait(held.threadId);\\n'+settle);
        const anchor='  const fluxRefusal = providerRoute ? null : fluxSelectionRefusal(model, instance.driverKind);';
        if(!source.includes(anchor))throw Error('rebuild refusal anchor moved');
        source=source.replace(anchor,'  const fluxRefusal = (opts?.rebuildOf !== undefined ? await globalThis.__rebuildRefusal(threadId) : null) ?? (providerRoute ? null : fluxSelectionRefusal(model, instance.driverKind));');
        source=source.replace(/opts\\?\\.onDispatchError\\?\\.\\((message, Object.assign[^;\\n]+)\\);/g,'(globalThis.__rebuildLog({kind:"dispatch-error",threadId,message}), opts?.onDispatchError?.($1));');
        source=source.replace(/opts\\?\\.onDispatchError\\?\\.\\(("turn stopped before dispatch",[^;\\n]+)\\);/g,'(globalThis.__rebuildLog({kind:"dispatch-stopped",threadId}), opts?.onDispatchError?.($1));');
        source=source.replace('  directConversationGenerations.set(conversation, token.generation);','  globalThis.__rebuildLog({kind:"admitted",threadId:run.threadId,generation:run.generation});\\n  directConversationGenerations.set(conversation, token.generation);');
        // A real Stop can land after the helper classified a rejection but before its caller resumes. Hold that promise boundary too.
        const report='.then(outcome => {\\n                  if (outcome.kind === "started") return;';
        if(!source.includes(report))throw Error('late rejection fixture anchor moved');
        source=source.replace(report,report.replace('.then(outcome => {','.then(async outcome => {')+'\\n                  await globalThis.__rebuildLateReport(threadId);');
        return {format:'module-typescript',shortCircuit:true,source};
      }});

      const {BUILT_IN_DRIVERS}=await import(${JSON.stringify(pathToFileURL(join(process.cwd(), "server/drivers/builtIn.ts")).href)});
      const {makeLateTerminalDriver}=await import(${JSON.stringify(pathToFileURL(join(process.cwd(), "server/testing/fake-late-terminal-driver.ts")).href)});
      const runs=await import(${JSON.stringify(pathToFileURL(join(process.cwd(), "server/independent-thread-runs.ts")).href)});
      const dir=process.env.MURAGE_DATA_DIR;
      // Marker budgets stay unchanged. The fixture pause above, not queue progress, makes recovery observable.
      // REFUSE_REBUILD_START: once <dir>/refuse-rebuild-start names a thread, the next admission check of that thread's rebuild
      // (startTurnAdmitting) finds its held run gone, as when a Stop lands in the writer-gate wait before admission (DirectRebuildCancelled)
      const proto=runs.IndependentThreadRuns.prototype, rebuilding=proto.rebuilding;
      // REBUILD_ADMISSIONS: every rebuild that reaches its admission check, by thread (<dir>/rebuild-admissions)
      if(rebuilding)proto.rebuilding=function(owner){
        const held=rebuilding.call(this,owner), flag=path.join(dir,'refuse-rebuild-start'), atAdmission=String(new Error().stack).includes('startTurnAdmitting');
        if(atAdmission)fs.appendFileSync(path.join(dir,'rebuild-admissions'),owner.threadId+'\\n');
        if(!held||!atAdmission||!fs.existsSync(flag)||fs.readFileSync(flag,'utf8')!==owner.threadId)return held;
        fs.rmSync(flag,{force:true});fs.writeFileSync(flag+'.taken',owner.threadId);
        return false;
      };
      const driver=makeLateTerminalDriver();
      const create=driver.create.bind(driver);
      driver.create=async input=>{
        const instance=await create(input);
        const env=input.environment;
        // INTERRUPTS: every engine interrupt the instance is asked for, by thread
        if(env.INTERRUPTS){const interrupt=instance.adapter.interruptTurn.bind(instance.adapter);instance.adapter.interruptTurn=async threadId=>{fs.appendFileSync(env.INTERRUPTS,threadId+'\\n');return interrupt(threadId);};}
        // REDELIVER_REFUSED: a refused write's terminal event reaches every listener twice, as a redelivery does
        if(env.REDELIVER_REFUSED==='1'){const on=instance.adapter.onEvent.bind(instance.adapter);instance.adapter.onEvent=listener=>on((event,source)=>{listener(event,source);if(event.type==='turn.completed'&&event.stopReason==='submission_refused'){fs.appendFileSync(path.join(dir,input.instanceId+'-redelivered'),event.turnId+'\\n');listener(event,source);}});}
        // HOLD_PREFIX: every sendTurn waits, after its prompt was built and before the engine submits it, for <prefix><n>
        if(env.HOLD_PREFIX){
          const send=instance.adapter.sendTurn.bind(instance.adapter); let n=0;
          instance.adapter.sendTurn=async turn=>{
            const base=path.join(dir,env.HOLD_PREFIX+(++n));
            fs.writeFileSync(base+'.waiting',turn.threadId);
            await new Promise(resolve=>{const poll=setInterval(()=>{if(!fs.existsSync(base))return;clearInterval(poll);resolve();},20);});
            return send(turn);
          };
        }
        return instance;
      };
      BUILT_IN_DRIVERS.push(driver);
      const file=path.join(dir,'config.json');const cfg=JSON.parse(fs.readFileSync(file,'utf8'));
      // These lifecycle fixtures need no computer, including during creation: switching the default host off is itself an interrupt.
      cfg.computer={...cfg.computer,defaultForNewBots:'off'};
      // Fenced writes, as in direct-rebuild-hold-api: an unfenced invocation is never replayed (turn-dispatch-guard.ts, 1f30ce22a7), so without them every refusal here is carded, never rebuilt.
      for(const name of ${JSON.stringify(HELD)})cfg.instances[name]={driver:'fakeLateTerminal',environment:{FAKE_LATE_FENCED_WRITES:'1',HOLD_PREFIX:name+'-hold-',INTERRUPTS:path.join(dir,name+'-interrupts'),FAKE_LATE_PLAIN_SESSION:'1',FAKE_LATE_MEMORY_MCP:'1',FAKE_LATE_DUMP:path.join(dir,name+'-dump'),FAKE_LATE_DUMP_FRAME:'1'}};
      for(const name of ${JSON.stringify(LATE)})cfg.instances[name]={driver:'fakeLateTerminal',environment:{FAKE_LATE_FENCED_WRITES:'1',FAKE_LATE_HANDBACK:'1',FAKE_LATE_GATE_EACH:'1',FAKE_LATE_SESSION_GATE:path.join(dir,name+'-gate'),INTERRUPTS:path.join(dir,name+'-interrupts'),FAKE_LATE_DUMP:path.join(dir,name+'-dump'),...(name==='lbtwice'?{REDELIVER_REFUSED:'1'}:{})}};
      fs.writeFileSync(file,JSON.stringify(cfg));
    ` });
    await login();
    await ensureLegacyJobs();
    await api("POST", "/api/memory/action", { action: "configure", mode: "active" });
  }, 120000);
  afterAll(async () => {
    try {
      if (fixture && process.env.REBUILD_REJECTION_EVIDENCE) {
        const prefix = join(process.env.REBUILD_REJECTION_EVIDENCE, "late");
        writeFileSync(prefix + "-fixture-info.json", JSON.stringify(fixture.info, null, 2));
        writeFileSync(prefix + "-server.log", log());
        const eventFile = join(fixture.info.dataDir, "rebuild-events");
        writeFileSync(prefix + "-events.jsonl", existsSync(eventFile) ? readFileSync(eventFile) : "");
        const bots = (await api("GET", "/api/bots?messages=0")).bots;
        writeFileSync(prefix + "-conversations.json", JSON.stringify(await Promise.all(bots.map(async (bot: any) => ({ bot, messages: await messages(bot.threadId) }))), null, 2));
      }
    } finally { await fixture?.close(); }
  });


  it("a late-refused turn whose rebuild is refused before admission shows the card once, then frees the thread", async () => {
    const gate = lateGates("rblrej");
    const bot = await newBot("Late rebuild refused", "rblrej");
    const threadId = await refuseLateAndWait("rblrej", gate, bot.id, "late refusal before rejected rebuild", armRefusal);
    await expect.poll(async () => await taskBusy(bot.id, threadId), { timeout: 30000 }).toBe(false);
    const errors = (await messages(threadId)).filter(message => String(message.tool?.name ?? "").startsWith("error:"));
    expect(errors).toHaveLength(1);
    expect(errors[0].tool.name).toBe(`error: ${OUTSIDE_INPUT_REFUSED_LINE}`);
    expect(errors[0].tool.errorDetails).toContain("MEMORY_CONTEXT_REVOKED (submission_refused)");
    expect(count(log(), `late re-dispatch failed on thread ${threadId}`)).toBe(1);
    expect(sends("rblrej", threadId)).toBe(1);
    expect((await api("POST", `/api/bots/${bot.id}/messages`, { threadId, text: "after rejected late rebuild" })).queued).not.toBe(true);
    await passUntilReply(asGate(gate), bot.id, threadId, 1);
  }, 180000);

  it("a Stop while a late rebuild is refused before admission adds no card", async () => {
    const gate = lateGates("rblstop");
    const bot = await newBot("Late rebuild stopped", "rblstop");
    const threadId = await refuseLateAndWait("rblstop", gate, bot.id, "late refusal before Stop", id => armRefusal(id, true));
    await expect.poll(() => existsSync(refusalFile(threadId) + ".waiting"), { timeout: 30000 }).toBe(true);
    const before = errorLines(await messages(threadId));
    await api("POST", `/api/bots/${bot.id}/interrupt`, { threadId });
    writeFileSync(refusalFile(threadId) + ".released", "");
    await expect.poll(() => events(threadId).some(event => event.kind === "refused"), { timeout: 15000 }).toBe(true);
    await sleep(1000);
    expect(errorLines(await messages(threadId))).toEqual(before);
    expect(count(log(), `late re-dispatch failed on thread ${threadId}`)).toBe(0);
    expect(await taskBusy(bot.id, threadId)).toBe(false);
    expect(sends("rblstop", threadId)).toBe(1);
    expect((await api("POST", `/api/bots/${bot.id}/messages`, { threadId, text: "after late rebuild Stop" })).queued).not.toBe(true);
    await passUntilReply(asGate(gate), bot.id, threadId, 1);
  }, 180000);


  it("a Stop after a late rebuild rejects but before its report adds no card", async () => {
    const gate = lateGates("rblreport");
    const bot = await newBot("Stop before late report", "rblreport");
    const threadId = await refuseLateAndWait("rblreport", gate, bot.id, "late rejection before report Stop", id => {
      writeFileSync(dataFile("late-report-" + id), "");
      armRefusal(id);
    });
    const flag = dataFile("late-report-" + threadId);
    await expect.poll(() => existsSync(flag + ".waiting"), { timeout: 30000 }).toBe(true);
    const before = errorLines(await messages(threadId));
    await api("POST", `/api/bots/${bot.id}/interrupt`, { threadId });
    writeFileSync(flag + ".released", "");
    await expect.poll(() => events(threadId).some(event => event.kind === "report-resumed"), { timeout: 15000 }).toBe(true);
    await sleep(1000);
    expect(errorLines(await messages(threadId))).toEqual(before);
    expect(count(log(), `late re-dispatch failed on thread ${threadId}`)).toBe(0);
    expect(await taskBusy(bot.id, threadId)).toBe(false);
    expect(sends("rblreport", threadId)).toBe(1);
    // Disarm the report barrier before the next ordinary turn.
    writeFileSync(flag + ".released", "");
    expect((await api("POST", `/api/bots/${bot.id}/messages`, { threadId, text: "after stopped late report" })).queued).not.toBe(true);
    await passUntilReply(asGate(gate), bot.id, threadId, 1);
  }, 180000);

  // Follow-up 1: a routine's Stop cancels the run before its interrupt, and cancelDirectTurnDispatch moved the held run to "stopping"; the
  // interrupt then asked the engine to stop a thread with no provider turn, and the thread read as working until the settle ended.
  it("routine: a Stop of a routine turn waiting to be rebuilt frees the thread at once, starts nothing and asks the engine for no interrupt", async () => {
    const hold = holds("rbroutine");
    const bot = await newBot("Routine stopped in the wait", "rbroutine");
    const first = await startWebhook(bot.id, "Please answer briefly.");
    await passUntilReply(hold, bot.id, first.threadId, 1);
    await expect.poll(async () => (await runById(first.runId)).status, { timeout: 30000 }).toBe("completed");
    // External deliveries have separate tasks (routines.ts tick); Stop must release the second run's own task.
    const { runId, threadId } = await startWebhook(bot.id, "Please answer this delivery.");
    expect(threadId).not.toBe(first.threadId);
    holdRebuild(threadId);
    await hold.pass(bot.id, threadId, "Revoke before the routine submission");
    const refusals = () => count(log(), `context revoked during dispatch on thread ${threadId}; re-preparing (1 of 2)`);
    await expect.poll(() => refusals() + writes("rbroutine", threadId), { timeout: 30000 }).toBeGreaterThan(0);
    expect({ refused: refusals(), writes: writes("rbroutine", threadId) }).toEqual({ refused: 1, writes: 0 });
    const sent = sends("rbroutine", threadId), asked = interrupts("rbroutine", threadId);
    await sleep(500);
    expect(await taskBusy(bot.id, threadId)).toBe(true);
    expect(await runById(runId)).toMatchObject({ status: "running", threadId });
    // the Stop the conversation's own button sends: the routine branch of the thread interrupt
    const stoppedAt = Date.now();
    await api("POST", `/api/bots/${bot.id}/interrupt`, { threadId });
    // idle at once, well inside the fixture recovery pause the refused turn still waits for
    await expect.poll(async () => await taskBusy(bot.id, threadId), { timeout: 1500, interval: 100 }).toBe(false);
    expect(Date.now() - stoppedAt).toBeLessThan(2500);
    expect((await runById(runId)).status).toBe("cancelled");
    await releaseRebuild(threadId);
    // past the fixture recovery pause: the rebuild never reached the engine, and the engine was never asked to stop this thread
    await sleep(7000);
    expect(hold.idle()).toBe(true);
    expect(sends("rbroutine", threadId)).toBe(sent);
    expect(interrupts("rbroutine", threadId)).toBe(asked);
    const all = await messages(threadId);
    expect(all.filter(isReply)).toHaveLength(0);
    expect(await replies(first.threadId)).toBe(1);
    expect(errorLines(all)).toEqual([]);
    expect(await taskBusy(bot.id, threadId)).toBe(false);
  }, 180000);

  // Astra diff-confirm High: a redelivered fold of the refused write's terminal event found the run held for the rebuild and released it,
  // or started a second rebuild beside the first.
  it("late write: a redelivered terminal event of the refused write rebuilds it once, replies once and shows no card", async () => {
    const gate = lateGates("lbtwice");
    const bot = await newBot("Refused late, delivered twice", "lbtwice");
    let setupInterrupts = 0;
    const threadId = await refuseLateAndWait("lbtwice", gate, bot.id, "the question refused at its late write", thread => {
      setupInterrupts = interrupts("lbtwice", thread);
      holdRebuild(thread);
    });
    await expect.poll(() => linesOf("lbtwice-redelivered").length, { timeout: 10000 }).toBeGreaterThanOrEqual(1);
    // the redelivery released nothing: the thread still reads as working, and nothing new reached the engine in the wait
    await sleep(1000);
    expect(await taskBusy(bot.id, threadId)).toBe(true);
    expect(gate.idle()).toBe(true);
    await releaseRebuild(threadId);
    await passUntilReply(asGate(gate), bot.id, threadId, 1);
    await expect.poll(async () => await taskBusy(bot.id, threadId), { timeout: 15000 }).toBe(false);
    await sleep(1500);
    expect(gate.idle()).toBe(true);
    // one send per rebuild the server logged, and one rebuild per refusal: the redelivery started no second one (not even one that would
    // have died at its admission, the held run already taken over)
    expect(sends("lbtwice", threadId)).toBe(1 + rebuildsLogged(threadId));
    expect(linesOf("rebuild-admissions").filter(line => line === threadId)).toHaveLength(rebuildsLogged(threadId));
    const all = await messages(threadId);
    expect(all.filter(isReply)).toHaveLength(1);
    expect(errorLines(all)).toEqual([]);
    expect(interrupts("lbtwice", threadId)).toBe(setupInterrupts);
  }, 180000);

  it("late write: a rebuild refused before its admission frees the thread quietly, and the send queued behind it then runs", async () => {
    const gate = lateGates("lbrefuse");
    const bot = await newBot("Refused late, rebuild refused", "lbrefuse");
    const threadId = await refuseLateAndWait("lbrefuse", gate, bot.id, "the question whose rebuild is refused", holdRebuild);
    writeFileSync(dataFile("refuse-rebuild-start"), threadId);
    await sleep(500);
    expect(await taskBusy(bot.id, threadId)).toBe(true);
    // a send in the wait queues behind the held turn
    const second = await api("POST", `/api/bots/${bot.id}/messages`, { threadId, text: "the question queued behind it" });
    expect(second.queued).toBe(true);
    await releaseRebuild(threadId);
    // the rebuild meets its admission check with the hold gone: refused, the thread freed, and the queued send takes it
    await expect.poll(() => existsSync(dataFile("refuse-rebuild-start.taken")), { timeout: 30000 }).toBe(true);
    expect(readFileSync(dataFile("refuse-rebuild-start.taken"), "utf8")).toBe(threadId);
    await expect.poll(() => !gate.idle(), { timeout: 30000 }).toBe(true);
    // the queued send keeps the thread working while it runs
    expect(await taskBusy(bot.id, threadId)).toBe(true);
    await passUntilReply(asGate(gate), bot.id, threadId, 1);
    await expect.poll(async () => await taskBusy(bot.id, threadId), { timeout: 15000 }).toBe(false);
    // the refused rebuild never reached the engine: the refused send, then the queued one and its own rebuilds
    expect(sends("lbrefuse", threadId)).toBe(1 + rebuildsLogged(threadId));
    const all = await messages(threadId);
    // a quiet stop: the one reply is the queued question's, and no card
    expect(all.filter(isReply)).toHaveLength(1);
    const queuedAt = all.findIndex(message => message.role === "user" && message.text === "the question queued behind it");
    expect(queuedAt).toBeGreaterThanOrEqual(0);
    expect(all.slice(queuedAt + 1).some(isReply)).toBe(true);
    expect(errorLines(all)).toEqual([]);
    expect(count(log(), `late re-dispatch failed on thread ${threadId}`)).toBe(0);
  }, 180000);

  it("late write: a send in the wait stays queued behind the refused turn, which is rebuilt and answered first", async () => {
    const gate = lateGates("lbqueue");
    const bot = await newBot("Refused late, second send", "lbqueue");
    const threadId = await refuseLateAndWait("lbqueue", gate, bot.id, "the question refused first", holdRebuild);
    const second = await api("POST", `/api/bots/${bot.id}/messages`, { threadId, text: "a second question" });
    expect(second.queued).toBe(true);
    // nothing reached the engine for the second send while the first waits, and the thread reads as working throughout
    await sleep(1000);
    expect(gate.idle()).toBe(true);
    expect(await taskBusy(bot.id, threadId)).toBe(true);
    await releaseRebuild(threadId);
    // the rebuild answers the first question before the queued one starts
    await passUntilReply(asGate(gate), bot.id, threadId, 1);
    const first = await messages(threadId);
    const firstAt = first.findIndex(message => message.role === "user" && message.automation?.kind === "webhook" &&
      message.text?.includes("[USER-CONFIGURED WEBHOOK INSTRUCTIONS]\nthe question refused first\n[/USER-CONFIGURED WEBHOOK INSTRUCTIONS]"));
    expect(firstAt).toBeGreaterThanOrEqual(0);
    expect(first.slice(firstAt + 1).some(isReply)).toBe(true);
    // then the queued send, which keeps the thread working until it is answered
    await passUntilReply(asGate(gate), bot.id, threadId, 2);
    await expect.poll(async () => await taskBusy(bot.id, threadId), { timeout: 15000 }).toBe(false);
    expect(sends("lbqueue", threadId)).toBe(2 + rebuildsLogged(threadId));
    expect(errorLines(await messages(threadId))).toEqual([]);
  }, 180000);
  it("the owner's direct turn is written once after the same section edit and creates no refusal card", async () => {
    const gate = lateGates("lbowner");
    const { id, threadId } = await newBot("Owner write", "lbowner");
    await api("POST", `/api/bots/${id}/messages`, { threadId, text: "The owner's question" });
    await gate.pass(id, "Revoke before the owner write");
    await expect.poll(() => writes("lbowner", threadId) + rebuildsLogged(threadId), { timeout: 15000 }).toBeGreaterThan(0);
    expect(writes("lbowner", threadId)).toBe(1);
    await expect.poll(async () => taskBusy(id, threadId), { timeout: 15000 }).toBe(false);
    expect(sends("lbowner", threadId)).toBe(1);
    const all = await messages(threadId);
    expect(all.filter(isReply)).toHaveLength(1);
    expect(errorLines(all)).toEqual([]);
    expect(rebuildsLogged(threadId)).toBe(0);
  }, 90000);

});
