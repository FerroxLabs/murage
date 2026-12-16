// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// DELETION-DRAIN-V2 (Grok r4): a direct turn refused at its send over memory, proven unwritten, waits for the revoke walk to settle and is
// then rebuilt (index.ts rebuildRefusedDirectTurn). Through that wait the refused turn keeps the thread ("rebuilding"), so the thread reads
// as working: a conversation delete and a bot delete are refused as for any working turn, a Stop ends it with nothing started, a second send
// queues behind it, and a restart in the wait leaves the thread free. These run the real server with the fixture engine
// (server/testing/fake-late-terminal-driver.ts) over a data dir holding 122 legacy audience jobs that stay pending (their frontier node does
// not parse), so every settle before a rebuild waits its full REDISPATCH_SETTLE_MS: the window each test acts in.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";

const LEGACY_JOBS = 122;
const FIRST_LEGACY_ID = 710001;
const INSTANCES = ["rbdel", "rbbot", "rbstop", "rbsend", "rbcrash", "rbrej", "rbrejq", "rbrejstop", "rbrun", "rbrejcb", "rbcleanup", "rbpublish", "rbroutine"] as const;
let fixture: VerificationServer, headers: Record<string, string>;
const raw = async (method: string, path: string, body?: unknown, proven = true) => {
  const response = await fetch(`${fixture.info.url}${path}`, { method, headers: { "content-type": "application/json", ...(proven ? headers : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: response.status, body: await response.json().catch(() => ({})) as any };
};
const api = async (method: string, path: string, body?: unknown, proven = true) => {
  const response = await raw(method, path, body, proven);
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
const dumpOf = (instance: string) => join(fixture.info.dataDir, `${instance}-dump`);
const dispatches = (instance: string, threadId: string) => existsSync(dumpOf(instance))
  ? readFileSync(dumpOf(instance), "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line)).filter(row => row.threadId === threadId).length : 0;
const holdFile = (instance: string, n: number) => join(fixture.info.dataDir, `${instance}-hold-${n}`);

const diagnostic = "Fixture rebuild refused before admission: " + "detail ".repeat(25) + "Action: reconnect the engine and send again.";
const refusalFile = (threadId: string) => join(fixture.info.dataDir, `rebuild-refuse-${threadId}`);
const armRefusal = (threadId: string, hold = false) => writeFileSync(refusalFile(threadId), JSON.stringify({ error: diagnostic, hold }));
const events = (threadId: string) => {
  const file = join(fixture.info.dataDir, "rebuild-events");
  return existsSync(file) ? readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line)).filter(event => event.threadId === threadId) : [];
};

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

/** The instance's sends, in order: each waits after its prompt was built and before the engine submits it for its hold file. */
const holds = (instance: string) => {
  let n = 0;
  return {
    /** Lets the next send through, after landing a revoke on the bot when asked (the fence then refuses it, proven unwritten). */
    async pass(botId: string, threadId: string, revoke?: string) {
      n++;
      await expect.poll(() => existsSync(`${holdFile(instance, n)}.waiting`), { timeout: 60000 }).toBe(true);
      expect(readFileSync(`${holdFile(instance, n)}.waiting`, "utf8")).toBe(threadId);
      if (revoke) await api("PATCH", `/api/bots/${botId}`, { section: revoke });
      writeFileSync(holdFile(instance, n), "");
    },
    /** The refused send's rebuild reached the engine's hold point for this thread exactly once: the next send waits there, no second one yet. */
    async rebuilt(threadId: string) {
      await expect.poll(() => existsSync(`${holdFile(instance, n + 1)}.waiting`), { timeout: 30000 }).toBe(true);
      expect(readFileSync(`${holdFile(instance, n + 1)}.waiting`, "utf8")).toBe(threadId);
      expect(existsSync(`${holdFile(instance, n + 2)}.waiting`)).toBe(false);
    },
    /** True while no further send has reached the engine. */
    idle: () => !existsSync(`${holdFile(instance, n + 1)}.waiting`),
  };
};

const pendingLegacy = () => {
  const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true });
  try { return Number((db.prepare(`SELECT count(*) AS n FROM memory_revoke_jobs WHERE revoke_id BETWEEN ? AND ? AND (state='active' OR (state='folded' AND revoke_id IN
    (SELECT f.old_id FROM memory_revoke_fold f JOIN memory_revoke_jobs b ON b.revoke_id=f.bulk_id WHERE b.state IN ('active','seeding'))))`).get(FIRST_LEGACY_ID, FIRST_LEGACY_ID + LEGACY_JOBS - 1) as { n: number }).n); }
  finally { db.close(); }
};
/** What 1.0.2 left for 122 receipt flips (as memory-revoke-storm-api.test.ts leaves them): audience-only jobs no walk can finish. */
const leaveLegacyJobs = async () => {
  const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"));
  db.exec("PRAGMA busy_timeout=10000");
  const root = JSON.stringify({ kind: "receipt", bundleId: "legacy-receipt", cause: "receipt-revoked" });
  const job = db.prepare("INSERT OR IGNORE INTO memory_revoke_jobs(revoke_id,kind,root,root_lsn,started_lsn,phase,cursor,state) VALUES(?,'receipt',?,1,1,'mark','','active')");
  const audience = db.prepare("INSERT OR IGNORE INTO memory_revoke_audience(revoke_id) VALUES(?)");
  const pending = db.prepare("INSERT OR IGNORE INTO memory_deny_pending(thread_id,since_lsn,revoke_id) VALUES('*',1,?)");
  const frontier = db.prepare("INSERT OR IGNORE INTO memory_revoke_frontier(revoke_id,seq,node) VALUES(?,1,'{unreadable')");
  db.exec("BEGIN");
  for (let n = 0; n < LEGACY_JOBS; n++) { const id = FIRST_LEGACY_ID + n; job.run(id, root); audience.run(id); pending.run(id); frontier.run(id); }
  db.exec("COMMIT");
  db.close();
  await fixture.restart();
  await login();
};
const ensureLegacyJobs = async () => { if (pendingLegacy() < LEGACY_JOBS) await leaveLegacyJobs(); expect(pendingLegacy()).toBe(LEGACY_JOBS); };

const newBot = async (name: string, instanceId: string) => {
  const bot = (await api("POST", "/api/bots", { name, modelSelection: { instanceId, model: "late-1" } })).bot as { id: string; threadId: string };
  await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false });
  return bot;
};
/** A second conversation of the bot, and the thread that is NOT the bot's current one (the one a bot-level cancel never named). */
const secondThread = async (botId: string) => {
  await api("POST", `/api/bots/${botId}/tasks`, { title: "Another conversation" });
  const bot = (await api("GET", "/api/bots?messages=0")).bots.find((candidate: any) => candidate.id === botId);
  const tasks = (await api("GET", `/api/bots/${botId}/tasks`)).tasks as Array<{ threadId: string }>;
  const other = tasks.map(task => task.threadId).find(threadId => threadId !== bot.threadId);
  expect(other).toBeTruthy();
  return { current: bot.threadId as string, other: other! };
};
/** Lets a send through until its reply lands: a revoke still being walked may refuse it once more, and its rebuild is let through too. */
const passUntilReply = async (hold: ReturnType<typeof holds>, botId: string, threadId: string, want: number) => {
  for (let attempt = 0; attempt < 3 && await replies(threadId) < want; attempt++) {
    if (attempt) console.log(`[drain-v2 test] ${threadId}: send refused again, rebuild ${attempt} let through`);
    await hold.pass(botId, threadId);
    await expect.poll(async () => await replies(threadId) >= want || !hold.idle(), { timeout: 60000 }).toBe(true);
  }
  expect(await replies(threadId)).toBe(want);
};
/** An answered first turn, then the question the fence refuses at its send: resolved once the refused turn waits to be rebuilt. */
const refuseAndWait = async (instance: string, hold: ReturnType<typeof holds>, botId: string, threadId: string, sendId?: string) => {
  await api("POST", `/api/bots/${botId}/messages`, { threadId, text: "an earlier question" });
  await passUntilReply(hold, botId, threadId, 1);
  await expect.poll(async () => await taskBusy(botId, threadId), { timeout: 15000 }).toBe(false);
  // The owner's own send is judged when built (db432d6b74); a non-owner send is still judged by the disclosure check
  // (memory/disclosures.ts assertMemoryDisclosureCurrent), which both the send fence and the dispatch writer run.
  await api("POST", `/api/bots/${botId}/messages`, { threadId, text: "the question refused at its send", sendId }, false);
  await hold.pass(botId, threadId, `Revoke before the ${instance} submission`);
  // the revoked send was refused before the engine took it; its rebuild is held at the test's rebuild gate, or else is the one send now
  // waiting at the engine's hold point. Either way it re-prepared once and cites nothing revoked.
  const gate = join(fixture.info.dataDir, `rebuild-wait-${threadId}`);
  const rebuilding = () => existsSync(gate) ? existsSync(gate + ".waiting") : !hold.idle();
  await expect.poll(async () => rebuilding() || await replies(threadId) > 1, { timeout: 30000 }).toBe(true);
  expect(await replies(threadId)).toBe(1);
  if (existsSync(gate)) {
    expect(hold.idle()).toBe(true);
  } else await hold.rebuilt(threadId);
  expect(count(log(), `context revoked during dispatch on thread ${threadId} after`)).toBe(0);
  // the sends that reached the engine so far, the refused one included
  return dispatches(instance, threadId);
};

describe.skipIf(process.platform === "win32")("DELETION-DRAIN-V2: a refused direct turn keeps its thread until it is rebuilt", () => {
  beforeAll(async () => {
    fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: `
      const fs=await import('node:fs'); const path=await import('node:path');
      const {registerHooks}=await import('node:module');
      globalThis.__rebuildLog=event=>fs.appendFileSync(path.join(process.env.MURAGE_DATA_DIR,'rebuild-events'),JSON.stringify(event)+'\\n');
      globalThis.__rebuildRefusal=async threadId=>{
        const flag=path.join(process.env.MURAGE_DATA_DIR,'rebuild-refuse-'+threadId);
        if(!fs.existsSync(flag))return null;
        const plan=JSON.parse(fs.readFileSync(flag,'utf8'));fs.rmSync(flag,{force:true});
        fs.writeFileSync(flag+'.waiting','');
        if(plan.hold)await new Promise(resolve=>{const timer=setInterval(()=>{if(!fs.existsSync(flag+'.released'))return;clearInterval(timer);resolve();},10);});
        globalThis.__rebuildLog({kind:'refused',threadId});
        return plan.error;
      };
      globalThis.__rebuildCallback=threadId=>{
        if(fs.existsSync(path.join(process.env.MURAGE_DATA_DIR,'callback-throw-'+threadId)))throw Error('fixture dispatch callback failed');
      };
      globalThis.__rebuildWait=async threadId=>{
        const gate=path.join(process.env.MURAGE_DATA_DIR,'rebuild-wait-'+threadId);
        if(!fs.existsSync(gate)||fs.existsSync(gate+'.released'))return;
        fs.writeFileSync(gate+'.waiting','');
        await new Promise(resolve=>{const poll=setInterval(()=>{if(!fs.existsSync(gate+'.released'))return;clearInterval(poll);resolve();},10);});
      };
      globalThis.__rebuildSetupFailure=threadId=>{
        const flag=path.join(process.env.MURAGE_DATA_DIR,'setup-error-'+threadId);
        if(fs.existsSync(flag)){const error=fs.readFileSync(flag,'utf8');fs.rmSync(flag,{force:true});throw Error(error);}
      };
      registerHooks({load(url,context,next){
        if(!url.endsWith('/server/index.ts'))return next(url,context);
        let source=fs.readFileSync(new URL(url),'utf8');
        const waitAnchor='  if (!directRuns.rebuilding(held)) { memoryRefusalCauses.delete(messageId); freeThreadAfterRebuild(held, owner); return { kind: "stopped" }; }';
        if(!source.includes(waitAnchor))throw Error('rebuild wait anchor moved');
        source=source.replace(waitAnchor,'  await globalThis.__rebuildWait(held.threadId);\\n'+waitAnchor);
        const anchor='  const fluxRefusal = providerRoute ? null : fluxSelectionRefusal(model, instance.driverKind);';
        if(!source.includes(anchor))throw Error('rebuild refusal anchor moved');
        source=source.replace(anchor,'  const fluxRefusal = (opts?.rebuildOf !== undefined ? await globalThis.__rebuildRefusal(threadId) : null) ?? (providerRoute ? null : fluxSelectionRefusal(model, instance.driverKind));');
        source=source.replace(/opts\\?\\.onDispatchError\\?\\.\\((message, Object.assign[^;\\n]+)\\);/g,'(globalThis.__rebuildLog({kind:"dispatch-error",threadId,message}), opts?.onDispatchError?.($1), globalThis.__rebuildCallback(threadId));');
        source=source.replace(/opts\\?\\.onDispatchError\\?\\.\\(("turn stopped before dispatch",[^;\\n]+)\\);/g,'(globalThis.__rebuildLog({kind:"dispatch-stopped",threadId}), opts?.onDispatchError?.($1));');
        source=source.replace('      await yieldTurnSetup();','      await yieldTurnSetup(); globalThis.__rebuildSetupFailure(threadId);');
        source=source.replace('onDispatchError?.(message, failure);','(globalThis.__rebuildLog({kind:"dispatch-error",threadId,message}), onDispatchError?.(message, failure), globalThis.__rebuildCallback(threadId));');
        source=source.replace('  directConversationGenerations.set(conversation, token.generation);','  globalThis.__rebuildLog({kind:"admitted",threadId:run.threadId,generation:run.generation});\\n  directConversationGenerations.set(conversation, token.generation);');
        return {format:'module-typescript',shortCircuit:true,source};
      }});

      const {BUILT_IN_DRIVERS}=await import(${JSON.stringify(pathToFileURL(join(process.cwd(), "server/drivers/builtIn.ts")).href)});
      const {makeLateTerminalDriver}=await import(${JSON.stringify(pathToFileURL(join(process.cwd(), "server/testing/fake-late-terminal-driver.ts")).href)});
      const driver=makeLateTerminalDriver();
      // HOLD_PREFIX: every sendTurn of the instance waits, after its prompt was built and before the engine submits it, for <prefix><n>
      const create=driver.create.bind(driver);
      driver.create=async input=>{
        const instance=await create(input);
        if(!input.environment.HOLD_PREFIX)return instance;
        const send=instance.adapter.sendTurn.bind(instance.adapter); let n=0;
        instance.adapter.sendTurn=async turn=>{
          const base=path.join(process.env.MURAGE_DATA_DIR,input.environment.HOLD_PREFIX+(++n));
          fs.writeFileSync(base+'.waiting',turn.threadId);
          await new Promise(resolve=>{const poll=setInterval(()=>{if(!fs.existsSync(base))return;clearInterval(poll);resolve();},20);});
          return send(turn);
        };
        return instance;
      };
      BUILT_IN_DRIVERS.push(driver);
      const dir=process.env.MURAGE_DATA_DIR;
      // Marker budgets stay unchanged. The fixture pause above, not queue progress, makes recovery observable.
      const file=path.join(dir,'config.json');const cfg=JSON.parse(fs.readFileSync(file,'utf8'));
      for(const name of ${JSON.stringify(INSTANCES)})cfg.instances[name]={driver:'fakeLateTerminal',environment:{HOLD_PREFIX:name+'-hold-',FAKE_LATE_PLAIN_SESSION:'1',FAKE_LATE_MEMORY_MCP:'1',FAKE_LATE_FENCED_WRITES:'1',FAKE_LATE_DUMP:path.join(dir,name+'-dump')}};
      fs.writeFileSync(file,JSON.stringify(cfg));
    ` });
    await login();
    await api("POST", "/api/memory/action", { action: "configure", mode: "active" });
    await ensureLegacyJobs();
  }, 120000);
  afterAll(async () => {
    try {
      if (fixture && process.env.REBUILD_REJECTION_EVIDENCE) {
        const prefix = join(process.env.REBUILD_REJECTION_EVIDENCE, "setup");
        writeFileSync(prefix + "-fixture-info.json", JSON.stringify(fixture.info, null, 2));
        writeFileSync(prefix + "-server.log", log());
        const eventFile = join(fixture.info.dataDir, "rebuild-events");
        writeFileSync(prefix + "-events.jsonl", existsSync(eventFile) ? readFileSync(eventFile) : "");
        const bots = (await api("GET", "/api/bots?messages=0")).bots;
        writeFileSync(prefix + "-conversations.json", JSON.stringify(await Promise.all(bots.map(async (bot: any) => ({ bot, messages: await messages(bot.threadId) }))), null, 2));
      }
    } finally { await fixture?.close(); }
  });

  // Grok r4 High: the delete was allowed while the refused turn waited, never stopped the rebuild, and its reply landed on the deleted thread.
  it("a conversation delete while the refused turn waits is refused as for a working turn; the rebuilt reply lands, then it deletes", async () => {
    const hold = holds("rbdel");
    const bot = await newBot("Delete in the wait", "rbdel");
    const { other: threadId } = await secondThread(bot.id);
    const sent = await refuseAndWait("rbdel", hold, bot.id, threadId);
    expect(await taskBusy(bot.id, threadId)).toBe(true);
    const refused = await raw("DELETE", `/api/bots/${bot.id}/tasks/${threadId}`);
    expect(refused.status).toBe(409);
    expect(String(refused.body.error)).toMatch(/still working/);
    expect((await api("GET", `/api/bots/${bot.id}/tasks`)).tasks.map((task: any) => task.threadId)).toContain(threadId);
    // the rebuild goes on and answers on the conversation it was asked in
    await hold.pass(bot.id, threadId);
    await expect.poll(async () => await replies(threadId), { timeout: 60000 }).toBe(2);
    await expect.poll(async () => await taskBusy(bot.id, threadId), { timeout: 15000 }).toBe(false);
    expect(errorLines(await messages(threadId))).toEqual([]);
    expect((await raw("DELETE", `/api/bots/${bot.id}/tasks/${threadId}`)).status).toBe(200);
    await sleep(1000);
    expect(hold.idle()).toBe(true);
    expect(dispatches("rbdel", threadId)).toBe(sent + 1);
  }, 180000);

  // Grok r4 Medium: a bot delete reached only the rebuild on the bot's current thread.
  it("a bot delete while a refused turn waits on another of its conversations is refused, and nothing is deleted", async () => {
    const hold = holds("rbbot");
    const bot = await newBot("Bot delete in the wait", "rbbot");
    const { other: threadId } = await secondThread(bot.id);
    await refuseAndWait("rbbot", hold, bot.id, threadId);
    const refused = await raw("DELETE", `/api/bots/${bot.id}`);
    expect(refused.status).toBe(409);
    expect(String(refused.body.error)).toMatch(/Stop this bot's threads before deleting it/);
    expect((await api("GET", "/api/bots?messages=0")).bots.some((candidate: any) => candidate.id === bot.id)).toBe(true);
    await hold.pass(bot.id, threadId);
    await expect.poll(async () => await replies(threadId), { timeout: 60000 }).toBe(2);
    await expect.poll(async () => await taskBusy(bot.id, threadId), { timeout: 15000 }).toBe(false);
    expect((await raw("DELETE", `/api/bots/${bot.id}`)).status).toBe(200);
  }, 180000);

  it("a Stop in the wait ends the refused turn: working until the Stop, then idle, nothing started again and no card", async () => {
    const hold = holds("rbstop");
    const bot = await newBot("Stop in the wait", "rbstop");
    const threadId = bot.threadId;
    const sendId = "stop-held-rebuild";
    const receipt = () => api("GET", `/api/bots/${bot.id}/turn-state?threadId=${threadId}&sendId=${sendId}`);
    // A spent write budget may end settlement immediately. Hold the intended
    // rebuild phase explicitly so Stop cannot race the next engine submission.
    const gate=join(fixture.info.dataDir,`rebuild-wait-${threadId}`);writeFileSync(gate,"");
    let sent=0;
    try {
      sent = await refuseAndWait("rbstop", hold, bot.id, threadId, sendId);
      await expect.poll(()=>existsSync(gate+'.waiting'),{timeout:15000}).toBe(true);
      expect(await taskBusy(bot.id, threadId)).toBe(true);
      expect(await receipt()).toMatchObject({ delivery: "not_submitted" });
      await api("POST", `/api/bots/${bot.id}/interrupt`, { threadId });
      expect(await receipt()).toMatchObject({ terminalOutcome: "stopped", delivery: "not_submitted" });
      const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true });
      try {
        expect(db.prepare("SELECT cleanup_owed FROM send_attempts WHERE thread_id=? AND send_id=?").get(threadId, sendId)).toEqual({ cleanup_owed: 0 });
      } finally { db.close(); }
      await expect.poll(async () => await taskBusy(bot.id, threadId), { timeout: 15000 }).toBe(false);
    } finally { writeFileSync(gate+'.released',""); }
    // past the fixture recovery pause: the rebuild never reached the engine
    await sleep(7000);
    expect(hold.idle()).toBe(true);
    expect(dispatches("rbstop", threadId)).toBe(sent);
    const all = await messages(threadId);
    expect(all.filter(isReply)).toHaveLength(1);
    expect(errorLines(all)).toEqual([]);
    expect(all.filter(message => message.tool?.name === "Stopped by you")).toHaveLength(1);
    // the thread is free: the next send runs
    expect((await api("POST", `/api/bots/${bot.id}/messages`, { threadId, text: "after the stop" })).queued).not.toBe(true);
    await passUntilReply(hold, bot.id, threadId, 2);
  }, 180000);

  it("retries failed rebuild cleanup and drains a send queued after Stop", async () => {
    const hold = holds("rbcleanup");
    const bot = await newBot("Cleanup retry", "rbcleanup"), threadId = bot.threadId;
    const sendId = "stop-cleanup-retry";
    const gate = join(fixture.info.dataDir, `rebuild-wait-${threadId}`);
    writeFileSync(gate, "");
    using db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"));
    db.exec("PRAGMA busy_timeout=10000");
    try {
      await refuseAndWait("rbcleanup", hold, bot.id, threadId, sendId);
      db.exec(`CREATE TRIGGER fail_rebuild_release BEFORE UPDATE OF status ON turn_cleanup_owed
        WHEN OLD.thread_id='${threadId}' AND OLD.kind='release' AND NEW.status='done'
        BEGIN SELECT RAISE(ABORT, 'fixture considers cleanup busy'); END`);
      await api("POST", `/api/bots/${bot.id}/interrupt`, { threadId });
      expect(db.prepare("SELECT terminal_outcome, cleanup_owed FROM send_attempts WHERE thread_id=? AND send_id=?").get(threadId, sendId))
        .toEqual({ terminal_outcome: "stopped", cleanup_owed: 1 });
      expect(await api("POST", `/api/bots/${bot.id}/messages`, {
        threadId, text: "queued during cleanup", sendId: "send-after-cleanup", noSteer: true,
      })).toMatchObject({ queued: true, queueId: expect.any(String) });
      expect(hold.idle()).toBe(true);
      db.exec("DROP TRIGGER fail_rebuild_release");
      await expect.poll(() => db.prepare("SELECT cleanup_owed FROM send_attempts WHERE thread_id=? AND send_id=?").get(threadId, sendId), { timeout: 8_000 })
        .toEqual({ cleanup_owed: 0 });
      await passUntilReply(hold, bot.id, threadId, 2);
      expect((await messages(threadId)).filter(line => line.role === "user" && line.text === "queued during cleanup")).toHaveLength(1);
    } finally {
      db.exec("DROP TRIGGER IF EXISTS fail_rebuild_release");
      writeFileSync(gate + ".released", "");
    }
  }, 180_000);

  it("writes exactly one Stop line for a cancelled routine's held rebuild", async () => {
    const hold = holds("rbroutine");
    const bot = await newBot("Routine rebuild Stop", "rbroutine");
    const { credential } = await api("POST", "/api/webhooks", {
      botId: bot.id, name: "Routine rebuild", prompt: "Run the routine", runOn: "ember",
    });
    const delivered = await fetch(credential.url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ event: "fixture" }) });
    expect(delivered.status).toBe(202);
    const { runId } = await delivered.json() as { runId: string };
    const runThread = async () => (await api("GET", "/api/routines")).runs.find((candidate: any) => candidate.id === runId)?.threadId;
    await expect.poll(runThread, { timeout: 30_000 }).toEqual(expect.any(String));
    const threadId = await runThread();
    const gate = join(fixture.info.dataDir, `rebuild-wait-${threadId}`);
    writeFileSync(gate, "");
    try {
      await hold.pass(bot.id, threadId, "Revoke before routine submission");
      await expect.poll(async () => existsSync(gate + ".waiting") || await replies(threadId) > 0, { timeout: 30_000 }).toBe(true);
      expect(await replies(threadId)).toBe(0);
      await api("POST", `/api/bots/${bot.id}/interrupt`, { threadId });
      expect((await api("GET", "/api/routines")).runs.find((candidate: any) => candidate.id === runId)?.status).toBe("cancelled");
      expect((await messages(threadId)).filter(line => line.tool?.name === "Stopped by you")).toHaveLength(1);
      expect(errorLines(await messages(threadId))).toEqual([]);
    } finally {
      writeFileSync(gate + ".released", "");
    }
  }, 180_000);

  it("recovers a confirmed rebuild Stop line after its first append fails and the server stops", async () => {
    const hold = holds("rbpublish");
    const bot = await newBot("Stop publication retry", "rbpublish"), threadId = bot.threadId;
    const sendId = "publication-retry";
    const gate = join(fixture.info.dataDir, `rebuild-wait-${threadId}`);
    writeFileSync(gate, "");
    const file = join(fixture.info.dataDir, "messages.db");
    const crash = async () => {
      const exited = new Promise<void>(resolve => fixture.child.once("close", () => resolve()));
      expect(fixture.child.kill("SIGKILL")).toBe(true);
      await exited;
    };
    try {
      await refuseAndWait("rbpublish", hold, bot.id, threadId, sendId);
      {
        using db = new DatabaseSync(file);
        db.exec(`PRAGMA busy_timeout=10000;
          CREATE TRIGGER fail_rebuild_stop_line BEFORE INSERT ON messages
          WHEN NEW.thread_id='${threadId}' AND json_extract(NEW.json,'$.tool.name')='Stopped by you'
          BEGIN SELECT RAISE(ABORT, 'fixture considers Stop append busy'); END`);
      }
      await api("POST", `/api/bots/${bot.id}/interrupt`, { threadId });
      expect(await api("GET", `/api/bots/${bot.id}/turn-state?threadId=${threadId}&sendId=${sendId}`)).toMatchObject({ terminalOutcome: "stopped" });
      expect((await messages(threadId)).filter(line => line.tool?.name === "Stopped by you")).toEqual([]);
      await crash();
      {
        using db = new DatabaseSync(file);
        db.exec(`DROP TRIGGER fail_rebuild_stop_line;
          CREATE TRIGGER fail_rebuild_stop_ack BEFORE DELETE ON turn_cleanup_owed
          WHEN OLD.thread_id='${threadId}' AND OLD.status='owner_stop'
          BEGIN SELECT RAISE(ABORT, 'fixture considers Stop acknowledgement busy'); END`);
      }
      writeFileSync(gate + ".released", "");
      await fixture.restart();
      await login();
      const stopLines = async () => (await messages(threadId)).filter(line => line.tool?.name === "Stopped by you");
      await expect.poll(stopLines, { timeout: 8_000 }).toHaveLength(1);
      await crash();
      using db = new DatabaseSync(file);
      db.exec("PRAGMA busy_timeout=10000; DROP TRIGGER fail_rebuild_stop_ack");
      const owed = () => db.prepare("SELECT count(*) AS n FROM turn_cleanup_owed WHERE thread_id=? AND status='owner_stop'").get(threadId);
      expect(owed()).toEqual({ n: 1 });
      await fixture.restart();
      await login();
      await expect.poll(owed, { timeout: 8_000 }).toEqual({ n: 0 });
      expect(await stopLines()).toHaveLength(1);
    } finally {
      using db = new DatabaseSync(file);
      db.exec("PRAGMA busy_timeout=10000; DROP TRIGGER IF EXISTS fail_rebuild_stop_line; DROP TRIGGER IF EXISTS fail_rebuild_stop_ack");
      writeFileSync(gate + ".released", "");
    }
  }, 180_000);

  // Overlap: a second turn could start (and be refused, and wait) beside the first one's rebuild.
  it("a second send in the wait queues behind the refused turn, which is rebuilt first", async () => {
    const hold = holds("rbsend");
    const bot = await newBot("Second send in the wait", "rbsend");
    const threadId = bot.threadId;
    const gate = join(fixture.info.dataDir, `rebuild-wait-${threadId}`);
    writeFileSync(gate, "");
    let sent: number;
    try {
      sent = await refuseAndWait("rbsend", hold, bot.id, threadId);
      const second = await api("POST", `/api/bots/${bot.id}/messages`, { threadId, text: "a second question" });
      expect(second.queued).toBe(true);
      // nothing reached the engine for the second send while the first waits
      await sleep(1000);
      expect(hold.idle()).toBe(true);
    } finally { writeFileSync(gate + ".released", ""); }
    // the rebuild, then the queued send (each may meet the still-walking revoke once more and be rebuilt)
    await passUntilReply(hold, bot.id, threadId, 2);
    await passUntilReply(hold, bot.id, threadId, 3);
    await expect.poll(async () => await taskBusy(bot.id, threadId), { timeout: 15000 }).toBe(false);
    expect(dispatches("rbsend", threadId)).toBeGreaterThanOrEqual(sent + 2);
    expect(errorLines(await messages(threadId))).toEqual([]);
  }, 180000);


  it("a rebuild refused before its admission ends with the card, the full log and the dispatch error", async () => {
    const hold = holds("rbrej");
    const bot = await newBot("Rebuild admission refused", "rbrej"), threadId = bot.threadId;
    // Hold the rebuild before admission while installing its refusal. A log
    // observation alone does not stop the server from passing that boundary.
    const gate = join(fixture.info.dataDir, `rebuild-wait-${threadId}`);
    writeFileSync(gate, "");
    let sent: number;
    try {
      sent = await refuseAndWait("rbrej", hold, bot.id, threadId);
      await expect.poll(() => existsSync(gate + ".waiting"), { timeout: 15000 }).toBe(true);
      armRefusal(threadId);
    } finally { writeFileSync(gate + ".released", ""); }
    await expect.poll(async () => await taskBusy(bot.id, threadId), { timeout: 30000 }).toBe(false);
    const errors = (await messages(threadId)).filter(message => String(message.tool?.name ?? "").startsWith("error:"));
    expect(errors).toHaveLength(1);
    expect(errors[0].tool.errorDetails).toBe(diagnostic);
    expect(errors[0].tool.name).toMatch(/… \(more\)$/);
    expect(log()).toContain(`[turn] dispatch preparation failed on thread ${threadId}: ${diagnostic}`);
    expect(log()).not.toContain(`ignored stale rejection on thread ${threadId}`);
    expect(events(threadId).filter(event => event.kind === "dispatch-error")).toHaveLength(1);
    expect(events(threadId).find(event => event.kind === "dispatch-error")?.message).toBe(diagnostic);
    expect(dispatches("rbrej", threadId)).toBe(sent);
    expect((await api("POST", `/api/bots/${bot.id}/messages`, { threadId, text: "after rejected rebuild" })).queued).not.toBe(true);
    await passUntilReply(hold, bot.id, threadId, 2);
  }, 180000);

  it("a send queued behind a refused rebuild still sees the card first, then runs", async () => {
    const hold = holds("rbrejq");
    const bot = await newBot("Queued behind rejected rebuild", "rbrejq"), threadId = bot.threadId;
    const gate = join(fixture.info.dataDir, `rebuild-wait-${threadId}`);
    writeFileSync(gate, "");
    try {
      await refuseAndWait("rbrejq", hold, bot.id, threadId);
      expect((await api("POST", `/api/bots/${bot.id}/messages`, { threadId, text: "queued behind refusal" })).queued).toBe(true);
      armRefusal(threadId);
    } finally { writeFileSync(gate + ".released", ""); }
    await expect.poll(() => events(threadId).some(event => event.kind === "refused"), { timeout: 30000 }).toBe(true);
    // The queued send can reach the fake engine only after the old failure has been reported.
    await expect.poll(() => !hold.idle(), { timeout: 30000 }).toBe(true);
    const beforeReply = await messages(threadId);
    const errors = beforeReply.filter(message => String(message.tool?.name ?? "").startsWith("error:"));
    expect(errors).toHaveLength(1);
    expect(errors[0].tool.errorDetails).toBe(diagnostic);
    expect(errors[0].tool.name).toMatch(/… \(more\)$/);
    expect(log()).toContain(`[turn] dispatch preparation failed on thread ${threadId}: ${diagnostic}`);
    expect(log()).not.toContain(`ignored stale rejection on thread ${threadId}`);
    expect(events(threadId).filter(event => event.kind === "dispatch-error")).toHaveLength(1);
    expect(beforeReply.filter(isReply)).toHaveLength(1);
    await passUntilReply(hold, bot.id, threadId, 2);
    const all = await messages(threadId);
    expect(all.findIndex(message => message.id === errors[0].id)).toBeLessThan(all.findLastIndex(isReply));
    await expect.poll(async () => await taskBusy(bot.id, threadId), { timeout: 15000 }).toBe(false);
  }, 180000);

  it("an ordinary rebuild in the wait is admitted and answers, with no card", async () => {
    const hold = holds("rbrun");
    const bot = await newBot("Ordinary rebuild", "rbrun"), threadId = bot.threadId;
    await refuseAndWait("rbrun", hold, bot.id, threadId);
    await passUntilReply(hold, bot.id, threadId, 2);
    await expect.poll(async () => await taskBusy(bot.id, threadId), { timeout: 15000 }).toBe(false);
    expect(errorLines(await messages(threadId))).toEqual([]);
    expect(log()).not.toContain(`dispatch preparation failed on thread ${threadId}`);
    expect(events(threadId).filter(event => event.kind === "dispatch-error")).toEqual([]);
  }, 180000);

  it("a Stop while the rebuild is refused before admission ends stopped: no card, nothing reported", async () => {
    const hold = holds("rbrejstop");
    const bot = await newBot("Stop before rebuild admission", "rbrejstop"), threadId = bot.threadId;
    const gate = join(fixture.info.dataDir, `rebuild-wait-${threadId}`);
    writeFileSync(gate, "");
    try {
      await refuseAndWait("rbrejstop", hold, bot.id, threadId);
      armRefusal(threadId, true);
    } finally { writeFileSync(gate + ".released", ""); }
    await expect.poll(() => existsSync(refusalFile(threadId) + ".waiting"), { timeout: 30000 }).toBe(true);
    await api("POST", `/api/bots/${bot.id}/interrupt`, { threadId });
    writeFileSync(refusalFile(threadId) + ".released", "");
    await expect.poll(() => events(threadId).some(event => ["dispatch-stopped", "refused"].includes(event.kind)), { timeout: 15000 }).toBe(true);
    // Let the rejection continuation finish before observing the absence of a card.
    await sleep(1000);
    expect(errorLines(await messages(threadId))).toEqual([]);
    expect(log()).not.toContain(`dispatch preparation failed on thread ${threadId}`);
    expect(events(threadId).filter(event => event.kind === "dispatch-error")).toEqual([]);
    expect(events(threadId).filter(event => event.kind === "dispatch-stopped")).toHaveLength(1);
    expect(await taskBusy(bot.id, threadId)).toBe(false);
    expect((await api("POST", `/api/bots/${bot.id}/messages`, { threadId, text: "after stopped rebuild" })).queued).not.toBe(true);
    await passUntilReply(hold, bot.id, threadId, 2);
  }, 180000);


  it("a throwing dispatch error callback writes one card and is called once, then the thread is free", async () => {
    const hold = holds("rbrejcb");
    const bot = await newBot("Throwing dispatch callback", "rbrejcb"), threadId = bot.threadId;
    writeFileSync(join(fixture.info.dataDir, "callback-throw-" + threadId), "");
    writeFileSync(join(fixture.info.dataDir, "setup-error-" + threadId), diagnostic);
    await api("POST", `/api/bots/${bot.id}/messages`, { threadId, text: "setup failure with throwing callback" });
    await expect.poll(() => log().includes("a started turn failed after admission and gave its thread back: fixture dispatch callback failed"), { timeout: 30000 }).toBe(true);
    await sleep(1000);
    const errors = (await messages(threadId)).filter(message => String(message.tool?.name ?? "").startsWith("error:"));
    expect(errors).toHaveLength(1);
    expect(errors[0].tool.errorDetails).toBe(diagnostic);
    expect(count(log(), `[turn] dispatch preparation failed on thread ${threadId}: ${diagnostic}`)).toBe(1);
    expect(events(threadId).filter(event => event.kind === "dispatch-error")).toHaveLength(1);
    expect(await taskBusy(bot.id, threadId)).toBe(false);
    expect((await api("POST", `/api/bots/${bot.id}/messages`, { threadId, text: "after throwing callback" })).queued).not.toBe(true);
    await passUntilReply(hold, bot.id, threadId, 1);
  }, 180000);

  // Last: it restarts the shared server.
  it("a restart in the wait leaves the thread free: working before, idle and deletable after, nothing started", async () => {
    const hold = holds("rbcrash");
    const bot = await newBot("Restart in the wait", "rbcrash");
    const { other: threadId } = await secondThread(bot.id);
    writeFileSync(join(fixture.info.dataDir, `rebuild-wait-${threadId}`), "");
    const sent = await refuseAndWait("rbcrash", hold, bot.id, threadId);
    expect(await taskBusy(bot.id, threadId)).toBe(true);
    await fixture.restart();
    await login();
    expect(await taskBusy(bot.id, threadId)).toBe(false);
    await sleep(7000);
    // 1.0.22 (presence-restart): the refused send had not reached the engine (a setup hold), so the next start answers it exactly once: one more
    // engine send than before the restart, never two (before 1.0.22 the restart dropped it, and `sent` was the count)
    expect(dispatches("rbcrash", threadId)).toBe(sent + 1);
    await expect.poll(async () => await taskBusy(bot.id, threadId), { timeout: 30000 }).toBe(false);
    expect((await raw("DELETE", `/api/bots/${bot.id}/tasks/${threadId}`)).status).toBe(200);
  }, 180000);
});
