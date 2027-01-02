// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// 1.0.25 U1 (signin-resume). Owners: lane q1025-u-signin-resume owns this witness, server/engine-signin-resume.ts and its two call sites in
// server/index.ts (the fold's observe, the sign-in probe's resume); the sign-in facts it reads belong to the drivers, the send path
// (acceptBotSend, sendId dedupe) to the send owners.
//
// Shape: the engine is signed out, the owner sends a message, the turn stops "auth_required" with no reply. The owner signs in; the
// desktop's sign-in watcher confirms it through POST /api/engine-signin-probe {signedIn:true}. The stopped message then runs once, says
// so, and never a second time (a repeated confirmation, a message the owner already sent again, an engine still signed out).
// Real server, real dispatch (POST /api/bots/:id/messages), the in-process fixture driver (FAKE_LATE_SIGNED_OUT).
import { DatabaseSync } from "node:sqlite";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createLocalEngineLogin } from "../electron/engine-login-local.mjs";
import { openLocalLogin, type LocalEngineLoginBridge } from "../src/lib/local-engine-login.ts";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { raiseLevel } from "./testing/raise-level.ts";
import { fixtureOwnerShellSource } from "./testing/owner-shell-fixture.ts";
import type { RoutineRun } from "./routines.ts";

const REPLY = "Hello from late";
const RESUMED_LINE = "You are signed in again, so Murage sent your message again.";
const CHANGED_LINE = "You are signed in again. Murage didn't send your message again, because this chat's folder, engine, model or account changed. Send it again if you still want it.";
const KEY_LINE = "You are signed in again. This engine charges per use, so Murage didn't send your message again. Send it again if you still want it.";
const NOT_SENT_LINE = "Your message was not sent again.";
const waitingLines = (all: any[]) => all.filter(m => toolName(m) === NOT_SENT_LINE);
let fixture: VerificationServer, headers: Record<string, string>;
const api = async (method: string, path: string, body?: unknown) => {
  const response = await fetch(`${fixture.info.url}${path}`, { method, headers: { "content-type": "application/json", ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
  expect(response.ok, `${method} ${path} ${response.status}`).toBe(true);
  return await response.json() as any;
};
const messages = async (threadId: string) => (await api("GET", `/api/threads/${threadId}/messages?limit=100`)).messages as any[];
const toolName = (message: any) => String(message.tool?.name ?? "");
const replies = (all: any[]) => all.filter(m => m.role === "bot" && m.kind === "text" && m.text === REPLY);
const flag = () => join(fixture.info.dataDir, "signedout-flag");
const dumpFile = () => join(fixture.info.dataDir, "signin-dump");
const routineDumpFile = () => join(fixture.info.dataDir, "routine-signin-dump");
const sends = () => (existsSync(dumpFile()) ? readFileSync(dumpFile(), "utf8").trim().split("\n").filter(Boolean).length : 0);
const settle = (ms = 1500) => new Promise(resolve => setTimeout(resolve, ms));
async function newBot(instanceId: string) {
  const bot = (await api("POST", "/api/bots", { name: `Bot ${instanceId}`, modelSelection: { instanceId, model: "late-1" } })).bot as { id: string; threadId: string };
  await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false });
  return bot;
}
const send = (bot: { id: string; threadId: string }, text: string) => api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text });
const probe = (instanceId: string) => api("POST", "/api/engine-signin-probe", { instanceId, signedIn: true });
/** Signed out, one line sent: the turn stops needing sign-in. */
async function stoppedBot(instanceId: string, text: string) {
  writeFileSync(flag(), "");
  const bot = await newBot(instanceId);
  await send(bot, text);
  await expect.poll(async () => (await messages(bot.threadId)).some(m => toolName(m).startsWith("error:")), { timeout: 20000 }).toBe(true);
  await settle(500);
  expect(replies(await messages(bot.threadId))).toEqual([]);
  return bot;
}

describe.skipIf(process.platform === "win32")("1.0.25 U1: a message stopped by a signed-out engine runs once after sign-in", () => {
  beforeAll(async () => {
    fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: `
      ${fixtureOwnerShellSource}
      const fs=await import('node:fs'); const path=await import('node:path');
      const {BUILT_IN_DRIVERS}=await import(${JSON.stringify(pathToFileURL(join(process.cwd(), "server/drivers/builtIn.ts")).href)});
      const {makeLateTerminalDriver}=await import(${JSON.stringify(pathToFileURL(join(process.cwd(), "server/testing/fake-late-terminal-driver.ts")).href)});
      const dir=process.env.MURAGE_DATA_DIR; const file=path.join(dir,'config.json');const cfg=JSON.parse(fs.readFileSync(file,'utf8'));
      const { registerHooks } = await import('node:module');
      registerHooks({ load(url, context, next) {
        const loaded = next(url, context);
        if (!url.endsWith('/server/index.ts')) return loaded;
        const source = fs.readFileSync(new URL(url), 'utf8');
        const anchor = 'if (method === "POST" && path === "/api/engine-signin-probe") {';
        if (!source.includes(anchor)) throw new Error('Sign-in fixture route anchor changed');
        const receipt = 'if (method === "GET" && path === "/api/fixture-signin-drained") {' +
          'const botId = url.searchParams.get("botId")!;' +
          'return json(res, 200, { drained: url.searchParams.getAll("threadId").every(threadId => !directSendMustWait(botId, threadId)) }); }';
        return { ...loaded, source: source.replace(anchor, receipt + anchor) };
      } });
      const driver = makeLateTerminalDriver();
      BUILT_IN_DRIVERS.push({...driver, async create(input) {
        // untouched at first; its later turns announce an action before they stop
        if (input.instanceId === "r6tool") Object.defineProperty(input.environment, "FAKE_LATE_SIGNED_OUT_AFTER", { get: () => fs.existsSync(path.join(dir, "r6-tool")) ? "tool" : undefined });
        // what a long turn does before it stops is set per question
        if (input.instanceId.startsWith("long-")) Object.defineProperty(input.environment, "FAKE_LATE_SIGNED_OUT_AFTER", { get: () => fs.existsSync(path.join(dir, "long-after")) ? fs.readFileSync(path.join(dir, "long-after"), "utf8") : undefined });
        // an edit that is stopped before the engine says it needs a sign-in
        if (input.instanceId === "edit") Object.defineProperty(input.environment, "FAKE_LATE_REPLY_DELAY_MS", { get: () => fs.existsSync(path.join(dir, "edit-slow")) ? "60000" : undefined });
        const instance = await driver.create(input);
        if (input.instanceId === "m3") return {...instance, async snapshot() {
          const reading = await instance.snapshot();
          const mode = path.join(dir, "m3-mode");
          if (fs.existsSync(mode)) reading.billing = fs.readFileSync(mode, "utf8") || undefined;
          return reading;
        }};
        if (!input.instanceId.startsWith("cancel")) return instance;
        const gate = path.join(dir, input.instanceId);
        return {...instance, async checkReply() { return "ready"; }, async accountEnvironment() { if (fs.existsSync(gate + ".refuse")) throw Error("fixture"); }, async snapshot() {
          if (fs.existsSync(gate)) {
            fs.writeFileSync(gate + ".waiting", "");
            while (fs.existsSync(gate)) await new Promise(resolve => setTimeout(resolve, 10));
            fs.writeFileSync(gate + ".answered", "");
          }
          return instance.snapshot();
        }};
      }});
      for (const id of ["cancel1", "cancel2", "cancel3", "cancel4", "cancel5", "cancel6", "cancel7", "cancel8", "cancel9", "cancel10", "cancel11", "cancel12", "cancel13"]) cfg.instances[id]={driver:"fakeLateTerminal",displayName:"Fixture "+id,environment:{FAKE_LATE_SIGNED_OUT:path.join(dir,"signedout-flag"),FAKE_LATE_DUMP:path.join(dir,"signin-dump")}};
      for (const asker of ['r7','r10']) cfg.instances[asker]={driver:'fakeLateTerminal',displayName:'Fixture asker '+asker,environment:{FAKE_LATE_SESSION_GATE:path.join(dir,asker+'-gate'),FAKE_LATE_AGENTS_ENV:path.join(dir,asker+'-agents.json')}};
      for (const name of ['r1','r2','r3','r4','r5','r6','r6tool','r8','r9','r11']) cfg.instances[name]={driver:'fakeLateTerminal',displayName:'Fixture engine '+name,environment:{FAKE_LATE_SIGNED_OUT:path.join(dir,'signedout-flag'),FAKE_LATE_DUMP:path.join(dir,'signin-dump'),...(name==='r5'?{FAKE_LATE_SIGNED_OUT_EARLY:'1'}:{}),...(name==='r6'||name==='r6tool'||name==='r8'||name==='r9'||name==='r11'?{FAKE_LATE_SIGNED_OUT:path.join(dir,'never-signed-out'),FAKE_LATE_ALWAYS_STOP:'1'}:{})}};
      cfg.instances.r8.environment.FAKE_LATE_DUMP = path.join(dir,'routine-signin-dump');
      for (const after of ['tool','text','delta','notice','finished','warned','usage','thinking']) for (const early of ['','1']) cfg.instances['w-'+after+early]={driver:'fakeLateTerminal',displayName:'Fixture worked '+after+early,environment:{FAKE_LATE_SIGNED_OUT:path.join(dir,'signedout-flag'),FAKE_LATE_DUMP:path.join(dir,'signin-dump'),FAKE_LATE_SIGNED_OUT_AFTER:after,...(early?{FAKE_LATE_SIGNED_OUT_EARLY:'1'}:{})}};
      for (const mode of ['parent-early-tool-unauthorized','parent-early-text-unauthorized','unauthorized']) cfg.instances['codex-'+mode]={driver:'codex',displayName:'Codex',config:{cli:${JSON.stringify(join(process.cwd(), "server/testing/fake-codex-app-server.ts"))},fullAuto:false},environment:{FAKE_CODEX_MODE:mode}};
      for (const billing of ['subscription','unknown']) cfg.instances['long-'+billing]={driver:'fakeLateTerminal',displayName:'Fixture long '+billing,environment:{FAKE_LATE_SIGNED_OUT:path.join(dir,'signedout-flag'),FAKE_LATE_DUMP:path.join(dir,'signin-dump'),FAKE_LATE_SIGNED_OUT_STEPS:'1005',FAKE_LATE_BILLING:billing}};
      cfg.instances.edit={driver:'fakeLateTerminal',displayName:'Fixture edit',environment:{FAKE_LATE_SIGNED_OUT:path.join(dir,'signedout-flag'),FAKE_LATE_DUMP:path.join(dir,'signin-dump')}};
      cfg.instances.m1={driver:'fakeLateTerminal',displayName:'Fixture first engine',environment:{FAKE_LATE_SIGNED_OUT:path.join(dir,'signedout-flag'),FAKE_LATE_DUMP:path.join(dir,'signin-dump')}};
      cfg.instances.m4={driver:'fakeLateTerminal',displayName:'Fixture pay per use',environment:{FAKE_LATE_SIGNED_OUT:path.join(dir,'signedout-flag'),FAKE_LATE_DUMP:path.join(dir,'signin-dump'),FAKE_LATE_BILLING:'metered'}};
      cfg.instances.m5={driver:'fakeLateTerminal',displayName:'Fixture unknown payer',environment:{FAKE_LATE_SIGNED_OUT:path.join(dir,'signedout-flag'),FAKE_LATE_DUMP:path.join(dir,'signin-dump'),FAKE_LATE_BILLING:'unknown'}};
      cfg.instances.m2={driver:'fakeLateTerminal',displayName:'Fixture second engine',environment:{FAKE_LATE_DUMP:path.join(dir,'signin-dump')}};
      // (every start writes these settings again; the file m3-account makes the next start's m3 another account)
      // a gated engine: a room turn on it keeps the bot busy, so a send of its own chat waits
      cfg.instances.m3={driver:'fakeLateTerminal',displayName:'Fixture gated engine',environment:{FAKE_LATE_HANDBACK:'1',FAKE_LATE_SIGNED_OUT:path.join(dir,'signedout-flag'),FAKE_LATE_SESSION_GATE:path.join(dir,'m3-gate'),...(fs.existsSync(path.join(dir,'m3-account'))?{FIXTURE_ACCOUNT:'another'}:{}),FAKE_LATE_DUMP:path.join(dir,'signin-dump')}};
      fs.writeFileSync(file,JSON.stringify(cfg));
    ` });
    const proof = await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string };
    headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
  }, 30000);
  afterAll(async () => { await fixture?.close(); });

  it("R1: sign out, send, sign in: ONE reply and one line saying it ran again; a repeated confirmation runs nothing more", async () => {
    const bot = await stoppedBot("r1", "say hello once");
    expect(sends()).toBe(1);
    rmSync(flag());
    await probe("r1");
    await expect.poll(async () => replies(await messages(bot.threadId)).length, { timeout: 20000 }).toBe(1);
    await probe("r1");
    await probe("r1");
    await settle();
    const all = await messages(bot.threadId);
    expect(replies(all).length, JSON.stringify(all.map(m => [m.role, m.kind, toolName(m) || m.text]))).toBe(1);
    expect(all.filter(m => toolName(m) === RESUMED_LINE).length).toBe(1);
    expect(sends()).toBe(2);
  }, 90000);

  it("R2: the owner already sent the line again by hand before signing in: sign-in runs nothing of its own", async () => {
    const bot = await stoppedBot("r2", "say hello twice");
    rmSync(flag());
    await send(bot, "say hello twice");
    await expect.poll(async () => replies(await messages(bot.threadId)).length, { timeout: 20000 }).toBe(1);
    const before = sends();
    await probe("r2");
    await settle();
    const all = await messages(bot.threadId);
    expect(replies(all).length).toBe(1);
    expect(all.filter(m => toolName(m) === RESUMED_LINE)).toEqual([]);
    expect(sends()).toBe(before);
  }, 90000);

  it("R3: the engine is still signed out when the confirmation arrives: nothing runs, and the later sign-in still runs it once", async () => {
    const bot = await stoppedBot("r3", "say hello thrice");
    const before = sends();
    await probe("r3");
    await settle();
    expect(sends()).toBe(before);
    expect(replies(await messages(bot.threadId))).toEqual([]);
    rmSync(flag());
    await probe("r3");
    await expect.poll(async () => replies(await messages(bot.threadId)).length, { timeout: 20000 }).toBe(1);
    await settle();
    expect(replies(await messages(bot.threadId)).length).toBe(1);
  }, 90000);

  it("R5: the engine ends the turn before it hands back the turn id (the ACP order): the stopped message still runs once", async () => {
    const bot = await stoppedBot("r5", "say hello early");
    rmSync(flag());
    await probe("r5");
    await expect.poll(async () => replies(await messages(bot.threadId)).length, { timeout: 20000 }).toBe(1);
    await probe("r5");
    await settle();
    expect(replies(await messages(bot.threadId)).length).toBe(1);
  }, 90000);

  it("R6: the resume itself stops needing sign-in again: it is not kept for a third run", async () => {
    const bot = await newBot("r6"), start = sends();
    await send(bot, "say hello again");
    await expect.poll(() => sends() - start, { timeout: 20000 }).toBe(1);
    await settle(500);
    // The local login still looks valid, but the service just refused this turn.
    const setup = await api("GET", "/api/setup");
    expect((await api("GET", "/api/engine-health")).engines.find((row: any) => row.id === "r6")?.state).toBe("signed-out");
    expect(setup.signedOutAgents.some((row: any) => row.id === "r6")).toBe(true);
    expect(setup.agents.some((row: any) => row.id === "r6")).toBe(false);
    await probe("r6");
    // wait for the one resume but never fail here: the one assertion below is "exactly one resume, never a third", which a build with no resume (the base) reaches and fails too
    await expect.poll(() => sends() - start, { timeout: 8000 }).toBe(2).catch(() => undefined);
    await settle();
    // the resume stopped too: it is the owner's to send, and the chat and the count say so once
    for (let i = 0; i < 2; i++) expect(await probe("r6")).toMatchObject({ waiting: 1 });
    await settle();
    expect(waitingLines(await messages(bot.threadId))).toHaveLength(1);
    expect(sends() - start).toBe(2);
    expect(replies(await messages(bot.threadId))).toEqual([]);
  }, 90000);

  it("SIGNINNOTICE: the one automatic rerun announced an action before it stopped: its card stays and the question is not said to be unsent", async () => {
    const acting = join(fixture.info.dataDir, "r6-tool");
    rmSync(acting, { force: true });
    const bot = await newBot("r6tool"), start = sends();
    await send(bot, "act on the second try");
    await expect.poll(async () => (await messages(bot.threadId)).filter(m => m.tool?.authRequired).length, { timeout: 20000 }).toBe(1);
    await settle(500);
    writeFileSync(acting, "");
    await probe("r6tool");
    await expect.poll(async () => (await messages(bot.threadId)).filter(m => m.tool?.authRequired).length, { timeout: 20000 }).toBe(2);
    await settle();
    expect(await probe("r6tool")).not.toHaveProperty("waiting");
    await settle();
    expect(waitingLines(await messages(bot.threadId))).toEqual([]);
    expect(sends() - start).toBe(2);
  }, 90000);

  it("R4: two stopped messages in two chats on one engine each run once", async () => {
    writeFileSync(flag(), "");
    const one = await newBot("r4"), two = await newBot("r4");
    await send(one, "first line"); await send(two, "second line");
    await expect.poll(async () => (await Promise.all([one, two].map(async b => (await messages(b.threadId)).some(m => m.tool?.authRequired === true)))).every(Boolean), { timeout: 20000 }).toBe(true);
    rmSync(flag());
    await probe("r4");
    await expect.poll(async () => replies(await messages(one.threadId)).length + replies(await messages(two.threadId)).length, { timeout: 20000 }).toBe(2);
    await probe("r4");
    await settle();
    expect(replies(await messages(one.threadId)).length).toBe(1);
    expect(replies(await messages(two.threadId)).length).toBe(1);
  }, 90000);
  for (const [row, trigger, runWait, timeout] of [["R7", "manual", 20_000, 90_000], ["R10", "schedule", 100_000, 180_000]] as const) {
    it(`${row}: signing in does not repeat a ${trigger} routine run`, async () => {
      const invocations = () => existsSync(routineDumpFile()) ? readFileSync(routineDumpFile(), "utf8").split("\n").filter(Boolean).map(line => {
        const { threadId, turnId } = JSON.parse(line) as { threadId: string; turnId: string };
        return { threadId, turnId };
      }) : [];
      const bot = await newBot("r8"), start = invocations().length, others = sends();
      const { routine } = await api("POST", "/api/routines", { botId: bot.id, name: "Fixture routine", prompt: "say hello from the routine",
        schedule: { type: "once", at: Date.now() + (trigger === "manual" ? 3_600_000 : 12_000) } });
      expect(routine.id).toBeTruthy();
      if (trigger === "manual") await api("POST", `/api/routines/${routine.id}/run`, {});
      const readRun = async () => ((await api("GET", "/api/routines")).runs as RoutineRun[])
        .find(run => run.routineId === routine.id && run.finishedAt && run.threadId);
      await expect.poll(readRun, { timeout: runWait, interval: 500 }).toMatchObject({ triggerSource: trigger });
      const thread = (await readRun())!.threadId!;
      expect((await messages(thread)).some(m => m.tool?.authRequired)).toBe(true);
      const first = invocations().slice(start);
      expect(first).toEqual([{ threadId: thread, turnId: expect.any(String) }]);
      const chat = (await messages(bot.threadId)).map(m => m.id);
      expect(await probe("r8")).toEqual({ authenticated: true });
      // The confirmation can return with a send still queued or preparing its start.
      const scope = new URLSearchParams([["botId", bot.id], ["threadId", thread], ["threadId", bot.threadId]]);
      await expect.poll(() => api("GET", `/api/fixture-signin-drained?${scope}`), { timeout: runWait })
        .toEqual({ drained: true });
      await settle();
      expect((await messages(thread)).filter(m => toolName(m) === RESUMED_LINE)).toEqual([]);
      expect((await messages(bot.threadId)).filter(m => toolName(m) === RESUMED_LINE)).toEqual([]);
      expect(invocations().slice(start)).toEqual(first);
      expect(sends()).toBe(others);
      expect((await messages(bot.threadId)).map(m => m.id)).toEqual(chat);
      expect(((await api("GET", "/api/routines")).runs as RoutineRun[]).filter(run => run.routineId === routine.id)).toHaveLength(1);
    }, timeout);
  }

  it("R8: a peer's ask that stops needing sign-in is not run again by the sign-in as if the owner had typed it", async () => {
    const asker = await newBot("r7");
    await send(asker, "hold this turn open");
    const agentsEnv = join(fixture.info.dataDir, "r7-agents.json");
    await expect.poll(() => existsSync(agentsEnv), { timeout: 20000 }).toBe(true);
    const token = JSON.parse(readFileSync(agentsEnv, "utf8")).MURAGE_COMMS_TOKEN as string;
    const target = await newBot("r9"), start = sends();
    const ask = fetch(`${fixture.info.url}/api/internal/ask-bot`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}` }, body: JSON.stringify({ fromBotId: asker.id, fromThreadId: asker.threadId, toBotId: target.id, message: "peer question", depth: 0 }) }).catch(() => undefined);
    await expect.poll(() => sends() - start, { timeout: 30000 }).toBe(1);
    await settle(1000);
    await probe("r9");
    await settle();
    expect(sends() - start).toBe(1);
    expect((await messages(target.threadId)).filter(m => toolName(m) === RESUMED_LINE)).toEqual([]);
    writeFileSync(join(fixture.info.dataDir, "r7-gate"), "");
    await ask;
  }, 120000);
  it("R9: a bot's delegate hand-off that stops needing sign-in is not run again by the sign-in as if the owner had typed it", async () => {
    const asker = await newBot("r10");
    const raised = await raiseLevel(async (method, path, body) => {
      const response = await fetch(`${fixture.info.url}${path}`, { method, headers: { "content-type": "application/json", ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
      return { status: response.status, body: await response.json().catch(() => null) as any };
    }, asker.id, { autoApprove: true, fullAccess: true, acknowledgeFullAccess: true, acknowledgeLocalAuto: true, approvePeerComms: true });
    expect(raised.status, JSON.stringify(raised.body)).toBe(200);
    await send(asker, "hold this turn open");
    const agentsEnv = join(fixture.info.dataDir, "r10-agents.json");
    await expect.poll(() => existsSync(agentsEnv), { timeout: 20000 }).toBe(true);
    const token = JSON.parse(readFileSync(agentsEnv, "utf8")).MURAGE_COMMS_TOKEN as string;
    const target = await newBot("r11"), start = sends();
    const handoff = await fetch(`${fixture.info.url}/api/internal/delegate-bot`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}` }, body: JSON.stringify({ fromBotId: asker.id, fromThreadId: asker.threadId, toBotId: target.id, message: "take this on" }) });
    expect(handoff.status, JSON.stringify(await handoff.json().catch(() => null))).toBe(200);
    writeFileSync(join(fixture.info.dataDir, "r10-gate"), "");
    await expect.poll(() => sends() - start, { timeout: 30000 }).toBe(1);
    await settle(1000);
    await probe("r11");
    await settle();
    expect(sends() - start).toBe(1);
    expect((await messages(target.threadId)).filter(m => toolName(m) === RESUMED_LINE)).toEqual([]);
  }, 120000);

  it("TS-RESTORE sign-in keeps the original prompt private", async () => {
    const text = "Resume this message after signing in";
    const bot = await stoppedBot("r1", text);
    const line = (await messages(bot.threadId)).filter(m => m.role === "user" && m.text === text).map(m => m.id);
    rmSync(flag());
    await probe("r1");
    await expect.poll(async () => replies(await messages(bot.threadId)).length, { timeout: 20000 }).toBe(1);
    const response = await fetch(`${fixture.info.url}/api/threads/${bot.threadId}/messages?limit=100`, {
      headers: { "x-murage-companion": "1", "x-murage-door-token": String(process.env.MURAGE_TEST_DOOR_TOKEN) },
    });
    expect(response.status).toBe(200);
    const other = (await response.json() as { messages: any[] }).messages;
    const copies = (rows: any[]) => rows.filter(m => m.text === text).length;
    // H201 (f9ef63725a): the sign-in re-runs the stopped line from its own row, so the owner keeps one line, the same one they typed
    expect([copies(await messages(bot.threadId)), copies(other), replies(other).length]).toEqual([1, 0, 0]);
    expect((await messages(bot.threadId)).filter(m => m.role === "user" && m.text === text).map(m => m.id)).toEqual(line);
  }, 90000);

  /** Signed out and stopped, then signed in: how often the engines were handed this chat's line, and what the chat shows. */
  const handed = (threadId: string) => readFileSync(dumpFile(), "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line)).filter(row => row.threadId === threadId && !row.prompt).length;
  const ownerLines = (all: any[]) => all.filter(m => m.role === "user").map(m => m.text);
  it.each([[1, "Cancel"], [2, "Cancel"], [3, "window close"]] as const)(
    "%s: %s during deferred confirmation leaves the waiting message unsent", async (row, action) => {
      const instanceId = "cancel" + row, gate = join(fixture.info.dataDir, instanceId);
      const bot = await stoppedBot(instanceId, "keep this message");
      const child = new EventEmitter(), sender = Object.assign(new EventEmitter(), { send() {} });
      let reads = 0;
      const runner = createLocalEngineLogin({
        platform: "darwin",
        spawn: () => child, killTree() {},
        async api(path, body, options) {
          if (path === "/api/engine-signin-recipe") return { status: 200, body: { kind: "headless", argv: ["fixture"], env: {} } };
          if ((body as { signedIn?: boolean }).signedIn) writeFileSync(gate, "");
          else if (++reads === (row === 1 ? 2 : 3)) rmSync(flag());
          const response = await fetch(fixture.info.url + path, { method: "POST", headers: { "content-type": "application/json", ...headers },
            body: JSON.stringify(body), signal: options?.signal });
          return { status: response.status, body: await response.json() };
        },
      });
      const started = await runner.start({ sender, instanceId });
      if (!started.ok) throw Error(started.code);
      child.emit("close", 0);
      let stopped;
      try {
        await expect.poll(() => existsSync(gate + ".waiting"), { timeout: 10000 }).toBe(true);
        if (action === "Cancel") stopped = runner.stop({ sender, id: started.id });
        else sender.emit("destroyed");
        await settle(500);
      } finally { rmSync(gate, { force: true }); }
      await expect.poll(() => existsSync(gate + ".answered")).toBe(true);
      await settle();
      expect(handed(bot.threadId)).toBe(1);
      const all = await messages(bot.threadId);
      expect(ownerLines(all)).toEqual(["keep this message"]);
      expect(replies(all)).toEqual([]);
      if (stopped) expect(await stopped).toEqual({ ok: true });
      expect(runner.isOpen()).toBe(false);
      expect(await api("POST", "/api/engine-signin-probe", { instanceId })).toMatchObject({ authenticated: true });
      await probe(instanceId);
      await expect.poll(async () => replies(await messages(bot.threadId)).length, { timeout: 20000 }).toBe(1);
      expect(handed(bot.threadId)).toBe(2);
    }, 60000);
  it("Cancel after a retry retires the waiting send even if confirmation stays connected", async () => {
    const instanceId = "cancel4", gate = join(fixture.info.dataDir, instanceId);
    const bot = await stoppedBot(instanceId, "leave this here");
    const child = new EventEmitter(), sender = Object.assign(new EventEmitter(), { send() {} });
    let reads = 0, attempt: string | undefined, confirmation: any;
    const runner = createLocalEngineLogin({
      platform: "darwin",
      spawn: () => child, killTree() {},
      async api(path, body: any) {
        if (body.signedIn) { confirmation = body; writeFileSync(gate, ""); }
        else if (path.endsWith("probe") && ++reads === 3) rmSync(flag());
        // A transport can finish a request even after the desktop aborts it.
        const response = await fetch(fixture.info.url + path, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
        const result = await response.json() as any;
        if (path.endsWith("recipe") && body.signingIn) {
          attempt = result.attempt;
          return { status: response.status, body: { ...result, kind: "headless", argv: ["fixture"], env: {} } };
        }
        return { status: response.status, body: result };
      },
    });
    const started = await runner.start({ sender, instanceId });
    if (!started.ok) throw Error(started.code);
    child.emit("close", 0);
    try {
      await expect.poll(() => existsSync(gate + ".waiting"), { timeout: 10000 }).toBe(true);
      expect(await runner.stop({ sender, id: started.id })).toEqual({ ok: true });
    } finally { rmSync(gate, { force: true }); }
    await expect.poll(() => existsSync(gate + ".answered")).toBe(true);
    await settle();
    expect(handed(bot.threadId)).toBe(1);
    expect(attempt).toBeTruthy();
    expect(confirmation.attempt).toBe(attempt);
    await probe(instanceId);
    await settle();
    expect([handed(bot.threadId), replies(await messages(bot.threadId))]).toEqual([1, []]);
    await sendAgain(bot, "leave this here");
    await expect.poll(() => handed(bot.threadId)).toBe(2);
  });

  it.each([
    ["cancel7", "page opened again", "sent once"],
    ["cancel8", "sign-in window", "left for the owner"],
    ["cancel9", "Cancel while it changes", "never sent"],
    ["cancel10", "window fails to open, then Close", "never sent"],
    ["cancel11", "window fails to open, then the page", "sent once"],
    ["cancel12", "another page is refused, then Close", "never sent"],
    ["cancel13", "window fails to open, then Murage's window closes", "never sent"],
  ] as const)(
    "%s: %s, the waiting message is %s", async (instanceId, way, outcome) => {
      const bot = await stoppedBot(instanceId, "wait for the other way");
      const children: EventEmitter[] = [], phases: string[] = [];
      let alive = true;
      const sender = Object.assign(new EventEmitter(), { send(channel: string, payload: any) { for (const hear of channel.endsWith("closed") ? closed : data) hear(payload); } });
      const data: ((payload: any) => void)[] = [], closed: ((payload: any) => void)[] = [];
      const runner = createLocalEngineLogin({
        platform: "darwin", limits: { supervisorPollMs: 20 },
        spawn: () => { const child = new EventEmitter(); children.push(child); return child; },
        killTree(child) { queueMicrotask(() => child.emit("close", null)); },
        launchTerminal: async () => way.startsWith("window fails") ? { ok: false, code: "no-terminal" } : ({ ok: true, supervisor: { alive: () => alive, stop: async () => {} } }),
        async api(path, body: any, options) {
          const response = await fetch(fixture.info.url + path, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body), signal: options?.signal });
          const result = await response.json() as any;
          return { status: response.status, body: path.endsWith("recipe") && !body.cancelAttempt ? { ...result, kind: "headless", argv: ["fixture"], env: {} } : result };
        },
      });
      const bridge: LocalEngineLoginBridge = {
        preview: request => runner.preview(request), start: request => runner.start({ sender, ...request }), stop: request => runner.stop({ sender, ...request }),
        openTerminal: request => runner.openTerminal({ sender, ...request }),
        onData(hear) { data.push(hear); return () => {}; }, onClosed(hear) { closed.push(hear); return () => {}; },
      };
      const open = async () => {
        const dialog = openLocalLogin({ bridge, instanceId, onState: state => phases.push(state.phase) });
        await expect.poll(() => phases.at(-1)).toBe("ready");
        await dialog.open();
        expect(phases.at(-1)).toBe("waiting");
        return dialog;
      };
      let dialog = await open();
      const refuse = join(fixture.info.dataDir, instanceId + ".refuse");
      if (instanceId === "cancel12") writeFileSync(refuse, "");
      const changing = way.includes("window") && !way.startsWith("Cancel") ? dialog.openTerminal() : dialog.reopen();
      if (way.startsWith("Cancel")) expect(await dialog.stop()).toBe(true);
      await changing;
      if (way.includes("then")) expect([phases.at(-1), children.length]).toEqual([instanceId === "cancel12" ? "refused" : "closed", 1]);
      if (way.endsWith("then Close")) expect(await dialog.stop()).toBe(true);
      if (way.endsWith("window closes")) sender.emit("destroyed");
      if (way.endsWith("then the page")) await dialog.reopen();
      rmSync(refuse, { force: true });
      // A later sign-in of its own, by the same real path.
      if (outcome === "never sent") { await settle(500); dialog = await open(); }
      rmSync(flag());
      if (way === "sign-in window") alive = false;
      else children.at(-1)!.emit("close", 0);
      await expect.poll(() => phases.at(-1), { timeout: 20000 }).toBe("closed");
      await settle();
      const all = await messages(bot.threadId);
      expect([handed(bot.threadId), replies(all).length]).toEqual(outcome === "sent once" ? [2, 1] : [1, 0]);
      // A line an earlier Cancel kept from running by itself still waits, so the later sign-in says so.
      expect(waitingLines(all)).toHaveLength(outcome === "sent once" ? 0 : 1);
      expect(ownerLines(await messages(bot.threadId))).toEqual(["wait for the other way"]);
      expect(runner.isOpen()).toBe(false);
    }, 60000);

  it("a late confirmation cannot use a replaced attempt to send a new line", async () => {
    const instanceId = "cancel5", start = () => api("POST", "/api/engine-signin-recipe", { instanceId, signingIn: true });
    const old = await start();
    const current = await start();
    const bot = await stoppedBot(instanceId, "wait for the current attempt");
    rmSync(flag());
    const confirm = (attempt: string) => fetch(fixture.info.url + "/api/engine-signin-probe", { method: "POST",
      headers: { "content-type": "application/json", ...headers }, body: JSON.stringify({ instanceId, signedIn: true, attempt }) });
    expect((await confirm(old.attempt)).status).toBe(409);
    expect(handed(bot.threadId)).toBe(1);
    expect((await confirm(current.attempt)).status).toBe(200);
    await expect.poll(() => handed(bot.threadId)).toBe(2);
    expect((await confirm(current.attempt)).status).toBe(409);
  });

  it("does not resend a waiting line retired in storage while the login is checked", async () => {
    const instanceId = "cancel6", gate = join(fixture.info.dataDir, instanceId);
    const bot = await stoppedBot(instanceId, "already retired");
    rmSync(flag());
    writeFileSync(gate, "");
    const checking = probe(instanceId);
    try {
      await expect.poll(() => existsSync(gate + ".waiting"), { timeout: 10000 }).toBe(true);
      const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"));
      try {
        expect(db.prepare("DELETE FROM transcript_index_state WHERE name GLOB 'engine_stop:*' AND instr(name,?)>0").run(bot.threadId).changes).toBe(1);
      } finally { db.close(); }
    } finally { rmSync(gate, { force: true }); }
    expect(await checking).toMatchObject({ authenticated: true });
    await settle();
    expect(handed(bot.threadId)).toBe(1);
    expect(replies(await messages(bot.threadId))).toEqual([]);
  });

  const signInCard = (all: any[]) => all.filter(m => toolName(m).startsWith("error:")).length;

  /** The card's own Send again (ChatView.tsx regenerate): the stored line is run again from where it is. */
  const sendAgain = async (bot: { id: string; threadId: string }, text: string) => {
    const line = (await messages(bot.threadId)).filter(m => m.role === "user" && m.text === text).at(-1);
    await api("POST", `/api/bots/${bot.id}/messages/${line.id}/edit`, { threadId: bot.threadId, text });
  };

  for (const early of ["", "1"]) for (const after of ["tool", "text", "delta", "finished", "warned", "usage", "thinking"]) {
    it(`R12: a turn that began work (${after}${early && ", before its id"}) is left to the owner after the sign-in; Send again runs it once`, async () => {
      const text = `one step then sign out (${after}${early})`, cards = after === "warned" ? 2 : 1;
      writeFileSync(flag(), "");
      const bot = await newBot(`w-${after}${early}`);
      await send(bot, text);
      await expect.poll(async () => signInCard(await messages(bot.threadId)), { timeout: 20000 }).toBe(cards);
      await settle(500);
      rmSync(flag());
      expect(await probe(`w-${after}${early}`)).not.toHaveProperty("waiting");
      await settle(3000);
      const all = await messages(bot.threadId);
      expect(handed(bot.threadId)).toBe(1);
      expect(all.filter(m => toolName(m) === RESUMED_LINE)).toEqual([]);
      // nothing is lost: the line and the card that offers it again stay, and sending it by hand works
      expect(ownerLines(all)).toEqual([text]);
      expect(signInCard(all)).toBe(cards);
      expect(waitingLines(all)).toEqual([]);
      await sendAgain(bot, text);
      await expect.poll(async () => replies(await messages(bot.threadId)).length, { timeout: 20000 }).toBe(1);
      expect(handed(bot.threadId)).toBe(2);
    }, 90000);
  }

  for (const early of ["", "1"]) it(`R13: Murage's own working chip is no work: the line still runs once by itself${early && " (before its id)"}`, async () => {
    writeFileSync(flag(), "");
    const bot = await newBot(`w-notice${early}`);
    await send(bot, "only a chip");
    await expect.poll(async () => signInCard(await messages(bot.threadId)), { timeout: 20000 }).toBe(1);
    await settle(500);
    rmSync(flag());
    await probe(`w-notice${early}`);
    await expect.poll(async () => replies(await messages(bot.threadId)).length, { timeout: 20000 }).toBe(1);
    expect(handed(bot.threadId)).toBe(2);
  }, 90000);

  const movedFolder = () => { const dir = join(fixture.info.dataDir, "other-folder"); mkdirSync(dir, { recursive: true }); return dir; };
  it.each([
    { what: "engine", patch: () => ({ modelSelection: { instanceId: "m2", model: "late-1" } }) },
    { what: "model", patch: () => ({ modelSelection: { instanceId: "m1", model: "late-2" } }) },
    { what: "folder", patch: () => ({ cwd: movedFolder() }) },
  ])("R14: a chat whose $what the owner changed meanwhile keeps the line for the owner", async ({ what, patch }) => {
    const text = `say hello after a change of ${what}`;
    const bot = await stoppedBot("m1", text);
    await api("PATCH", `/api/bots/${bot.id}/tasks/${bot.threadId}`, patch());
    rmSync(flag());
    await probe("m1");
    await settle(3000);
    const all = await messages(bot.threadId);
    expect(handed(bot.threadId)).toBe(1);
    expect(all.filter(m => toolName(m) === RESUMED_LINE)).toEqual([]);
    expect(ownerLines(all)).toEqual([text]);
    expect(all.filter(m => toolName(m) === CHANGED_LINE)).toHaveLength(1);
    expect(signInCard(all)).toBe(1);
    await sendAgain(bot, text);
    await expect.poll(async () => replies(await messages(bot.threadId)).length, { timeout: 20000 }).toBe(1);
    expect(handed(bot.threadId)).toBe(2);
  }, 90000);

  it("R14b: metered billing leaves the line for the owner without assuming an API key", async () => {
    const bot = await stoppedBot("m4", "say hello on a paid key");
    rmSync(flag());
    await probe("m4");
    await settle(3000);
    const all = await messages(bot.threadId);
    expect(handed(bot.threadId)).toBe(1);
    expect(ownerLines(all)).toEqual(["say hello on a paid key"]);
    expect(all.filter(m => toolName(m) === KEY_LINE)).toHaveLength(1);
    expect(signInCard(all)).toBe(1);
  }, 90000);

  it("SIGNINNOTICE: a sign-in from Settings says in every waiting chat that the question was not sent, counts them, and sends none", async () => {
    const bots = [await stoppedBot("m5", "first waiting question"), await stoppedBot("m5", "second waiting question")];
    rmSync(flag());
    // a repeated confirmation counts again and writes nothing more
    for (let i = 0; i < 2; i++) expect(await probe("m5")).toMatchObject({ authenticated: true, waiting: 2 });
    await settle();
    for (const bot of bots) {
      const all = await messages(bot.threadId);
      expect(handed(bot.threadId)).toBe(1);
      expect(toolName(all.at(-1))).toBe(NOT_SENT_LINE);
      expect(waitingLines(all)).toHaveLength(1);
    }
    await sendAgain(bots[0]!, "first waiting question");
    await expect.poll(async () => replies(await messages(bots[0]!.threadId)).length, { timeout: 20000 }).toBe(1);
    expect(await probe("m5")).toMatchObject({ waiting: 1 });
    expect(handed(bots[1]!.threadId)).toBe(1);
  }, 90000);

  for (const way of ["Settings", "the chat"]) it.each([
    ["parent-early-tool-unauthorized", "an action announced, then 401", 0],
    ["parent-early-text-unauthorized", "words begun, then 401", 0],
    ["unauthorized", "401 before anything", 1],
  ] as const)(`SIGNINNOTICE: Codex, signed in from ${way}: %s (%s) is said to be unsent %i time(s)`, async (mode, _what, unsent) => {
    const instanceId = `codex-${mode}`, text = `codex question from ${way}`;
    const { bot } = await api("POST", "/api/bots", { name: "Codex bot", modelSelection: { instanceId, model: "gpt-5.5" } });
    await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false });
    await send(bot, text);
    const card = async () => (await messages(bot.threadId)).find(m => m.tool?.authRequired);
    await expect.poll(card, { timeout: 20000 }).toBeTruthy();
    await settle(500);
    const before = await card(), messageId = (await messages(bot.threadId)).find(m => m.role === "user").id;
    // the real card says both things in one row
    expect(toolName(before).includes("A tool action may have run. Check its effects before trying again.")).toBe(mode === "parent-early-tool-unauthorized");
    const count = waitingLines(await messages(bot.threadId)).length;
    const answer = await api("POST", "/api/engine-signin-probe", { instanceId, signedIn: true, ...(way === "the chat" && { botId: bot.id, threadId: bot.threadId, messageId }) });
    expect(answer.authenticated).toBe(true);
    await settle();
    const all = await messages(bot.threadId);
    expect(waitingLines(all).length - count).toBe(unsent);
    expect(all.find(m => m.id === before.id)).toEqual(before);
    expect(ownerLines(all)).toEqual([text]);
    if (way === "Settings") {
      if (unsent) expect(answer.waiting).toBeGreaterThan(0);
      else expect(answer).not.toHaveProperty("waiting");
    }
  }, 90000);

  const longAfter = (what: "tool" | "notice") => writeFileSync(join(fixture.info.dataDir, "long-after"), what);
  const rowsIn = (threadId: string) => {
    const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true });
    try { return (db.prepare("SELECT count(*) AS n FROM messages WHERE thread_id=? AND kind='activity'").get(threadId) as { n: number }).n; } finally { db.close(); }
  };
  for (const way of ["Settings", "the chat"]) it.each(["subscription", "unknown"])(`SIGNINNOTICE: signed in from ${way} (payer %s) after a newer question's turn of more than 1,000 steps, the older question is not waiting: the newer card stays and nothing is sent`, async payer => {
    const instanceId = `long-${payer}`;
    rmSync(join(fixture.info.dataDir, "long-after"), { force: true });
    const bot = await stoppedBot(instanceId, "the older question");
    longAfter("tool");
    await send(bot, "the newer question");
    await expect.poll(async () => toolName((await messages(bot.threadId)).at(-1)).startsWith("error:"), { timeout: 60000 }).toBe(true);
    await settle(500);
    expect(rowsIn(bot.threadId)).toBeGreaterThan(1000);
    const before = await messages(bot.threadId), messageId = before.at(-1).tool.sourceMessageId
      ?? (await api("GET", `/api/threads/${bot.threadId}/messages?limit=2000`)).messages.findLast((m: any) => m.role === "user").id;
    rmSync(flag());
    const answer = await api("POST", "/api/engine-signin-probe", { instanceId, signedIn: true, ...(way === "the chat" && { botId: bot.id, threadId: bot.threadId, messageId }) });
    await settle();
    expect(handed(bot.threadId)).toBe(2);
    expect(await messages(bot.threadId)).toEqual(before);
    expect(answer).toMatchObject({ authenticated: true });
    expect(answer).not.toHaveProperty("waiting");
  }, 120000);

  for (const way of ["Settings", "the chat"]) it.each(["stopped", "answered"])(`SIGNINNOTICE: the edit was %s, then back on the older version, signed in from ${way}: nothing is sent until the owner sends it`, async edit => {
    const slow = join(fixture.info.dataDir, "edit-slow");
    const bot = await stoppedBot("edit", "the older version");
    const messageId = (await messages(bot.threadId)).find(m => m.role === "user").id;
    if (edit === "stopped") writeFileSync(slow, ""); else rmSync(flag());
    await api("POST", `/api/bots/${bot.id}/messages/${messageId}/edit`, { threadId: bot.threadId, text: "the newer version" });
    await expect.poll(() => handed(bot.threadId), { timeout: 20000 }).toBe(2);
    if (edit === "stopped") await api("POST", `/api/bots/${bot.id}/interrupt`, { threadId: bot.threadId });
    else await expect.poll(async () => replies(await messages(bot.threadId)).length, { timeout: 20000 }).toBe(1);
    await settle(500);
    await api("POST", `/api/bots/${bot.id}/active-branch`, { threadId: bot.threadId, messageId });
    rmSync(flag(), { force: true }); rmSync(slow, { force: true });
    const response = await fetch(`${fixture.info.url}/api/engine-signin-probe`, { method: "POST", headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify({ instanceId: "edit", signedIn: true, ...(way === "the chat" && { botId: bot.id, threadId: bot.threadId, messageId }) }) });
    await settle();
    expect(handed(bot.threadId)).toBe(2);
    // the chat's own card answers that the chat has to be looked at first; Settings says that the question waits
    expect(response.status).toBe(way === "the chat" ? 409 : 200);
    if (way === "Settings") expect(waitingLines(await messages(bot.threadId))).toHaveLength(1);
    const before = replies(await messages(bot.threadId)).length;
    await send(bot, "the older version");
    await expect.poll(async () => replies(await messages(bot.threadId)).length, { timeout: 20000 }).toBe(before + 1);
    expect(handed(bot.threadId)).toBe(3);
  }, 90000);

  it("SIGNINNOTICE: a waiting question with more than 1,000 rows of its own still gets its line", async () => {
    longAfter("notice");
    const bot = await stoppedBot("long-unknown", "one question, many rows");
    await expect.poll(() => rowsIn(bot.threadId), { timeout: 60000 }).toBeGreaterThan(1000);
    rmSync(flag());
    expect(await probe("long-unknown")).toMatchObject({ authenticated: true, waiting: 1 });
    await settle();
    expect(toolName((await messages(bot.threadId)).at(-1))).toBe(NOT_SENT_LINE);
    expect(handed(bot.threadId)).toBe(1);
  }, 120000);

  it("SIGNINNOTICE: a login that was already there keeps the reason true: another engine is named as a change, a hidden bot is not counted", async () => {
    const moved = await stoppedBot("m1", "moved meanwhile"), hidden = await stoppedBot("m1", "hidden meanwhile");
    await api("PATCH", `/api/bots/${moved.id}/tasks/${moved.threadId}`, { modelSelection: { instanceId: "m2", model: "late-1" } });
    await api("PATCH", `/api/bots/${hidden.id}`, { hidden: true });
    rmSync(flag());
    expect(await api("POST", "/api/engine-signin-probe", { instanceId: "m1", signedIn: true, setupOnly: true })).toMatchObject({ waiting: 1 });
    await settle();
    expect(toolName((await messages(moved.threadId)).at(-1))).toBe(CHANGED_LINE);
    expect(waitingLines(await messages(hidden.threadId))).toEqual([]);
    expect([handed(moved.threadId), handed(hidden.threadId)]).toEqual([1, 1]);
  }, 90000);

  it.each([["m5", "an engine that does not say who pays"], ["m4", "an engine that charges per use"]])("SIGNINNOTICE: signed in to %s (%s) after the chat moved to another engine, the line says the engine changed and never names the old one", async instanceId => {
    const text = "sent before the move";
    const bot = await stoppedBot(instanceId, text);
    await api("PATCH", `/api/bots/${bot.id}/tasks/${bot.threadId}`, { modelSelection: { instanceId: "m2", model: "late-1" } });
    rmSync(flag());
    // an earlier case may have left a question of its own on this engine
    for (let i = 0; i < 2; i++) expect((await probe(instanceId)).waiting).toBeGreaterThan(0);
    await settle();
    const all = await messages(bot.threadId), card = all.findIndex(m => m.tool?.authRequired);
    expect(all.slice(card + 1).map(toolName)).toEqual([CHANGED_LINE]);
    expect(handed(bot.threadId)).toBe(1);
  }, 90000);

  it("R14c: an engine that does not say who pays leaves the line for the owner, whose Send again runs it once", async () => {
    const text = "say hello, payer unknown";
    const bot = await stoppedBot("m5", text);
    const messageId = (await messages(bot.threadId)).find(m => m.role === "user" && m.text === text).id;
    rmSync(flag());
    const answer = await api("POST", "/api/engine-signin-probe", { instanceId: "m5", signedIn: true, botId: bot.id, threadId: bot.threadId, messageId });
    await settle(3000);
    const all = await messages(bot.threadId);
    expect(handed(bot.threadId)).toBe(1);
    expect(answer.notice).toBe("Your message was not sent again.");
    expect(ownerLines(all)).toEqual([text]);
    expect(all.filter(m => [RESUMED_LINE, CHANGED_LINE, KEY_LINE].includes(toolName(m)))).toEqual([]);
    expect(signInCard(all)).toBe(1);
    await sendAgain(bot, text);
    await expect.poll(async () => replies(await messages(bot.threadId)).length, { timeout: 20000 }).toBe(1);
    expect(handed(bot.threadId)).toBe(2);
  }, 90000);

  it("R16: an ordinary sign-in in the middle of a chat: the stopped line runs by itself, once, and the chat goes on", async () => {
    rmSync(flag(), { force: true });
    const bot = await newBot("m1");
    await send(bot, "first line");
    await expect.poll(async () => replies(await messages(bot.threadId)).length, { timeout: 20000 }).toBe(1);
    await settle(500);
    writeFileSync(flag(), "");
    await send(bot, "second line");
    await expect.poll(async () => signInCard(await messages(bot.threadId)), { timeout: 20000 }).toBe(1);
    await settle(500);
    rmSync(flag());
    await probe("m1");
    await expect.poll(async () => replies(await messages(bot.threadId)).length, { timeout: 20000 }).toBe(2);
    await probe("m1");
    await settle(1500);
    await send(bot, "third line");
    await expect.poll(async () => replies(await messages(bot.threadId)).length, { timeout: 20000 }).toBe(3);
    const all = await messages(bot.threadId);
    expect(ownerLines(all)).toEqual(["first line", "second line", "third line"]);
    expect(all.filter(m => toolName(m) === RESUMED_LINE)).toHaveLength(1);
    expect(handed(bot.threadId)).toBe(4);
  }, 90000);

  type Busy = { what: string; restart: boolean; edited?: true; runs?: true; patch?: () => unknown; account?: true };
  const busyRows: Busy[] = [
    { what: "nothing", restart: false, runs: true },
    { what: "nothing", restart: true, runs: true },
    { what: "engine", restart: false, patch: () => ({ modelSelection: { instanceId: "m2", model: "late-1" } }) },
    { what: "engine", restart: true, patch: () => ({ modelSelection: { instanceId: "m2", model: "late-1" } }) },
    { what: "model", restart: true, patch: () => ({ modelSelection: { instanceId: "m3", model: "late-2" } }) },
    { what: "folder", restart: true, patch: () => ({ cwd: movedFolder() }) },
    { what: "account", restart: true, account: true },
    { what: "metered", restart: false },
    { what: "unknown", restart: true },
    { what: "nothing", restart: true, edited: true, runs: true },
    { what: "engine", restart: true, edited: true, patch: () => ({ modelSelection: { instanceId: "m2", model: "late-1" } }) },
  ];
  it.each(busyRows)("R15: $what changed while the line waits for a busy bot (restart $restart, edited $edited, runs by itself $runs)", async ({ what, restart, edited, runs, patch, account }) => {
    const first = `say hello while the bot is busy (${what} ${restart} ${edited})`, text = edited ? `${first} again` : first, gate = join(fixture.info.dataDir, "m3-gate");
    rmSync(`${gate}.waiting`, { force: true });
    writeFileSync(gate, "");
    const bot = await stoppedBot("m3", first), other = await newBot("m2");
    if (edited) {
      const line = (await messages(bot.threadId)).filter(m => m.role === "user").at(-1);
      await api("POST", `/api/bots/${bot.id}/messages/${line.id}/edit`, { threadId: bot.threadId, text });
      await expect.poll(async () => { const all = await messages(bot.threadId); return [ownerLines(all).at(-1), toolName(all.at(-1)).startsWith("error:")]; }, { timeout: 20000 }).toEqual([text, true]);
      await settle(500);
    }
    const shown = await messages(bot.threadId), before = handed(bot.threadId), cards = signInCard(shown), lines = ownerLines(shown);
    const room = (await api("POST", "/api/groups", { name: "Occupied room", memberIds: [bot.id, other.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: bot.id } } })).group;
    rmSync(gate); rmSync(flag());
    await api("POST", `/api/groups/${room.id}/messages`, { text: "keep the bot busy" });
    await expect.poll(() => existsSync(`${gate}.waiting`), { timeout: 20000 }).toBe(true);
    await probe("m3");
    await expect.poll(async () => (await messages(bot.threadId)).filter(m => toolName(m) === RESUMED_LINE).length, { timeout: 20000 }).toBe(1);
    const mode = join(fixture.info.dataDir, "m3-mode");
    if (what === "metered" || what === "unknown") writeFileSync(mode, what === "metered" ? what : "");
    if (patch) await api("PATCH", `/api/bots/${bot.id}/tasks/${bot.threadId}`, patch());
    if (restart) {
      const child = fixture.child, exited = new Promise(resolve => child.once("exit", resolve));
      child.kill("SIGKILL");
      await exited;
      if (account) writeFileSync(join(fixture.info.dataDir, "m3-account"), "");
      await fixture.restart();
      const proof = await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string };
      headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
    }
    writeFileSync(gate, "");
    if (runs) {
      await expect.poll(async () => replies(await messages(bot.threadId)).length, { timeout: 20000 }).toBe(1);
      expect(handed(bot.threadId)).toBe(before + 1);
      expect(ownerLines(await messages(bot.threadId))).toEqual(lines);
      return;
    }
    // wait for the line's own card, but let the hand-off assertion below judge
    await expect.poll(async () => signInCard(await messages(bot.threadId)), { timeout: 15000 }).toBe(cards + 1).catch(() => undefined);
    await settle();
    const all = await messages(bot.threadId);
    rmSync(mode, { force: true });
    expect(handed(bot.threadId)).toBe(before);
    expect(signInCard(all)).toBe(cards + 1);
    expect(all.filter(m => [RESUMED_LINE, CHANGED_LINE].includes(toolName(m))).map(toolName)).toEqual([CHANGED_LINE]);
    expect(replies(all)).toEqual([]);
    expect(ownerLines(all)).toEqual(lines);
    await sendAgain(bot, text);
    await expect.poll(async () => replies(await messages(bot.threadId)).length, { timeout: 20000 }).toBe(1);
    expect(handed(bot.threadId)).toBe(before + 1);
  }, 120000);

  it("R17: the line that says why a message was not sent is that message's own; an earlier message's line stays", async () => {
    const gate = join(fixture.info.dataDir, "m3-gate");
    writeFileSync(gate, ""); rmSync(`${gate}.waiting`, { force: true }); // the gate is open while the file is there
    const bot = await stoppedBot("m3", "the earlier message"), other = await newBot("m2");
    rmSync(flag());
    await probe("m3");
    await expect.poll(async () => replies(await messages(bot.threadId)).length, { timeout: 20000 }).toBe(1);
    writeFileSync(flag(), "");
    const failures = async () => (await messages(bot.threadId)).filter(m => toolName(m).startsWith("error:")).length, failed = await failures();
    await send(bot, "the later message");
    await expect.poll(failures, { timeout: 20000 }).toBe(failed + 1);
    await settle(500);
    const room = (await api("POST", "/api/groups", { name: "Occupied room", memberIds: [bot.id, other.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: bot.id } } })).group;
    rmSync(gate); rmSync(flag());
    await api("POST", `/api/groups/${room.id}/messages`, { text: "keep the bot busy" });
    await expect.poll(() => existsSync(`${gate}.waiting`), { timeout: 20000 }).toBe(true);
    await probe("m3");
    const resumed = async () => (await messages(bot.threadId)).filter(m => toolName(m) === RESUMED_LINE);
    await expect.poll(async () => (await resumed()).length, { timeout: 20000 }).toBe(2);
    const [earlier, later] = await resumed();
    await api("PATCH", `/api/bots/${bot.id}/tasks/${bot.threadId}`, { modelSelection: { instanceId: "m2", model: "late-1" } });
    const child = fixture.child, exited = new Promise(resolve => child.once("exit", resolve));
    child.kill("SIGKILL");
    await exited;
    // The later line as another version may have worded it: only its id still says whose it is.
    const { DatabaseSync } = await import("node:sqlite");
    const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"));
    expect(db.prepare("UPDATE messages SET json=replace(json, ?, ?) WHERE thread_id=? AND id=?").run(RESUMED_LINE, "Sent again after the sign-in.", bot.threadId, later.id).changes).toBe(1);
    db.close();
    await fixture.restart();
    const proof = await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string };
    headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
    writeFileSync(gate, "");
    await expect.poll(async () => (await messages(bot.threadId)).some(m => toolName(m) === CHANGED_LINE), { timeout: 20000 }).toBe(true);
    const byId = new Map((await messages(bot.threadId)).map(m => [m.id, toolName(m)]));
    expect([byId.get(earlier.id), byId.get(later.id)]).toEqual([RESUMED_LINE, CHANGED_LINE]);
  }, 120000);
});
