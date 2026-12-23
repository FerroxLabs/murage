// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// q1026-askphone: a turn the owner starts from a phone knows which phone asked. Its phone tools run on that phone, never on another
// paired one, and its context says "my phone" is that phone. A turn started at the desktop keeps today's choice. Real server, two phones
// registered through PUT /api/phones/self, owner lines through POST /api/bots/:id/messages (with the door's send-device header, as the
// companion door forwards a phone's chat send) and POST /api/phones/self/ask; the phone tool call reaches /api/internal/device/call.
import { mkdirSync, mkdtempSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it, onTestFailed } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { removeTempDir } from "./testing/cleanup.ts";
import { raiseLevel } from "./testing/raise-level.ts";
import { SEND_NOTICE_ENGLISH } from "../shared/send-notice.ts";

const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
const posixOnly = describe.skipIf(process.platform === "win32");
// the suite hands every fixture server this launch secret (testing/setup.ts): the door's token and the companion's launch proof here
const DOOR = "c".repeat(64);
const hex = (d: string) => `${d.repeat(8)}-${d.repeat(4)}-4${d.repeat(3)}-8${d.repeat(3)}-${d.repeat(12)}`;
/** The phone that asks. Registered first, so the registry's own pick (newest first) is the other phone. */
const PHONE_A = hex("2");
/** Another paired phone with the same tools, registered last: the pick a desktop turn gets. */
const PHONE_B = hex("3");
/** A paired browser on a laptop: the door names it on a send too, but it is not a registered phone. */
const LAPTOP = hex("4");
/** A third paired phone app with phone tools switched off: chat-paired, never registered for phone tools. */
const PHONE_C = hex("5");
const ASKING_LINE = `"my phone" means that phone`;

let fixture: VerificationServer;
let desktop: Record<string, string> = {};
let dir = "";
let counter = 0;

const askDir = () => join(fixture.info.dataDir, "ask");
const api = async (method: string, path: string, body?: unknown, extra: Record<string, string> = desktop) => {
  const response = await fetch(`${fixture.info.url}${path}`, { method, headers: { "content-type": "application/json", ...extra }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await response.text();
  return { status: response.status, body: (text && response.headers.get("content-type")?.includes("application/json") ? JSON.parse(text) : { error: text }) as any };
};
/** The door's phone envelope (companion/src/phone-door.ts phoneForwardHeaders). */
const jobsEnv = (deviceId: string): Record<string, string> => ({ "x-test-bare-loopback": "1", "x-murage-door-token": DOOR, "x-murage-phone-device": deviceId, "x-murage-phone-scope": "jobs" });
const askEnv = (deviceId: string): Record<string, string> => ({ "x-test-bare-loopback": "1", "x-murage-door-token": DOOR, "x-murage-phone-device": deviceId, "x-murage-phone-scope": "ask", "x-murage-phone-ask-gen": "1", "x-murage-paired-profile": DOOR });
/** A paired device's chat send as the companion door forwards it: the launch proof, the registry's device id (q1026-askpush) and its
 *  class, app or browser (companion/src/routes.ts sendDeviceHeaders). */
const phoneDoor = (deviceId: string, cls: "app" | "browser" = "app"): Record<string, string> => ({ "x-test-bare-loopback": "1", "x-murage-companion": "1", "x-murage-companion-token": DOOR, "x-murage-paired-profile": DOOR, "x-murage-send-device": deviceId, "x-murage-send-device-class": cls });
const jobsOn = async (device: string, botId: string): Promise<any[]> => ((await api("GET", "/api/phones/self/jobs", undefined, jobsEnv(device))).body.jobs ?? []).filter((job: any) => job.bot?.id === botId);
const botState = async (id: string) => (await api("GET", "/api/bots?messages=0")).body.bots.find((bot: any) => bot.id === id);
const idle = async (id: string) => { await expect.poll(async () => (await botState(id))?.busy, { timeout: 30000 }).toBe(false); };
const arm = (name: string) => writeFileSync(join(askDir(), name), "");
const release = () => writeFileSync(join(askDir(), "release"), "");
const turns = (threadId: string): any[] => {
  try { return readFileSync(join(askDir(), "dump.jsonl"), "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line)).filter((row) => row.threadId === threadId && !row.steer); } catch { return []; }
};
const messages = async (threadId: string) => (await api("GET", `/api/threads/${threadId}/messages?limit=200`)).body.messages as any[];
const createBot = async (name: string, autoApprove = true, instanceId = "tools") => {
  const created = await api("POST", "/api/bots", { name, modelSelection: { instanceId, model: instanceId === "signin" ? "late-1" : "ask-1" } });
  expect(created.status).toBe(201);
  const bot = created.body.bot as { id: string; threadId: string };
  // Auto, so the call opens its job at once (Ask holds it for a review first).
  expect((await api("PATCH", `/api/bots/${bot.id}`, { autoApprove, computer: "off", phoneApps: { calendar: "read" } })).status).toBe(200);
  return bot;
};
/** No limits: phone tools ride every owner turn, a queued one too (index.ts noLimitsPhone); at a lower level only a fresh idle send gets them. */
const noLimits = async (bot: { id: string }) => {
  expect((await raiseLevel((method, path, body) => api(method, path, body), bot.id, { noLimits: true, acknowledgeNoLimits: true })).status).toBe(200);
};
/** Starts an owner turn with `headers` and holds it open; returns its phone-jobs env (null when no phone tools were mounted). */
const holdTurn = async (bot: { id: string; threadId: string }, text: string, headers: Record<string, string>) => {
  for (const name of ["phone-jobs-env.json", "live", "release"]) rmSync(join(askDir(), name), { force: true });
  arm("hold");
  const before = turns(bot.threadId).length;
  expect((await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text, sendId: `askphone-${Date.now()}-${++counter}-padding` }, headers)).status).toBe(202);
  await expect.poll(() => existsSync(join(askDir(), "live")) && turns(bot.threadId).length > before, { timeout: 30000 }).toBe(true);
  const env = existsSync(join(askDir(), "phone-jobs-env.json")) ? JSON.parse(readFileSync(join(askDir(), "phone-jobs-env.json"), "utf8")) as Record<string, string> : null;
  return { env, turn: turns(bot.threadId).at(-1) };
};
const CAL = { tool: "phone_calendar_read", args: { start: "2026-10-26T09:00:00Z", end: "2026-10-26T17:00:00Z" } };
/** Which phone was offered this bot's job: polls both phones until one has it. */
const offeredTo = async (botId: string): Promise<string[]> => {
  let holders: string[] = [];
  await expect.poll(async () => {
    holders = [];
    for (const device of [PHONE_A, PHONE_B]) {
      const jobs = (await api("GET", "/api/phones/self/jobs", undefined, jobsEnv(device))).body.jobs ?? [];
      if (jobs.some((job: any) => job.bot?.id === botId)) holders.push(device);
    }
    return holders.length;
  }, { timeout: 30000 }).toBeGreaterThan(0);
  return holders;
};

/** Ends the turn: each phone declines this bot's offered job (the call then answers at once), the turn is released and the bot goes idle. */
const finish = async (bot: { id: string }, call?: Promise<unknown>) => {
  for (const device of [PHONE_A, PHONE_B]) {
    const jobs = (await api("GET", "/api/phones/self/jobs", undefined, jobsEnv(device))).body.jobs ?? [];
    for (const job of jobs.filter((j: any) => j.bot?.id === bot.id)) await api("POST", `/api/phones/self/jobs/${job.operationId}/decline`, { offerId: job.offerId }, jobsEnv(device));
  }
  release();
  // a held call answers once its card is settled; never let cleanup outlast the test's own assertions
  await Promise.race([call, new Promise((resolve) => setTimeout(resolve, 15000))]);
  await idle(bot.id).catch(() => undefined);
};

posixOnly("a turn started from a phone uses the asking phone (q1026-askphone)", () => {
  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "murage-askphone-"));
    fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: `
      // MAIN-RULING r637 (:43661), a test-only pre-dispatch hold: a row Murage runs again from a stored line (a limit failover copy) is
      // claimed by startFromLine before anything of it runs. With 'hold-copy' armed the claim waits right before that (the row is still
      // queued), writes the row's seq to 'copy-held' and stays there until the test stops the server.
      const { registerHooks } = await import('node:module');
      const holdCopy = \`
;{const __fs=process.getBuiltinModule('node:fs');const __dir=process.env.MURAGE_DATA_DIR+'/ask/';const __from=SendStore.prototype.startFromLine;
SendStore.prototype.startFromLine=function(seq,lineId){if(__fs.existsSync(__dir+'park-copy')){if(!__fs.existsSync(__dir+'copy-held'))__fs.writeFileSync(__dir+'copy-held',String(seq));throw Object.assign(new Error('test: copy parked'),{code:'forget_held'});}if(__fs.existsSync(__dir+'hold-copy')){__fs.writeFileSync(__dir+'copy-held',String(seq));const __w=new Int32Array(new SharedArrayBuffer(4));while(__fs.existsSync(__dir+'hold-copy'))Atomics.wait(__w,0,0,50);}return __from.call(this,seq,lineId);};
const __recover=SendStore.prototype.recover;SendStore.prototype.recover=function(){if(__fs.existsSync(__dir+'throw-recover'))throw new Error('test: send recovery fails');return __recover.call(this);};}
\`;
      // ASTRA :43984 (R5fst), test-only: with 'park-copy' armed that claim does not happen and the server keeps serving: the drain reads the
      // row as held (nothing of it ran), the row stays queued with its line, and its seq goes to 'copy-held' once.
      // ARBITER :43716 (R5sev, R5syr), test-only: with 'evict-sends' armed, every send row's kept device (and unknown mark) is forgotten,
      // as 1,000 later tracked sends would forget it (ask-turn-device.ts MAX_TURNS); a turn's own generation entry is kept. The highest
      // seq forgotten is kept as eviction keeps it (forgetOldest). With
      // 'throw-recover' armed at a start, that start's send recovery fails (boot-recoveries.ts swallows it).
      const evictSends = \`
;{const __fs=process.getBuiltinModule('node:fs');const __dir=process.env.MURAGE_DATA_DIR+'/ask/';for(const __m of ['peek','isApp','isUnknown']){const __f=AskTurnDevices.prototype[__m];
AskTurnDevices.prototype[__m]=function(key,...__rest){if(__fs.existsSync(__dir+'evict-sends'))for(const __k of [...this.byGeneration.keys()])if(/^\\\\d+$/.test(__k)){this.byGeneration.delete(__k);this.forgottenThrough=Math.max(this.forgottenThrough,Number(__k));}return __f.call(this,key,...__rest);};}}
\`;
      // q1026-phoneprovenance (ASTRA :44634), test-only: with 'hold-forget' armed, a conversation deletion waits (the server keeps serving)
      // after its rows are deleted and before its records are dropped (conversation-deletion.ts runConversationDeletion: the commit, the
      // engine retirement, then forget); 'forget-held' says it is there. That is the window in which another send can take a reused seq.
      const holdForget = \`
;{const __fs=process.getBuiltinModule('node:fs');const __dir=process.env.MURAGE_DATA_DIR+'/ask/';const __forget=ConversationDeletions.prototype.forget;
ConversationDeletions.prototype.forget=async function(ids){if(__fs.existsSync(__dir+'hold-forget')){__fs.writeFileSync(__dir+'forget-held','');while(__fs.existsSync(__dir+'hold-forget'))await new Promise((r)=>setTimeout(r,50));}return __forget.call(this,ids);};}
\`;
      registerHooks({ load(url, context, nextLoad) { const loaded=nextLoad(url, context);
        if (url.endsWith('/server/send-store.ts')) return { ...loaded, source: String(loaded.source)+holdCopy };
        if (url.endsWith('/server/conversation-deletion.ts')) return { ...loaded, source: String(loaded.source)+holdForget };
        return url.endsWith('/server/ask-turn-device.ts') ? { ...loaded, source: String(loaded.source)+evictSends } : loaded; } });
      const fs=await import('node:fs');const path=await import('node:path');
      const dataDir=process.env.MURAGE_DATA_DIR;
      const askDir=path.join(dataDir,'ask');fs.mkdirSync(askDir,{recursive:true});
      const { BUILT_IN_DRIVERS } = await import(${JSON.stringify(pathToFileURL(join(SERVER_DIR, "drivers", "builtIn.ts")).href)});
      const { makeAskDriver } = await import(${JSON.stringify(pathToFileURL(join(SERVER_DIR, "testing", "fake-ask-driver.ts")).href)});
      BUILT_IN_DRIVERS.push(makeAskDriver());
      const { PHONE_JOBS_ENGINES } = await import(${JSON.stringify(pathToFileURL(join(SERVER_DIR, "phone-jobs-engines.ts")).href)});
      PHONE_JOBS_ENGINES.fakeAsk = { mounts: true, where: 'test fixture' };
      const file=path.join(dataDir,'config.json');const cfg=JSON.parse(fs.readFileSync(file,'utf8'));
      cfg.instances.tools={driver:'fakeAsk',displayName:'Tools',environment:{FAKE_ASK_DIR:askDir,FAKE_ASK_TOOLS:'1'}};
      // MAIN-RULING :43256 table: an engine that takes a steer, a limit backup, and an engine that stops for a sign-in
      cfg.instances.steer={driver:'fakeAsk',displayName:'Steer',environment:{FAKE_ASK_DIR:askDir,FAKE_ASK_TOOLS:'1',FAKE_ASK_STEER:'1',FAKE_ASK_NATIVE:'1'}};
      cfg.instances.backup={driver:'fakeAsk',displayName:'Backup',environment:{FAKE_ASK_DIR:askDir,FAKE_ASK_TOOLS:'1'}};
      const { makeLateTerminalDriver } = await import(${JSON.stringify(pathToFileURL(join(SERVER_DIR, "testing", "fake-late-terminal-driver.ts")).href)});
      BUILT_IN_DRIVERS.push(makeLateTerminalDriver());
      PHONE_JOBS_ENGINES.fakeLateTerminal = { mounts: true, where: 'test fixture' };
      cfg.instances.signin={driver:'fakeLateTerminal',displayName:'Sign-in engine',environment:{FAKE_LATE_SIGNED_OUT:path.join(askDir,'signed-out'),FAKE_LATE_DUMP:path.join(askDir,'dump.jsonl'),FAKE_LATE_DUMP_PREPARED:'1'}};
      // Astra rv-6ed6250684: an engine whose write is refused after the fence passed leaves the owner's one resend note (its Send again)
      cfg.instances.afterfence={driver:'fakeLateTerminal',displayName:'After fence',environment:{FAKE_LATE_HANDBACK:'1',FAKE_LATE_REFUSE_AFTER_FENCE:'1',FAKE_LATE_DUMP:path.join(askDir,'afterfence-dump')}};
      // and one that refuses the write itself, nothing written: the line's receipt then takes a Send again without a Stop
      cfg.instances.refuses={driver:'fakeLateTerminal',displayName:'Refuses',environment:{FAKE_LATE_HANDBACK:'1',FAKE_LATE_ENGINE_REFUSES:'1',FAKE_LATE_DUMP:path.join(askDir,'refuses-dump')}};
      fs.writeFileSync(file,JSON.stringify(cfg));
    ` });
    mkdirSync(askDir(), { recursive: true });
    const proof = await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string };
    desktop = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
    expect((await api("POST", "/api/memory/action", { action: "configure", mode: "off" })).status).toBe(200);
    expect((await api("PATCH", "/api/config", { features: { phoneTools: true, phoneShareAsk: true } })).status).toBe(200);
    const valid = JSON.parse(readFileSync(join(SERVER_DIR, "..", "apps", "mobile", "contract", "phone-jobs.json"), "utf8")).registration.valid;
    expect((await api("PUT", "/api/phones/self", { ...valid, name: "Phone A" }, jobsEnv(PHONE_A))).status).toBe(200);
    // a later write, so B is the registry's newest phone and its own pick for calendar
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect((await api("PUT", "/api/phones/self", { ...valid, name: "Phone B" }, jobsEnv(PHONE_B))).status).toBe(200);
  }, 90000);
  afterAll(async () => { await fixture?.close(); if (dir) await removeTempDir(dir); });

  it("a line sent from phone A: its phone tool runs on phone A, not on the newer phone B, and its context says my phone is the asking phone", async () => {
    const bot = await createBot("Asked from A");
    const { env, turn } = await holdTurn(bot, "check my phone's calendar", phoneDoor(PHONE_A));
    expect(env?.MURAGE_PHONE_TOOLS).toContain("phone_calendar_read");
    const call = api("POST", "/api/internal/device/call", CAL, { authorization: `Bearer ${env!.MURAGE_CONTROL_TOKEN}` });
    try {
      // the behaviour: the asking phone gets the job and the other paired phone gets nothing
      expect(await offeredTo(bot.id)).toEqual([PHONE_A]);
      expect(String(turn.system)).toContain(ASKING_LINE);
    } finally { await finish(bot, call); }
  }, 120000);

  it("a line sent at the desktop keeps today's choice: the registry's pick (phone B), and no asking-phone line", async () => {
    const bot = await createBot("Asked at desktop");
    const { env, turn } = await holdTurn(bot, "check my phone's calendar", desktop);
    expect(env?.MURAGE_PHONE_TOOLS).toContain("phone_calendar_read");
    const call = api("POST", "/api/internal/device/call", CAL, { authorization: `Bearer ${env!.MURAGE_CONTROL_TOKEN}` });
    try {
      expect(await offeredTo(bot.id)).toEqual([PHONE_B]);
      expect(String(turn.system)).not.toContain(ASKING_LINE);
    } finally { await finish(bot, call); }
  }, 120000);

  // q1026-phoneprovenance (ASTRA :44634): a phone's kept mark belongs to its own send (thread and queue id), never to a seq. Deleting a
  // conversation deletes its send rows first and drops its marks only after the engines retire, so a send in another conversation in that
  // window takes the deleted newest row's seq. Inert fixture ids only; the reused seq is read from the real messages.db.
  const ownerSendRows = (threadId: string): Array<{ seq: number; queue_id: string }> => {
    const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { timeout: 5000, readOnly: true });
    try { return db.prepare("SELECT seq, queue_id FROM owner_sends WHERE thread_id=? ORDER BY seq").all(threadId) as any; } finally { db.close(); }
  };
  for (const from of ["desktop", "A"] as const) it(from === "desktop"
    ? "PP1 a phone-A line's conversation is deleted, and a desktop line in another conversation takes its reused seq: that turn runs on the registry's pick (phone B), never phone A"
    : "PP2 guard: the same reused seq, the line in the other conversation sent from phone A: its turn still runs on phone A", async () => {
    const gone = await createBot(`PP deleted (${from})`);
    const other = await createBot(`PP other (${from})`);
    const first = await holdTurn(gone, "check my phone's calendar", phoneDoor(PHONE_A));
    expect(first.env?.MURAGE_PHONE_TOOLS, "setup: the phone-A line got phone A's tools").toContain("phone_calendar_read");
    await finish(gone);
    const [deleted] = ownerSendRows(gone.threadId);
    expect(deleted, "setup: the phone-A line has its send row").toBeDefined();
    for (const name of ["forget-held"]) rmSync(join(askDir(), name), { force: true });
    arm("hold-forget");
    let deleting: Promise<unknown> | undefined;
    try {
      deleting = api("DELETE", `/api/bots/${gone.id}`);
      await expect.poll(() => existsSync(join(askDir(), "forget-held")), { timeout: 30000 }).toBe(true);
      expect(ownerSendRows(gone.threadId), "setup: the deleted conversation's send rows are gone, its marks not yet dropped").toEqual([]);
      const { env, turn } = await holdTurn(other, "check my phone's calendar", from === "desktop" ? desktop : phoneDoor(PHONE_A));
      const [reused] = ownerSendRows(other.threadId);
      // setup: SQLite handed the deleted send's seq to this unrelated send (INTEGER PRIMARY KEY without AUTOINCREMENT); a new queue id
      expect(reused?.seq, "setup: the new send took the deleted send's seq").toBe(deleted.seq);
      expect(reused.queue_id, "setup: it is another send").not.toBe(deleted.queue_id);
      expect(env?.MURAGE_PHONE_TOOLS).toContain("phone_calendar_read");
      const call = api("POST", "/api/internal/device/call", CAL, { authorization: `Bearer ${env!.MURAGE_CONTROL_TOKEN}` });
      try {
        // the behaviour: a desktop line keeps the registry's pick and is never sent to the deleted conversation's phone
        expect(await offeredTo(other.id)).toEqual(from === "desktop" ? [PHONE_B] : [PHONE_A]);
        if (from === "desktop") expect(String(turn.system)).not.toContain(ASKING_LINE);
        else expect(String(turn.system)).toContain(ASKING_LINE);
      } finally { await finish(other, call); }
    } finally {
      rmSync(join(askDir(), "hold-forget"), { force: true });
      expect((await deleting as { status: number } | undefined)?.status).toBeLessThan(300);
    }
  }, 180000);

  it("a line sent from a paired laptop browser (not a phone) keeps today's choice: phone tools on the registry's pick (phone B), no asking-phone line", async () => {
    const bot = await createBot("Asked from laptop");
    const { env, turn } = await holdTurn(bot, "check my phone's calendar", phoneDoor(LAPTOP, "browser"));
    expect(env?.MURAGE_PHONE_TOOLS).toContain("phone_calendar_read");
    const call = api("POST", "/api/internal/device/call", CAL, { authorization: `Bearer ${env!.MURAGE_CONTROL_TOKEN}` });
    try {
      expect(await offeredTo(bot.id)).toEqual([PHONE_B]);
      expect(String(turn.system)).not.toContain(ASKING_LINE);
    } finally { await finish(bot, call); }
  }, 120000);

  it("at Ask, a line sent from phone A: the held phone call the owner allows runs on phone A, not on the newer phone B", async () => {
    const bot = await createBot("Held from A", false);
    const { env } = await holdTurn(bot, "check my phone's calendar", phoneDoor(PHONE_A));
    expect(env?.MURAGE_PHONE_TOOLS).toContain("phone_calendar_read");
    const call = api("POST", "/api/internal/device/call", CAL, { authorization: `Bearer ${env!.MURAGE_CONTROL_TOKEN}` });
    try {
      let own: any;
      await expect.poll(async () => { own = (await messages(bot.threadId)).find((m) => m.card?.kind === "own-write")?.card; return own?.writer?.state ?? JSON.stringify((await messages(bot.threadId)).map((m) => [m.role, m.kind, m.card?.kind, m.card?.writer?.state])); }, { timeout: 30000 }).toBe("waiting");
      // the allow answers once the job is done, so it is not awaited here (as askcardport-phone-hold.test.ts)
      void api("POST", `/api/threads/${bot.threadId}/respond`, { threadId: bot.threadId, requestId: own.requestId, behavior: "allow", stateRevision: own.writer.stateRevision }).catch(() => undefined);
      // the behaviour: the allowed call runs on the asking phone, frozen with the hold
      expect(await offeredTo(bot.id)).toEqual([PHONE_A]);
    } finally { await finish(bot, call); }
  }, 120000);

  // Guard, not a witness (green on base too): a share-and-ask line is unproven words, not an owner-audience turn, so it mounts no phone
  // tools and gets no asking-phone line (the line is owner-only, owner-audience.ts "asking-phone-primer"). Fail closed.
  it("an ask from phone A (share and ask, unproven): no phone tools and no asking-phone line, as before", async () => {
    const bot = await createBot("Ask from A");
    for (const name of ["live", "release", "hold"]) rmSync(join(askDir(), name), { force: true });
    const before = turns(bot.threadId).length;
    const asked = await api("POST", "/api/phones/self/ask", { askId: `askphone-ask-${++counter}-padding`, botId: bot.id, text: "check my phone's calendar" }, askEnv(PHONE_A));
    expect(asked.status).toBe(200);
    await expect.poll(() => turns(bot.threadId).length, { timeout: 30000 }).toBeGreaterThan(before);
    const turn = turns(bot.threadId).at(-1);
    expect(turn.phoneJobs).toBeUndefined();
    expect(String(turn.system)).not.toContain(ASKING_LINE);
    await idle(bot.id);
  }, 120000);
  // Astra r2 High (2c678a5884): a phone app with phone tools off is chat-paired but not registered; its turn must not run phone tools on
  // another paired phone. It gets none (the door names it the app), as the phone that asked has no phone tools on.
  it("a line sent from phone app C with phone tools off: no phone tools at all, never phone B's", async () => {
    const bot = await createBot("Asked from C");
    const { env } = await holdTurn(bot, "check my phone's calendar", phoneDoor(PHONE_C));
    try {
      expect(env?.MURAGE_PHONE_TOOLS ?? "").not.toContain("phone_calendar_read");
    } finally { await finish(bot); }
  }, 120000);

  // MAIN-RULING :43184 (2): plain owner lines from one sender join into one turn (steer-queue.ts drainBatch); lines from phone A and from
  // phone B in one turn have no single asker, so the turn runs no phone tool at all (the test engine takes no steer, so both lines queue;
  // No limits, as only there does a queued turn carry phone tools).
  it("a phone A line and a phone B line joined in one turn: no phone tools, and no phone job on either", async () => {
    const bot = await createBot("Joined A and B");
    await noLimits(bot);
    await holdTurn(bot, "first, at the desktop", desktop);
    const before = turns(bot.threadId).length;
    for (const [device, text] of [[PHONE_A, "calendar asked on A"], [PHONE_B, "calendar asked on B"]] as const) {
      expect((await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text, sendId: `askphone-${Date.now()}-${++counter}-padding` }, phoneDoor(device))).status).toBe(202);
    }
    release();
    await expect.poll(() => turns(bot.threadId).length, { timeout: 30000 }).toBeGreaterThan(before);
    const joined = turns(bot.threadId).at(-1);
    // one turn carries both lines (the setup), and it is offered no phone tool (the behaviour)
    expect(String(joined.text)).toContain("calendar asked on A");
    expect(String(joined.text)).toContain("calendar asked on B");
    expect(joined.phoneJobs?.tools ?? "").not.toContain("phone_calendar_read");
    expect(await jobsOn(PHONE_A, bot.id)).toEqual([]);
    expect(await jobsOn(PHONE_B, bot.id)).toEqual([]);
    await idle(bot.id);
  }, 120000);

  // MAIN-RULING :43184 (1): a line still waiting at a restart starts after it, when the device that sent it is no longer known. A line
  // from phone A gets no phone tools (never phone B's); a line the desktop sent proves itself (its row's origin) and keeps the registry's pick.
  it("a restart between a phone A send and its start: that turn gets no phone tools, never phone B's; a desktop line keeps the registry pick", async () => {
    const fromA = await createBot("Waiting from A"), atDesk = await createBot("Waiting at desktop");
    for (const bot of [fromA, atDesk]) await noLimits(bot);
    const before = new Map<string, number>();
    for (const [bot, headers] of [[fromA, phoneDoor(PHONE_A)], [atDesk, desktop]] as const) {
      await holdTurn(bot, "first, at the desktop", desktop);
      before.set(bot.threadId, turns(bot.threadId).length);
      // the thread is busy, so this line waits in the queue
      expect((await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "check my phone's calendar", sendId: `askphone-${Date.now()}-${++counter}-padding` }, headers)).status).toBe(202);
    }
    for (const name of ["hold", "live", "release"]) rmSync(join(askDir(), name), { force: true });
    await fixture.restart();
    const proof = await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string };
    desktop = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
    await expect.poll(() => turns(fromA.threadId).length > before.get(fromA.threadId)! && turns(atDesk.threadId).length > before.get(atDesk.threadId)!, { timeout: 60000 }).toBe(true);
    // guard: the desktop's waiting line still gets phone tools
    expect(turns(atDesk.threadId).at(-1).phoneJobs?.tools ?? "").toContain("phone_calendar_read");
    // the behaviour: phone A's waiting line gets none, so nothing can run on phone B
    expect(turns(fromA.threadId).at(-1).phoneJobs?.tools ?? "").not.toContain("phone_calendar_read");
    expect(await jobsOn(PHONE_B, fromA.id)).toEqual([]);
    await idle(fromA.id);
    await idle(atDesk.id);
  }, 180000);

  // MAIN-RULING :43555 (ARBITER :43370 (2) across a restart): a two-question card answered as a line, part 1 typed on phone B and
  // part 2 at the desktop, while the thread is busy, so the completed line waits; a restart comes before it starts. Its row's origin
  // says desktop, but the parts' devices were only in memory: the turn gets no phone tools, never the registry's pick (phone B).
  // Astra r18 pass 2 High (R5rv): the same line waiting with no restart while its kept unknown mark is forgotten after 1,000 later tracked
  // sends (ask-turn-device.ts MAX_TURNS; test-only 'evict-sends'): it proves no more than a line from before a restart.
  for (const restart of [true, false]) it(restart ? "R5r a restart between a split typed answer (phone B, then the desktop) and its start: that turn gets no phone tools"
    : "R5rv a split typed answer (phone B, then the desktop) waits while its kept marks are forgotten, no restart: that turn gets no phone tools", async () => {
    const bot = await createBot(restart ? "R5r restart after B then desktop parts" : "R5rv B then desktop parts, marks forgotten");
    await noLimits(bot);
    rmSync(join(askDir(), "agents-env.json"), { force: true });
    // setup: the bot's own turn asks the two-question card and stays running, so the answer's line queues behind it
    await holdTurn(bot, "ask me which day first", desktop);
    const agents = JSON.parse(readFileSync(join(askDir(), "agents-env.json"), "utf8")) as Record<string, string>;
    const asked = await api("POST", "/api/internal/ask-user", { questions: TWO.map(({ question, options }) => ({ question, options })) }, { authorization: `Bearer ${agents.MURAGE_COMMS_TOKEN}` });
    expect(asked.status, JSON.stringify(asked.body)).toBe(201);
    const before = turns(bot.threadId).length;
    expect([200, 202]).toContain(await typedParts(bot, [phoneDoor(PHONE_B), desktop]));
    // setup: the answer's line was accepted and waits behind the held turn (no turn started for it yet)
    expect(turns(bot.threadId).length).toBe(before);
    if (restart) {
      for (const name of ["hold", "live", "release"]) rmSync(join(askDir(), name), { force: true });
      await fixture.restart();
      const proof = await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string };
      desktop = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
    } else {
      arm("evict-sends");
      onTestFailed(() => { rmSync(join(askDir(), "evict-sends"), { force: true }); });
      release();
    }
    await expect.poll(() => turns(bot.threadId).some((turn, i) => i >= before && String(turn.text).includes("Morning")), { timeout: 60000 }).toBe(true);
    const answered = turns(bot.threadId).slice(before).find((turn) => String(turn.text).includes("Morning"));
    // the behaviour: the answer's turn (after the restart, or live with its marks forgotten) is offered no phone tool, so nothing can run on phone B
    expect(answered.phoneJobs?.tools ?? "").not.toContain("phone_calendar_read");
    expect(await jobsOn(PHONE_B, bot.id)).toEqual([]);
    rmSync(join(askDir(), "evict-sends"), { force: true });
    await idle(bot.id);
  }, 180000);

  // MAIN-RULING :43598 (2): a question record the lookup cannot read (its answer is not valid JSON) could be the one a waiting desktop line
  // answered, so after a restart that line proves no asker: its turn gets no phone tools, never the registry's pick (phone B).
  it("R5d a restart while the thread holds a damaged question record: the waiting desktop line's turn gets no phone tools", async () => {
    const bot = await createBot("R5d restart with a damaged question record");
    await noLimits(bot);
    rmSync(join(askDir(), "agents-env.json"), { force: true });
    await holdTurn(bot, "ask me which day first", desktop);
    const agents = JSON.parse(readFileSync(join(askDir(), "agents-env.json"), "utf8")) as Record<string, string>;
    const asked = await api("POST", "/api/internal/ask-user", { questions: TWO.map(({ question, options }) => ({ question, options })) }, { authorization: `Bearer ${agents.MURAGE_COMMS_TOKEN}` });
    expect(asked.status, JSON.stringify(asked.body)).toBe(201);
    release();
    await idle(bot.id);
    // setup: the card is answered in parts at the desktop and its turn runs, so the record is settled
    rmSync(join(askDir(), "release"), { force: true });
    expect([200, 202]).toContain(await typedParts(bot, [desktop, desktop]));
    await expect.poll(() => turns(bot.threadId).some((turn) => String(turn.text).includes("Morning")), { timeout: 30000 }).toBe(true);
    await idle(bot.id);
    await holdTurn(bot, "first, at the desktop", desktop);
    const before = turns(bot.threadId).length;
    // the thread is busy, so this plain desktop line (no answer of any question) waits in the queue
    expect(await sendLine(bot, "check my phone's calendar", desktop)).toBe(202);
    for (const name of ["hold", "live", "release"]) rmSync(join(askDir(), name), { force: true });
    await fixture.stop();
    // setup: the thread's question record is damaged while the server is down
    const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"));
    try { expect(Number(db.prepare("UPDATE approval_records SET answer='{' WHERE thread_id=? AND why='question'").run(bot.threadId).changes)).toBe(1); }
    finally { db.close(); }
    await fixture.restart();
    const proof = await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string };
    desktop = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
    await expect.poll(() => turns(bot.threadId).some((turn, i) => i >= before && String(turn.text).includes("check my phone")), { timeout: 60000 }).toBe(true);
    const waited = turns(bot.threadId).slice(before).find((turn) => String(turn.text).includes("check my phone"));
    // the behaviour: no phone tool for the line's turn, so nothing can run on phone B
    expect(waited.phoneJobs?.tools ?? "").not.toContain("phone_calendar_read");
    expect(await jobsOn(PHONE_B, bot.id)).toEqual([]);
    await idle(bot.id);
  }, 180000);

  /** The bot's own two-question card, asked by a turn that stays held: its answer's line then waits in the queue behind it. */
  const askTwoHeld = async (bot: { id: string; threadId: string }) => {
    rmSync(join(askDir(), "agents-env.json"), { force: true });
    await holdTurn(bot, "ask me which day first", desktop);
    const agents = JSON.parse(readFileSync(join(askDir(), "agents-env.json"), "utf8")) as Record<string, string>;
    const asked = await api("POST", "/api/internal/ask-user", { questions: TWO.map(({ question, options }) => ({ question, options })) }, { authorization: `Bearer ${agents.MURAGE_COMMS_TOKEN}` });
    expect(asked.status, JSON.stringify(asked.body)).toBe(201);
    return asked.body.messageId as string;
  };
  /** Restarts the server (nothing held or armed) with a fresh desktop proof. */
  const restartClean = async () => {
    for (const name of ["hold", "live", "release", "limit", "signed-out", "hold-copy", "park-copy", "copy-held"]) rmSync(join(askDir(), name), { force: true });
    await fixture.restart();
    const proof = await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string };
    desktop = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
  };
  /** Restarts the server and reads the turn after `before` whose text has `text`, once it ran. */
  const restartAndRead = async (bot: { threadId: string }, before: number, text: string) => {
    await restartClean();
    await expect.poll(() => turns(bot.threadId).some((turn, i) => i >= before && String(turn.text).includes(text)), { timeout: 60000 }).toBe(true);
    return turns(bot.threadId).slice(before).find((turn) => String(turn.text).includes(text));
  };

  // MAIN-RULING :43598 (1) and :43603 (1): the sign-in resume copy of the split answer's line is accepted while the thread is busy and
  // waits; a restart comes before the copy starts. Turn start reads the copy's own row (its origin is the source's desktop), so the copy
  // must still prove no asker. The thread is held by a key card's continuation: a turn no owner line starts, since a newer owner line
  // would cancel the resume (index.ts resumeStoppedSend).
  // Astra r18 pass 2 High (R5crv): the same copy waiting with no restart, while its kept unknown mark is forgotten after 1,000 later
  // tracked sends (ask-turn-device.ts MAX_TURNS; test-only 'evict-sends'): turn start leads the copy back to its line and proves no asker.
  for (const restart of [true, false]) it(restart ? "R5cr a sign-in resume copy of a split typed answer (phone B, then the desktop) waits across a restart: its turn gets no phone tools"
    : "R5crv a sign-in resume copy of a split typed answer (phone B, then the desktop) waits while its kept marks are forgotten, no restart: its turn gets no phone tools", async () => {
    const bot = await createBot(restart ? "R5cr resume copy across a restart" : "R5crv resume copy, marks forgotten");
    await noLimits(bot);
    rmSync(join(askDir(), "agents-env.json"), { force: true });
    await holdTurn(bot, "ask me which day first, with the key", desktop);
    const agents = JSON.parse(readFileSync(join(askDir(), "agents-env.json"), "utf8")) as Record<string, string>;
    const comms = { authorization: `Bearer ${agents.MURAGE_COMMS_TOKEN}` };
    const key = await api("POST", "/api/internal/request-credential", { fromBotId: bot.id, fromThreadId: bot.threadId, credentialId: "xaiApiKey" }, comms);
    expect(key.status, JSON.stringify(key.body)).toBe(201);
    expect((await api("POST", "/api/internal/ask-user", { questions: TWO.map(({ question, options }) => ({ question, options })) }, comms)).status).toBe(201);
    release();
    await idle(bot.id);
    // setup: the answer's line stops for a sign-in
    expect((await api("PATCH", `/api/bots/${bot.id}`, { modelSelection: { instanceId: "signin", model: "late-1" } })).status).toBe(200);
    arm("signed-out");
    expect([200, 202]).toContain(await typedParts(bot, [phoneDoor(PHONE_B), desktop]));
    await expect.poll(async () => (await messages(bot.threadId)).some((m) => m.tool?.name?.includes("needs you to sign in")), { timeout: 30000 }).toBe(true);
    await idle(bot.id);
    rmSync(join(askDir(), "signed-out"), { force: true });
    // setup: back on the tools engine, the key card's continuation holds the thread
    expect((await api("PATCH", `/api/bots/${bot.id}`, { modelSelection: { instanceId: "tools", model: "ask-1" } })).status).toBe(200);
    await heldBy(bot, () => api("POST", `/api/bots/${bot.id}/secret-cards/${key.body.messageId}/dismiss`, { threadId: bot.threadId }).then((r) => r.status));
    expect(String(turns(bot.threadId).at(-1).text)).toContain("declined");
    const before = turns(bot.threadId).length;
    expect((await api("POST", "/api/engine-signin-probe", { instanceId: "signin", signedIn: true })).status).toBe(200);
    // setup: the copy was accepted (the resumed line says so) and waits: no turn has started for it
    await expect.poll(async () => (await messages(bot.threadId)).some((m) => m.tool?.name === "You are signed in again, so Murage sent your message again."), { timeout: 30000 }).toBe(true);
    expect(turns(bot.threadId).length).toBe(before);
    let ran;
    if (restart) ran = await restartAndRead(bot, before, "Morning");
    else {
      arm("evict-sends");
      onTestFailed(() => { rmSync(join(askDir(), "evict-sends"), { force: true }); });
      release();
      await expect.poll(() => turns(bot.threadId).some((turn, i) => i >= before && String(turn.text).includes("Morning")), { timeout: 60000 }).toBe(true);
      ran = turns(bot.threadId).slice(before).find((turn) => String(turn.text).includes("Morning"));
    }
    // the behaviour: the copy's turn (after the restart, or live with its marks forgotten) is offered no phone tool, so nothing can run on phone B
    expect(ran.phoneJobs?.tools ?? "").not.toContain("phone_calendar_read");
    expect(await jobsOn(PHONE_B, bot.id)).toEqual([]);
    rmSync(join(askDir(), "evict-sends"), { force: true });
    await idle(bot.id);
  }, 180000);

  // MAIN-RULING :43598 (1), :43603 (1) and r637 (:43661): the limit failover copy of the split answer's line is accepted, and a restart
  // comes before it starts. At No limits (the only level where a turn that is not a fresh idle send carries phone tools) the backup is
  // applied by Murage itself, and boot does not run that copy again: the drain refuses it before the engine has it (index.ts
  // authorizeFailoverResend; only a card pick is re-admitted). The copy runs from the stored line and takes the queue first
  // (steer-queue.ts startFromLine), so the test-only hold in the fixture stops it right before its claim: the row is still waiting and
  // nothing of it ran. Whatever boot does with it, nothing may reach phone B: a copy that does run reads its own row (the source's
  // desktop origin) and must still prove no asker.
  it("R5fr a limit failover copy of a split typed answer (phone B, then the desktop) waits across a restart: it gets no phone tool and nothing reaches phone B", async () => {
    const bot = await createBot("R5fr failover copy across a restart");
    await noLimits(bot);
    await askTwoHeld(bot);
    release();
    await idle(bot.id);
    expect((await api("PUT", `/api/bots/${bot.id}/limit-backup`, { selection: { instanceId: "backup", model: "ask-1" }, routines: false })).status).toBe(200);
    arm("limit");
    arm("hold-copy");
    const before = turns(bot.threadId).length;
    expect([200, 202]).toContain(await typedParts(bot, [phoneDoor(PHONE_B), desktop]));
    // setup: the answer's own turn met the limit, and the backup's copy of its line was accepted and is held right before its claim
    await expect.poll(() => existsSync(join(askDir(), "copy-held")), { timeout: 30000 }).toBe(true);
    expect(turns(bot.threadId).length).toBe(before + 1);
    const seq = Number(readFileSync(join(askDir(), "copy-held"), "utf8"));
    const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true });
    try { expect(db.prepare("SELECT status, dispatched, existing_message_id IS NOT NULL AS fromLine FROM owner_sends WHERE seq=?").get(seq)).toEqual({ status: "queued", dispatched: 0, fromLine: 1 }); }
    finally { db.close(); }
    // the server stops while the copy is held (never released), so nothing of it runs before the restart
    await fixture.stop();
    await restartClean();
    // setup: boot settled the copy: its turn ran, or the drain refused it before the engine had it
    const after = () => turns(bot.threadId).slice(before + 1).filter((turn) => String(turn.text).includes("Morning"));
    const refused = async () => (await messages(bot.threadId)).some((m) => String(m.tool?.name).includes("backup continuation stopped before submission"));
    await expect.poll(async () => after().length > 0 || await refused(), { timeout: 60000 }).toBe(true);
    // the behaviour: no turn of the copy after the restart is offered a phone tool, so nothing can run on phone B
    expect(after().map((turn) => turn.phoneJobs?.tools ?? "").filter((tools) => tools.includes("phone_calendar_read"))).toEqual([]);
    expect(await jobsOn(PHONE_B, bot.id)).toEqual([]);
    await idle(bot.id);
  }, 180000);

  // ASTRA :43984 (rv-3769e9d511, High) under away hb r648: the limit failover copy of a split typed answer's line (phone B, then the desktop)
  // is accepted and waits; the owner presses Stop, then a restart. Stop and the boot hold clear the copy's link to its line (send-store.ts
  // markStopped, recover), and the copy's own row has a fresh send id and the source's desktop origin, so it must still lead back to that
  // line. The chip's Send again at the desktop is refused before acceptance: nothing is sent and nothing can reach phone B.
  // Guard G-fst: the same for a plain desktop line; its copy is led back to that line, so its Send again is taken as before.
  // R5fsv (Astra r18 precheck High): no restart, but the copy's kept marks are forgotten (as 1,000 later tracked sends forget them,
  // ask-turn-device.ts MAX_TURNS; test-only 'evict-sends'): the copy is still led back to its line and refused.
  // R5fsx (Astra r6 pass 2 High): 31 days on, the line's question record is pruned (records.ts pruneRecords) while the copy's refused chip is
  // kept (send-store.ts PRUNABLE); the line it is led back to is past the records' retention (ARBITER :44149 (c)), so it is still refused.
  // The copy's own row keeps its time, so only the line's age can refuse it.
  for (const [split, live, aged] of [[true, false, false], [false, false, false], [true, true, false], [true, false, true]] as const) {
  it(aged ? "R5fsx a stopped limit failover copy of a split typed answer, its question record pruned 31 days on, after a restart: Send again at the desktop on its chip is refused, nothing sent"
    : live ? "R5fsv a stopped limit failover copy of a split typed answer whose kept marks were forgotten, no restart: Send again at the desktop on its chip is refused, nothing sent"
    : split ? "R5fst a stopped limit failover copy of a split typed answer, after a restart: Send again at the desktop on its chip is refused, nothing sent"
    : "G-fst guard: a stopped limit failover copy of a plain desktop line, after a restart: Send again at the desktop on its chip is taken", async () => {
    const bot = await createBot(aged ? "R5fsx stopped failover copy past the retention" : live ? "R5fsv stopped failover copy, marks forgotten" : split ? "R5fst stopped failover copy" : "G-fst stopped failover copy of a desktop line");
    await noLimits(bot);
    if (split) {
      await askTwoHeld(bot);
      release();
      await idle(bot.id);
    }
    expect((await api("PUT", `/api/bots/${bot.id}/limit-backup`, { selection: { instanceId: "backup", model: "ask-1" }, routines: false })).status).toBe(200);
    // a live row before this one (R5fsv) leaves its parked copy's seq; this copy writes its own
    rmSync(join(askDir(), "copy-held"), { force: true });
    arm("limit");
    arm("park-copy");
    expect([200, 202]).toContain(split ? await typedParts(bot, [phoneDoor(PHONE_B), desktop]) : await sendLine(bot, "check my calendar for Morning", desktop));
    // setup: the answer's own turn met the limit, and the backup's copy of its line was accepted and waits; nothing of it ran
    await expect.poll(() => existsSync(join(askDir(), "copy-held")), { timeout: 30000 }).toBe(true);
    const seq = Number(readFileSync(join(askDir(), "copy-held"), "utf8"));
    const copy = () => {
      const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true });
      try { return db.prepare("SELECT send_id AS sendId, status, stopped, origin, existing_message_id IS NOT NULL AS fromLine FROM owner_sends WHERE seq=?").get(seq) as any; }
      finally { db.close(); }
    };
    expect(copy()).toMatchObject({ status: "queued", stopped: 0, origin: "desktop", fromLine: 1 });
    // the owner's Stop on the conversation, once its own turn has ended, marks the waiting copy
    await idle(bot.id);
    expect((await api("POST", `/api/bots/${bot.id}/interrupt`, { threadId: bot.threadId })).status).toBe(200);
    expect(copy()).toMatchObject({ stopped: 1 });
    if (live) arm("evict-sends");
    else if (aged) {
      const line = (await messages(bot.threadId)).filter((m) => m.role === "user" && String(m.text).includes("Morning")).at(-1);
      expect(typeof line?.sendId, "setup: the answer's line").toBe("string");
      await agedRestart(bot, line, 31, "kept");
      await expect.poll(() => questionRecords(bot), { timeout: 20000, message: "setup: the record is pruned" }).toBe(0);
    } else {
      await fixture.stop();
      await restartClean();
    }
    // setup: after the restart the copy is a stopped chip and its link to the line is gone
    const chips = async () => ((await api("GET", "/api/bots?messages=0")).body.pendingSends?.[bot.threadId] ?? []) as any[];
    await expect.poll(async () => (await chips()).some((item) => item.sendId === copy().sendId), { timeout: 30000 }).toBe(true);
    const chip = (await chips()).find((item) => item.sendId === copy().sendId);
    if (!live) expect(copy()).toMatchObject({ status: "refused", fromLine: 0 });
    const before = turns(bot.threadId).length;
    onTestFailed(() => { rmSync(join(askDir(), "evict-sends"), { force: true }); rmSync(join(askDir(), "park-copy"), { force: true }); return finish(bot); });
    const pressed = await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: chip.text, sendId: chip.sendId, resend: true, actionId: `askphone-chip-${++counter}`, ...(chip.stopGen ? { stopGen: chip.stopGen } : {}) }, desktop);
    if (!split) {
      // the guard: an ordinary desktop line's copy keeps its Send again
      expect(pressed.status, JSON.stringify(pressed.body)).toBe(202);
      await finish(bot);
      return;
    }
    // the behaviour: refused before acceptance, nothing sent
    expect(pressed.status, JSON.stringify(pressed.body)).toBe(409);
    expect(pressed.body.code).toBe("resend_unavailable");
    for (const name of ["evict-sends", "park-copy"]) rmSync(join(askDir(), name), { force: true });
    await nothingSent(bot, before);
  }, 180000);
  }

  // MAIN-RULING :43598 (1), the sign-in resume across a restart: the stopped line is kept in memory only (engine-signin-resume.ts:8) and
  // any owner line after it cancels the resume (index.ts resumeStoppedSend), so no resume copy can wait across a restart. Guard row: a
  // restart between the sign-in stop and the sign-in runs nothing again, so nothing reaches phone B.
  it("R5sr a split typed answer (phone B, then the desktop) stopped for a sign-in, then a restart, then the sign-in: nothing runs again (guard)", async () => {
    const bot = await createBot("R5sr sign-in stop across a restart");
    await noLimits(bot);
    rmSync(join(askDir(), "agents-env.json"), { force: true });
    await holdTurn(bot, "ask me which day first", desktop);
    const agents = JSON.parse(readFileSync(join(askDir(), "agents-env.json"), "utf8")) as Record<string, string>;
    expect((await api("POST", "/api/internal/ask-user", { questions: TWO.map(({ question, options }) => ({ question, options })) }, { authorization: `Bearer ${agents.MURAGE_COMMS_TOKEN}` })).status).toBe(201);
    release();
    await idle(bot.id);
    expect((await api("PATCH", `/api/bots/${bot.id}`, { modelSelection: { instanceId: "signin", model: "late-1" } })).status).toBe(200);
    arm("signed-out");
    expect([200, 202]).toContain(await typedParts(bot, [phoneDoor(PHONE_B), desktop]));
    await expect.poll(async () => (await messages(bot.threadId)).some((m) => m.tool?.name?.includes("needs you to sign in")), { timeout: 30000 }).toBe(true);
    await idle(bot.id);
    const before = turns(bot.threadId).length;
    await restartClean();
    expect((await api("POST", "/api/engine-signin-probe", { instanceId: "signin", signedIn: true })).status).toBe(200);
    await new Promise((resolve) => setTimeout(resolve, 3000));
    expect((await messages(bot.threadId)).some((m) => m.tool?.name === "You are signed in again, so Murage sent your message again.")).toBe(false);
    expect(turns(bot.threadId).length).toBe(before);
    expect(await jobsOn(PHONE_B, bot.id)).toEqual([]);
  }, 180000);

  // Astra (rv-6ed6250684, High), ARBITER :43716, MAIN-RULING :43721 :43724: the owner's Send again copies a line's words into a fresh send,
  // either from the line's resend note (POST /api/bots/:id/messages resendNote) or from its receipt (POST /api/bots/:id/send-actions). A
  // source line that names no asker (a split typed answer: phone B, then the desktop) is refused at both doors before acceptance (409),
  // nothing queued and nothing on phone B, live and after a restart; a phone line's note is sent again only from the phone that sent it.
  /** The split answer's line refused by `engine` (afterfence: after its write was released, with its one resend note; refuses: before
   *  any write), its note and the line, back on the tools engine. */
  const refusedSplitAnswer = async (bot: { id: string; threadId: string }, engine: "afterfence" | "refuses", plain?: Record<string, string>) => {
    if (!plain) {
      rmSync(join(askDir(), "agents-env.json"), { force: true });
      await holdTurn(bot, "ask me which day first", desktop);
      const agents = JSON.parse(readFileSync(join(askDir(), "agents-env.json"), "utf8")) as Record<string, string>;
      expect((await api("POST", "/api/internal/ask-user", { questions: TWO.map(({ question, options }) => ({ question, options })) }, { authorization: `Bearer ${agents.MURAGE_COMMS_TOKEN}` })).status).toBe(201);
      release();
      await idle(bot.id);
    }
    // setup: the answer's line (or, with `plain`, one ordinary line sent with those headers) is refused (afterfence: it leaves its one resend note)
    expect((await api("PATCH", `/api/bots/${bot.id}`, { modelSelection: { instanceId: engine, model: "late-1" } })).status).toBe(200);
    expect([200, 202]).toContain(plain ? await sendLine(bot, "check my calendar for Morning", plain) : await typedParts(bot, [phoneDoor(PHONE_B), desktop]));
    const answerLine = (all: any[]) => all.find((m) => m.role === "user" && String(m.text).includes("Morning"));
    await expect.poll(async () => { const all = await messages(bot.threadId); return !!answerLine(all) && (engine === "refuses" || all.some((m) => m.memoryNote === "resend" && m.resendOf?.messageId)); }, { timeout: 30000 }).toBe(true);
    await idle(bot.id);
    expect((await api("PATCH", `/api/bots/${bot.id}`, { modelSelection: { instanceId: "tools", model: "ask-1" } })).status).toBe(200);
    const all = await messages(bot.threadId);
    const note = all.find((m) => m.memoryNote === "resend" && m.resendOf?.messageId);
    const line = engine === "afterfence" ? all.find((m) => m.id === note.resendOf.messageId) : answerLine(all);
    expect(typeof line?.sendId, "setup: the note names the answer's line").toBe("string");
    for (const name of ["phone-jobs-env.json", "live", "release"]) rmSync(join(askDir(), name), { force: true });
    arm("hold");
    return { note, line, before: turns(bot.threadId).length };
  };
  /** Send again on the line's resend note (POST messages resendNote), pressed with `headers`. */
  const pressNote = (bot: { id: string; threadId: string }, note: any, headers: Record<string, string> = desktop) =>
    api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, sendId: `askphone-again-${Date.now()}-${++counter}-padding`, resendNote: note.id }, headers);
  /** After a refused Send again: no new turn started, nothing on phone B. */
  const nothingSent = async (bot: { id: string; threadId: string }, before: number) => {
    await new Promise((resolve) => setTimeout(resolve, 3000));
    expect(turns(bot.threadId).length, "nothing was sent").toBe(before);
    expect(await jobsOn(PHONE_B, bot.id)).toEqual([]);
    await finish(bot);
  };
  /** The copy's held turn, once it started: it runs the answer's words. */
  const copyTurn = async (bot: { threadId: string }, before: number) => {
    await expect.poll(() => existsSync(join(askDir(), "live")) && turns(bot.threadId).length > before, { timeout: 30000 }).toBe(true);
    const ran = turns(bot.threadId).at(-1);
    expect(String(ran.text), "setup: the copy runs the answer's words").toContain("Morning");
    return ran;
  };
  for (const restart of [false, true]) {
    it(`${restart ? "R5sar" : "R5sa"} Send again at the desktop on the resend note of a split typed answer (phone B, then the desktop)${restart ? " after a restart" : ""}: refused, nothing sent`, async () => {
      const bot = await createBot(`${restart ? "R5sar" : "R5sa"} send again of a split answer`);
      await noLimits(bot);
      const { note, before } = await refusedSplitAnswer(bot, "afterfence");
      if (restart) { await restartClean(); arm("hold"); }
      // a failed row still ends the copy's held turn, so it never holds the next row
      onTestFailed(() => finish(bot));
      const pressed = await pressNote(bot, note);
      // the behaviour: refused before acceptance, nothing sent
      expect(pressed.status, JSON.stringify(pressed.body)).toBe(409);
      expect(pressed.body.code).toBe("resend_unavailable");
      await nothingSent(bot, before);
    }, 180000);
  }
  // ARBITER :43716 R5sm: the source line's send row is gone (pruned; test-only delete), the note still finds the line: refused, fails closed
  it("R5sm Send again at the desktop on the resend note of a split typed answer whose send row is gone: refused, nothing sent", async () => {
    const bot = await createBot("R5sm pruned source row");
    await noLimits(bot);
    const { note, line, before } = await refusedSplitAnswer(bot, "afterfence");
    const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { timeout: 5000 });
    try { expect(db.prepare("DELETE FROM owner_sends WHERE send_id=?").run(line.sendId).changes, "setup: the source row is pruned").toBe(1); }
    finally { db.close(); }
    // a failed row still ends the copy's held turn, so it never holds the next row
    onTestFailed(() => finish(bot));
    const pressed = await pressNote(bot, note);
    // the behaviour: refused before acceptance, nothing sent
    expect(pressed.status, JSON.stringify(pressed.body)).toBe(409);
    await nothingSent(bot, before);
  }, 180000);
  // MAIN-RULING :43721 (i) / :43724: a line sent from phone A is sent again from its note only by phone A, in this run
  it("R5sd Send again at the desktop on the resend note of a line sent from phone A: refused, nothing sent", async () => {
    const bot = await createBot("R5sd phone line note at the desktop");
    await noLimits(bot);
    const { note, before } = await refusedSplitAnswer(bot, "afterfence", phoneDoor(PHONE_A));
    // a failed row still ends the copy's held turn, so it never holds the next row
    onTestFailed(() => finish(bot));
    const pressed = await pressNote(bot, note);
    // the behaviour: refused before acceptance, nothing sent
    expect(pressed.status, JSON.stringify(pressed.body)).toBe(409);
    expect(pressed.body.code).toBe("resend_unavailable");
    await nothingSent(bot, before);
  }, 180000);
  // MAIN-RULING :43724: an ordinary phone-A line whose send row is gone (pruned; test-only delete) is read as not a desktop line from the
  // line itself, live and after a restart: refused at the desktop, nothing sent
  for (const restart of [false, true]) {
    it(`${restart ? "R5spr" : "R5sp"} Send again at the desktop on the resend note of a phone-A line whose send row is gone${restart ? ", after a restart" : ""}: refused, nothing sent`, async () => {
      const bot = await createBot(`${restart ? "R5spr" : "R5sp"} pruned phone line`);
      await noLimits(bot);
      const { note, line, before } = await refusedSplitAnswer(bot, "afterfence", phoneDoor(PHONE_A));
      const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { timeout: 5000 });
      try { expect(db.prepare("DELETE FROM owner_sends WHERE send_id=?").run(line.sendId).changes, "setup: the source row is pruned").toBe(1); }
      finally { db.close(); }
      if (restart) { await restartClean(); arm("hold"); }
      // a failed row still ends the copy's held turn, so it never holds the next row
      onTestFailed(() => finish(bot));
      const pressed = await pressNote(bot, note);
      // the behaviour: refused before acceptance, nothing sent
      expect(pressed.status, JSON.stringify(pressed.body)).toBe(409);
      await nothingSent(bot, before);
    }, 180000);
  }
  // ARBITER :43716 R5sev and MAIN-RULING :43724 R5se: the device (or unknown mark) a line's send row kept is forgotten after 1,000 later
  // tracked sends (ask-turn-device.ts MAX_TURNS; here the test-only 'evict-sends' hook forgets it), while the row and its note stay: a desktop
  // Send again on the note is still refused, nothing sent (a split answer by its question record; a phone-A line by its unknown device)
  for (const plain of [false, true]) {
    it(`${plain ? "R5se" : "R5sev"} Send again at the desktop on the resend note of ${plain ? "a phone-A line" : "a split typed answer (phone B, then the desktop)"} whose kept device was forgotten: refused, nothing sent`, async () => {
      const bot = await createBot(`${plain ? "R5se" : "R5sev"} forgotten device`);
      await noLimits(bot);
      const { note, line, before } = await refusedSplitAnswer(bot, "afterfence", plain ? phoneDoor(PHONE_A) : undefined);
      arm("evict-sends");
      try {
        // a failed row still ends the copy's held turn, so it never holds the next row
        onTestFailed(() => finish(bot));
        const row = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { timeout: 5000 });
        try { expect(row.prepare("SELECT origin FROM owner_sends WHERE send_id=?").get(line.sendId), "setup: the source row is kept").toBeTruthy(); }
        finally { row.close(); }
        const pressed = await pressNote(bot, note);
        // the behaviour: refused before acceptance, nothing sent
        expect(pressed.status, JSON.stringify(pressed.body)).toBe(409);
        expect(pressed.body.code).toBe("resend_unavailable");
        await nothingSent(bot, before);
      } finally { rmSync(join(askDir(), "evict-sends"), { force: true }); }
    }, 180000);
  }
  it("G-sd guard: Send again from phone A on the resend note of a line sent from phone A keeps phone tools", async () => {
    const bot = await createBot("G-sd phone line note from the same phone");
    await noLimits(bot);
    const { note, before } = await refusedSplitAnswer(bot, "afterfence", phoneDoor(PHONE_A));
    // a failed row still ends the copy's held turn, so it never holds the next row
    onTestFailed(() => finish(bot));
    const pressed = await pressNote(bot, note, phoneDoor(PHONE_A));
    expect(pressed.status, JSON.stringify(pressed.body)).toBe(202);
    const ran = await copyTurn(bot, before);
    // the behaviour: the copy's turn keeps phone A as its asker and its phone tools
    expect(ran.phoneJobs?.tools ?? "").toContain("phone_calendar_read");
    await finish(bot);
  }, 180000);
  /** The refused line's receipt, after the test-only mark below. */
  const resendableReceipt = async (bot: { id: string; threadId: string }, line: any) => {
    // setup, test-only (as transcript-sender-original-1026.test.ts writes its chip): the refused line's receipt is marked as never
    // submitted, so its Send again is taken without a Stop; the line, its send row and its asker are the server's own
    const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { timeout: 5000 });
    try { expect(db.prepare("UPDATE send_attempts SET delivery='not_submitted' WHERE send_id=? AND phase='terminal'").run(line.sendId).changes).toBe(1); }
    finally { db.close(); }
    const state = await api("GET", `/api/bots/${bot.id}/turn-state?threadId=${bot.threadId}&sendId=${encodeURIComponent(line.sendId)}`);
    expect(state.status, JSON.stringify(state.body)).toBe(200);
    return state.body;
  };
  /** Send again on the line's receipt (POST send-actions), pressed with `headers`. */
  const pressReceipt = async (bot: { id: string; threadId: string }, line: any, headers: Record<string, string> = desktop) => {
    const receipt = await resendableReceipt(bot, line);
    const action = { contract: 1, kind: "resend", actionId: `askphone-press-${++counter}`, replacementSendId: `askphone-replacement-${Date.now()}-${counter}-padding`, threadId: bot.threadId,
      sendId: line.sendId, attemptId: receipt.attemptId, receiptRevision: receipt.receiptRevision, bindingEpoch: receipt.bindingEpoch, confirmDuplicate: false };
    return api("POST", `/api/bots/${bot.id}/send-actions`, action, headers);
  };
  for (const restart of [false, true]) {
    it(`${restart ? "R5sxr" : "R5sx"} Send again at the desktop on the receipt of a split typed answer (phone B, then the desktop)${restart ? " after a restart" : ""}: refused, nothing sent`, async () => {
      const bot = await createBot(`${restart ? "R5sxr" : "R5sx"} receipt send again of a split answer`);
      await noLimits(bot);
      const { line, before } = await refusedSplitAnswer(bot, "refuses");
      if (restart) { await restartClean(); arm("hold"); }
      // a failed row still ends the copy's held turn, so it never holds the next row
      onTestFailed(() => finish(bot));
      const pressed = await pressReceipt(bot, line);
      // the behaviour: refused before acceptance, nothing queued
      expect(pressed.status, JSON.stringify(pressed.body)).toBe(409);
      expect(pressed.body.code).toBe("stale_action");
      await nothingSent(bot, before);
    }, 180000);
  }
  // ARBITER :43716 (4): the receipt's Send again stores who pressed it: a press that is not from this desktop (here phone A through the
  // door) makes the replacement of a plain desktop line a companion line naming no device, never the registry's pick (phone B), live and
  // after a restart (the origin is stored on the row, nothing kept in memory).
  for (const restart of [false, true]) {
    it(`${restart ? "R5syr" : "R5sy"} Send again from phone A on the receipt of a plain desktop line${restart ? " after a restart" : ""}: its turn gets no phone tools`, async () => {
      const bot = await createBot(`${restart ? "R5syr" : "R5sy"} receipt send again from a phone`);
      await noLimits(bot);
      const { line, before } = await refusedSplitAnswer(bot, "refuses", desktop);
      if (restart) { await restartClean(); arm("hold"); }
      // a failed row still ends the copy's held turn, so it never holds the next row
      onTestFailed(() => finish(bot));
      const pressed = await pressReceipt(bot, line, phoneDoor(PHONE_A));
      expect(pressed.status, JSON.stringify(pressed.body)).toBe(202);
      const ran = await copyTurn(bot, before);
      // the behaviour: the copy's turn is offered no phone tool, so nothing can run on phone B
      expect(ran.phoneJobs?.tools ?? "").not.toContain("phone_calendar_read");
      expect(await jobsOn(PHONE_B, bot.id)).toEqual([]);
      await finish(bot);
    }, 180000);
  }
  // ARBITER :43716 (4) R5syr, the restart between the press and the start: phone A presses Send again on a plain desktop line's receipt while
  // the thread is busy, so the replacement waits; the server restarts before it starts, with its send recovery working and failing (test-only
  // 'throw-recover'; boot-recoveries.ts swallows it and the drain still runs). Its turn is offered no phone tool, nothing reaches phone B.
  // With recovery working the waiting copy is held by recovery and never starts by itself (no witness row: it cannot reach the behaviour).
  {
    it("R5syqt Send again from phone A on the receipt of a plain desktop line, waiting across a restart whose send recovery fails: its turn gets no phone tools", async () => {
      const bot = await createBot("R5syqt receipt copy waits across a restart");
      await noLimits(bot);
      const { line } = await refusedSplitAnswer(bot, "refuses", desktop);
      onTestFailed(() => finish(bot));
      await holdTurn(bot, "keep this thread busy", desktop);
      const pressed = await pressReceipt(bot, line, phoneDoor(PHONE_A));
      expect(pressed.status, JSON.stringify(pressed.body)).toBe(202);
      const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { timeout: 5000 });
      try { expect((db.prepare("SELECT status FROM owner_sends WHERE send_id=?").get(pressed.body.replacementSendId) as any)?.status, "setup: the replacement waits").toBe("queued"); }
      finally { db.close(); }
      const before = turns(bot.threadId).length;
      for (const name of ["hold", "live", "release", "limit", "signed-out", "hold-copy", "park-copy", "copy-held"]) rmSync(join(askDir(), name), { force: true });
      arm("throw-recover");
      arm("hold");
      try { await fixture.restart(); } finally { rmSync(join(askDir(), "throw-recover"), { force: true }); }
      const proof = await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string };
      desktop = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
      const ran = await copyTurn(bot, before);
      // the behaviour: the copy's turn is offered no phone tool, so nothing can run on phone B
      expect(ran.phoneJobs?.tools ?? "").not.toContain("phone_calendar_read");
      expect(await jobsOn(PHONE_B, bot.id)).toEqual([]);
      await finish(bot);
    }, 240000);
  }
  // Astra (rv-29652f6a05, High): the legacy chip's Send again (POST messages resend + actionId, send-store.ts accept) copies its row with the
  // row's origin. Pressed on a plain desktop line by a paired session that names no device (companion), the copy stores the press's own
  // origin, so its turn never reads as a desktop line (the registry's pick, phone B); the same holds after a restart, as it is stored on the row.
  it("R5sc Send again from a paired session that names no device, on the chip of a plain desktop line: its turn gets no phone tools", async () => {
    const bot = await createBot("R5sc legacy chip from an unnamed paired session");
    await noLimits(bot);
    const { line, before } = await refusedSplitAnswer(bot, "refuses", desktop);
    await resendableReceipt(bot, line);
    onTestFailed(() => finish(bot));
    const pressed = await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: line.text, sendId: line.sendId, resend: true, actionId: `askphone-chip-${++counter}` }, unnamedDoor);
    expect(pressed.status, JSON.stringify(pressed.body)).toBe(202);
    const ran = await copyTurn(bot, before);
    // the behaviour: the copy's turn is offered no phone tool, so nothing can run on phone B
    expect(ran.phoneJobs?.tools ?? "").not.toContain("phone_calendar_read");
    expect(await jobsOn(PHONE_B, bot.id)).toEqual([]);
    await finish(bot);
  }, 180000);
  // MAIN-RULING :43724 :43856 (Astra rv-7f9889930f High), the legacy chip door (POST messages resend + actionId): a line sent from phone A is
  // sent again from its chip only by phone A; pressed on phone B, or by a paired session that names no device (fail closed), it is refused
  // before acceptance and nothing is sent, so phone A's words never run with phone B as the asker
  for (const presser of ["B", "unnamed"] as const) {
    it(`${presser === "B" ? "R5sxd" : "R5sxu"} Send again ${presser === "B" ? "from phone B" : "from a paired session that names no device"} on the chip of a line sent from phone A: refused, nothing sent`, async () => {
      const bot = await createBot(`${presser === "B" ? "R5sxd" : "R5sxu"} chip of a phone-A line`);
      await noLimits(bot);
      const { line, before } = await refusedSplitAnswer(bot, "refuses", phoneDoor(PHONE_A));
      await resendableReceipt(bot, line);
      onTestFailed(() => finish(bot));
      const pressed = await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: line.text, sendId: line.sendId, resend: true, actionId: `askphone-chip-${++counter}` }, presser === "B" ? phoneDoor(PHONE_B) : unnamedDoor);
      // the behaviour: refused before acceptance, nothing sent
      expect(pressed.status, JSON.stringify(pressed.body)).toBe(409);
      expect(pressed.body.code).toBe("resend_unavailable");
      await nothingSent(bot, before);
    }, 180000);
  }
  // ARBITER :43716 (3), the legacy chip door on a split typed answer (phone B, then the desktop): the desktop's chip presents what its own
  // outbox holds, the part it typed ("Morning") and that part's send id. Refused before acceptance (409), nothing sent, never phone B's tools.
  it("R5sxc Send again at the desktop on the chip of a split typed answer (phone B, then the desktop): refused, nothing sent", async () => {
    const bot = await createBot("R5sxc chip of a split answer");
    await noLimits(bot);
    const { line, before } = await refusedSplitAnswer(bot, "refuses");
    await resendableReceipt(bot, line);
    onTestFailed(() => finish(bot));
    const pressed = await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "Morning", sendId: line.sendId, resend: true, actionId: `askphone-chip-${++counter}` }, desktop);
    // the behaviour: refused before acceptance, nothing sent
    expect(pressed.status, `${JSON.stringify(pressed.body)} line=${JSON.stringify(line.text)}`).toBe(409);
    expect(pressed.body.code).toBe("resend_unavailable");
    await nothingSent(bot, before);
  }, 180000);
  // MAIN-RULING :43856 guard, the owner path kept: phone A's Send again on the chip of its own line is accepted and its turn keeps phone A
  // as the asker (its phone tools, the job offered to phone A, never phone B)
  it("G-sxa guard: Send again from phone A on the chip of a line sent from phone A keeps phone A", async () => {
    const bot = await createBot("G-sxa chip of a phone-A line from phone A");
    await noLimits(bot);
    const { line, before } = await refusedSplitAnswer(bot, "refuses", phoneDoor(PHONE_A));
    await resendableReceipt(bot, line);
    onTestFailed(() => finish(bot));
    const pressed = await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: line.text, sendId: line.sendId, resend: true, actionId: `askphone-chip-${++counter}` }, phoneDoor(PHONE_A));
    expect(pressed.status, JSON.stringify(pressed.body)).toBe(202);
    const ran = await copyTurn(bot, before);
    // the behaviour: the copy's turn keeps phone A as its asker and its phone tools
    expect(ran.phoneJobs?.tools ?? "").toContain("phone_calendar_read");
    await finish(bot);
  }, 180000);
  // Astra rv-7f9889930f High: the receipt's Send again keeps the one Send again rule (send-store.ts pressResendOrigin): a line sent with no
  // owner proof (unproven; test-only write of a plain desktop line's stored origin, as a webhook-like line has) and pressed from phone A stays
  // unproven on its replacement, never a paired owner's line
  it("R5su Send again from phone A on the receipt of an unproven line: the replacement stays unproven", async () => {
    const bot = await createBot("R5su receipt of an unproven line");
    await noLimits(bot);
    const { line } = await refusedSplitAnswer(bot, "refuses", desktop);
    onTestFailed(() => finish(bot));
    const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { timeout: 5000 });
    try {
      db.prepare("UPDATE owner_sends SET origin='unproven' WHERE send_id=?").run(line.sendId);
      expect((db.prepare("SELECT origin FROM owner_sends WHERE send_id=?").get(line.sendId) as any)?.origin, "setup: the line is unproven").toBe("unproven");
      const pressed = await pressReceipt(bot, line, phoneDoor(PHONE_A));
      expect(pressed.status, JSON.stringify(pressed.body)).toBe(202);
      // the behaviour: the stored replacement keeps the line's unproven origin
      expect((db.prepare("SELECT origin FROM owner_sends WHERE send_id=?").get(pressed.body.replacementSendId) as any)?.origin).toBe("unproven");
    } finally { db.close(); }
    await finish(bot);
  }, 180000);
  // MAIN-RULING :43700 guards: a plain desktop line sent again at the desktop keeps today's choice (the registry's pick) on both doors.
  it("G-sa guard: Send again at the desktop on the resend note of a plain desktop line keeps phone tools", async () => {
    const bot = await createBot("G-sa resend note guard");
    await noLimits(bot);
    const { note, before } = await refusedSplitAnswer(bot, "afterfence", desktop);
    // a failed row still ends the copy's held turn, so it never holds the next row
    onTestFailed(() => finish(bot));
    const pressed = await pressNote(bot, note);
    expect(pressed.status, JSON.stringify(pressed.body)).toBe(202);
    const ran = await copyTurn(bot, before);
    // the behaviour: the copy's turn keeps the registry's pick and its phone tools
    expect(ran.phoneJobs?.tools ?? "").toContain("phone_calendar_read");
    await finish(bot);
  }, 180000);
  it("G-sx guard: Send again at the desktop on the receipt of a plain desktop line keeps phone tools", async () => {
    const bot = await createBot("G-sx receipt guard");
    await noLimits(bot);
    const { line, before } = await refusedSplitAnswer(bot, "refuses", desktop);
    expect((await pressReceipt(bot, line)).status).toBe(202);
    const ran = await copyTurn(bot, before);
    // the behaviour: the copy's turn keeps the registry's pick and its phone tools
    expect(ran.phoneJobs?.tools ?? "").toContain("phone_calendar_read");
    await finish(bot);
  }, 180000);

  // MAIN-RULING :43592 (the reviewers' named check): part 1 answered by a card button on phone B, part 2 typed at the desktop. A card press
  // must carry every answer (index.ts respond: validateAnswers), so phone B's one-part press is refused and records nothing; the answer is
  // then typed at the desktop in parts, waits, and a restart comes before it starts: its turn gets no phone tools, never phone B's.
  it("R5c part 1 pressed on the card on phone B (refused: a card press needs every answer), the answer typed at the desktop, then a restart: no phone tools", async () => {
    const bot = await createBot("R5c card press then typed parts");
    await noLimits(bot);
    const messageId = await askTwoHeld(bot);
    const card = (await messages(bot.threadId)).find((m) => m.id === messageId).card;
    const partOne = { requestHandle: card.requestHandle, action: "answer", answers: [{ questionHandle: card.questions[0].questionHandle, optionHandles: [card.questions[0].options[0].handle] }] };
    // setup: phone B's card press for part 1 alone is refused and answers nothing (question 2 is not asked)
    expect((await api("POST", `/api/threads/${bot.threadId}/respond`, partOne, answerDoor(PHONE_B))).status).toBe(400);
    expect((await messages(bot.threadId)).some((m) => m.role === "bot" && m.kind === "text" && String(m.text).startsWith("Question 2 of 2"))).toBe(false);
    const before = turns(bot.threadId).length;
    expect([200, 202]).toContain(await typedParts(bot, [desktop, desktop]));
    // setup: the answer's line waits behind the held turn
    expect(turns(bot.threadId).length).toBe(before);
    const ran = await restartAndRead(bot, before, "Morning");
    // the behaviour: the answer's turn after the restart is offered no phone tool, so nothing can run on phone B
    expect(ran.phoneJobs?.tools ?? "").not.toContain("phone_calendar_read");
    expect(await jobsOn(PHONE_B, bot.id)).toEqual([]);
    await idle(bot.id);
  }, 180000);

  // MAIN-RULING :43256 as corrected by :43265: ONE table, one booted row per owner route that can start or join a turn (SITES.md), each
  // through its real route at No limits (where a turn that is not a fresh idle send still carries phone tools). A row whose asker is
  // known runs its phone call on that phone only; a row that names no device and is not a desktop line runs no phone tool at all, and
  // nothing reaches phone B. Every row expects phone A or nothing; phone B, the registry's pick, is the leak.
  /** Starts the row's turn with `start` and holds it; returns the turn's phone-jobs env (null when no phone tools were mounted). */
  const heldBy = async (bot: { threadId: string }, start: () => Promise<number>) => {
    for (const name of ["phone-jobs-env.json", "live", "release"]) rmSync(join(askDir(), name), { force: true });
    arm("hold");
    const before = turns(bot.threadId).length;
    // a send answers 202; a question-card answer that starts the turn answers 200
    expect([200, 202]).toContain(await start());
    await expect.poll(() => existsSync(join(askDir(), "live")) && turns(bot.threadId).length > before, { timeout: 30000 }).toBe(true);
    return existsSync(join(askDir(), "phone-jobs-env.json")) ? JSON.parse(readFileSync(join(askDir(), "phone-jobs-env.json"), "utf8")) as Record<string, string> : null;
  };
  const sendLine = (bot: { id: string; threadId: string }, text: string, headers: Record<string, string>) =>
    api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text, sendId: `askphone-${Date.now()}-${++counter}-padding` }, headers).then((r) => r.status);
  /** The door forwarding a send with no device named: a paired session that cannot name its device (no x-murage-send-device). */
  const unnamedDoor: Record<string, string> = { "x-test-bare-loopback": "1", "x-murage-companion": "1", "x-murage-companion-token": DOOR, "x-murage-paired-profile": DOOR };
  /** The phone call the held turn makes: who was offered the job, or [] when the call was answered with no job on either phone. */
  const callLandsOn = async (bot: { id: string }, env: Record<string, string> | null): Promise<string[]> => {
    // no phone tools: still end the held turn, so its wait never takes the next row's any-turn release
    if (!env?.MURAGE_PHONE_TOOLS?.includes("phone_calendar_read")) { await finish(bot); return []; }
    let answered: any;
    const call = api("POST", "/api/internal/device/call", CAL, { authorization: `Bearer ${env.MURAGE_CONTROL_TOKEN}` }).then((r) => { answered = r; });
    let holders: string[] = [];
    try {
      await expect.poll(async () => {
        holders = [];
        for (const device of [PHONE_A, PHONE_B]) if ((await jobsOn(device, bot.id)).length > 0) holders.push(device);
        return holders.length > 0 || answered !== undefined;
      }, { timeout: 30000 }).toBe(true);
      return holders;
    } finally { await finish(bot, call); }
  };
  type Row = { site: string; instance?: string; noLimits?: false; expected: string[]; run: (bot: { id: string; threadId: string }) => Promise<string[]> };
  const steered = async (bot: { id: string; threadId: string }, headers: Record<string, string>) => {
    const env = await heldBy(bot, () => sendLine(bot, "check my phone's calendar", phoneDoor(PHONE_A)));
    expect(env?.MURAGE_PHONE_TOOLS).toContain("phone_calendar_read");
    expect(await sendLine(bot, "and the other one too", headers)).toBe(202);
    // setup: the second line joined the running turn as a steer (the engine took it), not a queued line of its own
    await expect.poll(async () => (await messages(bot.threadId)).find((m) => m.text === "and the other one too")?.steered === true, { timeout: 30000 }).toBe(true);
    return callLandsOn(bot, env);
  };
  const edited = async (bot: { id: string; threadId: string }, headers: Record<string, string>) => {
    expect(await sendLine(bot, "first words, at the desktop", desktop)).toBe(202);
    await idle(bot.id);
    const source = (await messages(bot.threadId)).find((m) => m.role === "user" && m.text === "first words, at the desktop");
    const env = await heldBy(bot, () => api("POST", `/api/bots/${bot.id}/messages/${source.id}/edit`, { threadId: bot.threadId, text: "check my phone's calendar", sendId: `askphone-edit-${++counter}-padding` }, headers).then((r) => r.status));
    return callLandsOn(bot, env);
  };
  const failedOver = async (bot: { id: string; threadId: string }) => {
    expect((await api("PUT", `/api/bots/${bot.id}/limit-backup`, { selection: { instanceId: "backup", model: "ask-1" }, routines: false })).status).toBe(200);
    arm("limit");
    const env = await heldBy(bot, async () => {
      const status = await sendLine(bot, "check my phone's calendar", phoneDoor(PHONE_A));
      // setup: the line's own turn met the limit and the backup's resend is the turn now held
      await expect.poll(() => turns(bot.threadId).length, { timeout: 30000 }).toBe(2);
      return status;
    });
    return callLandsOn(bot, env);
  };
  /** The sign-in engine has no hold: the resumed turn's asker is read from what it was offered (the asking-phone line is written exactly
   *  when askingPhoneOf names a phone, index.ts askingPhone, the same answer the phone call routes by, phones/rpc.ts askingDevice). */
  const resumed = async (bot: { id: string; threadId: string }, headers: Record<string, string>) => {
    arm("signed-out");
    expect(await sendLine(bot, "check my phone's calendar", headers)).toBe(202);
    await expect.poll(async () => (await messages(bot.threadId)).some((m) => m.tool?.name?.includes("needs you to sign in")), { timeout: 30000 }).toBe(true);
    await idle(bot.id);
    rmSync(join(askDir(), "signed-out"), { force: true });
    expect((await api("POST", "/api/engine-signin-probe", { instanceId: "signin", signedIn: true })).status).toBe(200);
    // setup: the stopped line ran again on its own
    await expect.poll(() => turns(bot.threadId).length, { timeout: 30000 }).toBe(2);
    await idle(bot.id);
    const turn = turns(bot.threadId)[1];
    if (turn.phoneJobs === undefined) return [];
    return String(turn.preparedFrame).includes(ASKING_LINE) ? [PHONE_A] : [PHONE_B];
  };
  /** S7 a turn no owner line starts (Opus self-review HIGH on 4a076f7212): phone A's turn asks for a key with its own agents tool (POST
   *  /api/internal/request-credential), and the owner's Dismiss on that card resumes the task in a card continuation anchored to the card
   *  (index.ts secret resume -> startTurn cardContinuation + continuationCardId: no owner line, no send row). That turn has no known asker,
   *  so its phone call reaches neither phone. (A continuation with no card, as an asker wake, never gets phone tools: phoneAncestry.) */
  const resumedAfterCard = async (bot: { id: string; threadId: string }) => {
    rmSync(join(askDir(), "agents-env.json"), { force: true });
    const env = await heldBy(bot, () => sendLine(bot, "check my phone's calendar, with the key", phoneDoor(PHONE_A)));
    // setup: the asking turn is phone A's (its phone tools are on)
    expect(env?.MURAGE_PHONE_TOOLS).toContain("phone_calendar_read");
    const agents = JSON.parse(readFileSync(join(askDir(), "agents-env.json"), "utf8")) as Record<string, string>;
    const asked = await api("POST", "/api/internal/request-credential", { fromBotId: bot.id, fromThreadId: bot.threadId, credentialId: "xaiApiKey" }, { authorization: `Bearer ${agents.MURAGE_COMMS_TOKEN}` });
    expect(asked.status, JSON.stringify(asked.body)).toBe(201);
    const first = turns(bot.threadId).at(-1).turnId;
    release();
    await idle(bot.id);
    const resumed = await heldBy(bot, () => api("POST", `/api/bots/${bot.id}/secret-cards/${asked.body.messageId}/dismiss`, { threadId: bot.threadId }).then((r) => r.status));
    // setup: the held turn is the card's continuation, not the asking turn
    expect(turns(bot.threadId).at(-1).turnId).not.toBe(first);
    expect(String(turns(bot.threadId).at(-1).text)).toContain("declined");
    return callLandsOn(bot, resumed);
  };
  /** S8 a question-card answer (POST /api/threads/:id/respond -> answerAsSendReply, index.ts): the answer is sent as the owner's next line
   *  and starts the turn, so the device the door names on it is the turn's asker (MAIN-RULING :43256: the door names the device on every
   *  owner route that can start a turn). The question is asked in a desktop turn, so only the answer can name phone A. */
  const answeredBy = async (bot: { id: string; threadId: string }, headers: Record<string, string>) => {
    rmSync(join(askDir(), "agents-env.json"), { force: true });
    await heldBy(bot, () => sendLine(bot, "ask me which day first", desktop));
    const agents = JSON.parse(readFileSync(join(askDir(), "agents-env.json"), "utf8")) as Record<string, string>;
    const asked = await api("POST", "/api/internal/ask-user", { questions: [{ question: "Which day?", options: [{ label: "Monday" }, { label: "Tuesday" }] }] }, { authorization: `Bearer ${agents.MURAGE_COMMS_TOKEN}` });
    expect(asked.status, JSON.stringify(asked.body)).toBe(201);
    release();
    await idle(bot.id);
    const card = (await messages(bot.threadId)).find((m) => m.id === asked.body.messageId).card;
    // the answer as a client sends it: the handles the displayed card carries
    const question = card.questions[0];
    const reply = { requestHandle: card.requestHandle, action: "answer", answers: [{ questionHandle: question.questionHandle, optionHandles: [question.options[0].handle] }] };
    const env = await heldBy(bot, async () => {
      const answered = await api("POST", `/api/threads/${bot.threadId}/respond`, reply, headers);
      expect(answered.status, JSON.stringify(answered.body)).toBe(200);
      return answered.status;
    });
    // setup: the held turn is the answer's
    expect(String(turns(bot.threadId).at(-1).text)).toContain("Monday");
    return callLandsOn(bot, env);
  };
  /** The door's card answer from phone A: the send device (routes.ts sendDeviceHeaders) beside the approval device it already names. */
  const answerDoor = (device: string) => ({ ...phoneDoor(device), "x-murage-approval-device": device, "x-murage-approval-class": "app" });
  /** ARBITER :43370 (1): an answer to the running turn's own engine question (request.opened, requestType question) joins that turn as the
   *  owner's words: through the card (POST /api/threads/:id/respond, deliverAnswer) or typed as a line (POST /api/bots/:id/messages,
   *  routeDecisionQuestion). The turn keeps its asker only for a desktop answer or one from its own asker; else no phone tool runs. */
  const liveAnswered = async (bot: { id: string; threadId: string }, start: Record<string, string>, by: "card" | "typed", headers: Record<string, string>) => {
    rmSync(join(askDir(), "answers.jsonl"), { force: true });
    writeFileSync(join(askDir(), "question.json"), JSON.stringify({ questions: [{ id: "q1", question: "Which day?", options: [{ label: "Monday" }, { label: "Tuesday" }], multiSelect: false, allowOther: false }] }));
    const env = await heldBy(bot, () => sendLine(bot, "check my phone's calendar", start));
    // setup: the turn asked its own question and holds phone tools for its asker
    expect(env?.MURAGE_PHONE_TOOLS).toContain("phone_calendar_read");
    let card: any;
    await expect.poll(async () => { const all = await messages(bot.threadId); card = all.find((m) => m.kind === "options" && m.card?.requestHandle && m.card.questions?.[0]?.question === "Which day?")?.card; return Boolean(card); }, { timeout: 30000 }).toBe(true);
    if (by === "card") {
      const question = card.questions[0];
      const answered = await api("POST", `/api/threads/${bot.threadId}/respond`, { requestHandle: card.requestHandle, action: "answer", answers: [{ questionHandle: question.questionHandle, optionHandles: [question.options[0].handle] }] }, headers);
      expect(answered.status, JSON.stringify(answered.body)).toBe(200);
    } else {
      expect([200, 202]).toContain(await sendLine(bot, "Monday", headers));
    }
    // setup: the running turn's engine took the answer (it did not start a turn of its own)
    await expect.poll(() => existsSync(join(askDir(), "answers.jsonl")) && readFileSync(join(askDir(), "answers.jsonl"), "utf8").includes("Monday"), { timeout: 30000 }).toBe(true);
    return callLandsOn(bot, env);
  };
  /** ARBITER :43370 (2): a two-question answer typed in parts, each part from `parts[i]`. The answer names a device only when every part
   *  named the same one, so parts from phone B then phone A run no phone tool (the last part alone would say phone A). */
  const TWO = [{ id: "q1", question: "Which day?", options: [{ label: "Monday" }, { label: "Tuesday" }], multiSelect: false, allowOther: false },
    { id: "q2", question: "Which time?", options: [{ label: "Morning" }, { label: "Evening" }], multiSelect: false, allowOther: false }];
  const typedParts = async (bot: { id: string; threadId: string }, parts: Array<Record<string, string>>) => {
    // setup: the first part is taken as part of the answer (the next question is asked), not sent as a line
    expect([200, 202]).toContain(await sendLine(bot, "Monday", parts[0]));
    await expect.poll(async () => (await messages(bot.threadId)).some((m) => m.role === "bot" && m.kind === "text" && String(m.text).startsWith("Question 2 of 2")), { timeout: 30000 }).toBe(true);
    return sendLine(bot, "Morning", parts[1]);
  };
  /** The running turn's own engine question (request.opened), answered in typed parts. */
  const liveParts = async (bot: { id: string; threadId: string }, start: Record<string, string>, parts: Array<Record<string, string>>) => {
    rmSync(join(askDir(), "answers.jsonl"), { force: true });
    writeFileSync(join(askDir(), "question.json"), JSON.stringify({ questions: TWO }));
    const env = await heldBy(bot, () => sendLine(bot, "check my phone's calendar", start));
    expect(env?.MURAGE_PHONE_TOOLS).toContain("phone_calendar_read");
    await expect.poll(async () => (await messages(bot.threadId)).some((m) => m.kind === "options" && m.card?.requestHandle && m.card.questions?.[0]?.question === "Which day?"), { timeout: 30000 }).toBe(true);
    expect([200, 202]).toContain(await typedParts(bot, parts));
    // setup: the running turn's engine took the whole answer
    await expect.poll(() => existsSync(join(askDir(), "answers.jsonl")) && readFileSync(join(askDir(), "answers.jsonl"), "utf8").includes("Morning"), { timeout: 30000 }).toBe(true);
    return callLandsOn(bot, env);
  };
  /** A bot's own two-question card (answer sent as the owner's line): the completed answer starts the turn. */
  const askedParts = async (bot: { id: string; threadId: string }, parts: Array<Record<string, string>>) => {
    rmSync(join(askDir(), "agents-env.json"), { force: true });
    await heldBy(bot, () => sendLine(bot, "ask me which day first", desktop));
    const agents = JSON.parse(readFileSync(join(askDir(), "agents-env.json"), "utf8")) as Record<string, string>;
    const asked = await api("POST", "/api/internal/ask-user", { questions: TWO.map(({ question, options }) => ({ question, options })) }, { authorization: `Bearer ${agents.MURAGE_COMMS_TOKEN}` });
    expect(asked.status, JSON.stringify(asked.body)).toBe(201);
    release();
    await idle(bot.id);
    const env = await heldBy(bot, () => typedParts(bot, parts));
    // setup: the held turn is the answer's
    expect(String(turns(bot.threadId).at(-1).text)).toContain("Morning");
    return callLandsOn(bot, env);
  };
  /** Astra r11 High: the same card answered in parts, and the answer's line meets the limit: the backup's resend (a copy of the line,
   *  index.ts resendFailover) names no asker either, never the desktop by the copy's origin. */
  const askedPartsFailedOver = async (bot: { id: string; threadId: string }, parts: Array<Record<string, string>>) => {
    rmSync(join(askDir(), "agents-env.json"), { force: true });
    await heldBy(bot, () => sendLine(bot, "ask me which day first", desktop));
    const agents = JSON.parse(readFileSync(join(askDir(), "agents-env.json"), "utf8")) as Record<string, string>;
    const asked = await api("POST", "/api/internal/ask-user", { questions: TWO.map(({ question, options }) => ({ question, options })) }, { authorization: `Bearer ${agents.MURAGE_COMMS_TOKEN}` });
    expect(asked.status, JSON.stringify(asked.body)).toBe(201);
    release();
    await idle(bot.id);
    expect((await api("PUT", `/api/bots/${bot.id}/limit-backup`, { selection: { instanceId: "backup", model: "ask-1" }, routines: false })).status).toBe(200);
    arm("limit");
    const before = turns(bot.threadId).length;
    const env = await heldBy(bot, async () => {
      const status = await typedParts(bot, parts);
      // setup: the answer's own turn met the limit and the backup's resend is the turn now held
      await expect.poll(() => turns(bot.threadId).length, { timeout: 30000 }).toBe(before + 2);
      return status;
    });
    expect(String(turns(bot.threadId).at(-1).text)).toContain("Morning");
    return callLandsOn(bot, env);
  };
  /** Astra r11 High, the sign-in resume copy: the card is asked on the tools engine, the bot then runs on the engine that stops for a
   *  sign-in, so the answer's line stops and is resumed (index.ts resumeStoppedSend). The resumed turn is read as the resumed row is. */
  const askedPartsResumed = async (bot: { id: string; threadId: string }, parts: Array<Record<string, string>>) => {
    rmSync(join(askDir(), "agents-env.json"), { force: true });
    await heldBy(bot, () => sendLine(bot, "ask me which day first", desktop));
    const agents = JSON.parse(readFileSync(join(askDir(), "agents-env.json"), "utf8")) as Record<string, string>;
    const asked = await api("POST", "/api/internal/ask-user", { questions: TWO.map(({ question, options }) => ({ question, options })) }, { authorization: `Bearer ${agents.MURAGE_COMMS_TOKEN}` });
    expect(asked.status, JSON.stringify(asked.body)).toBe(201);
    release();
    await idle(bot.id);
    expect((await api("PATCH", `/api/bots/${bot.id}`, { modelSelection: { instanceId: "signin", model: "late-1" } })).status).toBe(200);
    arm("signed-out");
    const before = turns(bot.threadId).length;
    expect([200, 202]).toContain(await typedParts(bot, parts));
    await expect.poll(async () => (await messages(bot.threadId)).some((m) => m.tool?.name?.includes("needs you to sign in")), { timeout: 30000 }).toBe(true);
    await idle(bot.id);
    rmSync(join(askDir(), "signed-out"), { force: true });
    expect((await api("POST", "/api/engine-signin-probe", { instanceId: "signin", signedIn: true })).status).toBe(200);
    // setup: the stopped answer line ran again on its own
    await expect.poll(() => turns(bot.threadId).length, { timeout: 30000 }).toBe(before + 2);
    await idle(bot.id);
    const turn = turns(bot.threadId).at(-1);
    expect(String(turn.text ?? turn.prompt ?? JSON.stringify(turn))).toContain("Morning");
    if (turn.phoneJobs === undefined) return [];
    return String(turn.preparedFrame).includes(ASKING_LINE) ? [PHONE_A] : [PHONE_B];
  };
  const ROWS: Row[] = [
    { site: "S1 send, phone A names itself", expected: [PHONE_A], run: async (bot) => callLandsOn(bot, await heldBy(bot, () => sendLine(bot, "check my phone's calendar", phoneDoor(PHONE_A)))) },
    { site: "S1 send, the door names no device", expected: [], run: async (bot) => callLandsOn(bot, await heldBy(bot, () => sendLine(bot, "check my phone's calendar", unnamedDoor))) },
    { site: "S2 edit, phone A names itself", expected: [PHONE_A], run: (bot) => edited(bot, phoneDoor(PHONE_A)) },
    { site: "S2 edit, the door names no device", expected: [], run: (bot) => edited(bot, unnamedDoor) },
    { site: "S4 sign-in resume of a phone A line", instance: "signin", expected: [PHONE_A], run: (bot) => resumed(bot, phoneDoor(PHONE_A)) },
    { site: "S4 sign-in resume of a line the door named no device for", instance: "signin", expected: [], run: (bot) => resumed(bot, unnamedDoor) },
    { site: "S5 limit failover of a phone A line", expected: [PHONE_A], run: (bot) => failedOver(bot) },
    { site: "S6 steer: phone B's line joins phone A's turn", instance: "steer", noLimits: false, expected: [], run: (bot) => steered(bot, phoneDoor(PHONE_B)) },
    { site: "S6 steer: a line naming no device joins phone A's turn", instance: "steer", noLimits: false, expected: [], run: (bot) => steered(bot, unnamedDoor) },
    // guard (:43265 "the same device as the turn's asker"): a desktop line is another sender context and queues, it never steers here
    { site: "S8 question-card answer from phone A", expected: [PHONE_A], run: (bot) => answeredBy(bot, answerDoor(PHONE_A)) },
    { site: "S8 question-card answer, the door names no device", expected: [], run: (bot) => answeredBy(bot, unnamedDoor) },
    { site: "S7 card continuation: the owner dismisses the key card phone A's turn asked for (no owner line starts the turn)", expected: [], run: (bot) => resumedAfterCard(bot) },
    { site: "S6 steer: phone A's own second line joins its turn (guard: the asker stays phone A)", instance: "steer", noLimits: false, expected: [PHONE_A], run: (bot) => steered(bot, phoneDoor(PHONE_A)) },
    { site: "R1 live question in a desktop turn, phone A answers on the card", expected: [], run: (bot) => liveAnswered(bot, desktop, "card", answerDoor(PHONE_A)) },
    { site: "R2 live question in phone B's turn, phone A answers on the card", expected: [], run: (bot) => liveAnswered(bot, phoneDoor(PHONE_B), "card", answerDoor(PHONE_A)) },
    { site: "R3 live question in a desktop turn, phone A types the answer", expected: [], run: (bot) => liveAnswered(bot, desktop, "typed", phoneDoor(PHONE_A)) },
    { site: "R3 live question in phone B's turn, the door names no device on the typed answer", expected: [], run: (bot) => liveAnswered(bot, phoneDoor(PHONE_B), "typed", unnamedDoor) },
    // guards (:43265 "a desktop line or the same device as the turn's asker" keeps the asker)
    { site: "G1 live question in phone A's turn, answered at the desktop (guard: the asker stays phone A)", expected: [PHONE_A], run: (bot) => liveAnswered(bot, phoneDoor(PHONE_A), "card", desktop) },
    { site: "G2 live question in phone A's turn, phone A answers on the card (guard: the asker stays phone A)", expected: [PHONE_A], run: (bot) => liveAnswered(bot, phoneDoor(PHONE_A), "card", answerDoor(PHONE_A)) },
    { site: "G3 live question in phone A's turn, phone A types the answer (guard: the asker stays phone A)", expected: [PHONE_A], run: (bot) => liveAnswered(bot, phoneDoor(PHONE_A), "typed", phoneDoor(PHONE_A)) },
    { site: "R5 two-question card answered as a line, part 1 typed on phone B, part 2 on phone A", expected: [], run: (bot) => askedParts(bot, [phoneDoor(PHONE_B), phoneDoor(PHONE_A)]) },
    { site: "R5b two-question card answered as a line, part 1 typed on phone B, part 2 at the desktop", expected: [], run: (bot) => askedParts(bot, [phoneDoor(PHONE_B), desktop]) },
    { site: "R5f two-question card answered as a line, part 1 on phone B, part 2 at the desktop, then a limit failover resends it", expected: [], run: (bot) => askedPartsFailedOver(bot, [phoneDoor(PHONE_B), desktop]) },
    { site: "R5s two-question card answered as a line, part 1 on phone B, part 2 at the desktop, then a sign-in resume runs it", expected: [], run: (bot) => askedPartsResumed(bot, [phoneDoor(PHONE_B), desktop]) },
    { site: "R6 two-question live question in phone A's turn, part 1 typed on phone B, part 2 on phone A", expected: [], run: (bot) => liveParts(bot, phoneDoor(PHONE_A), [phoneDoor(PHONE_B), phoneDoor(PHONE_A)]) },
    { site: "R7 two-question live question in phone A's turn, both parts typed on phone A (guard: the asker stays phone A)", expected: [PHONE_A], run: (bot) => liveParts(bot, phoneDoor(PHONE_A), [phoneDoor(PHONE_A), phoneDoor(PHONE_A)]) },
  ];
  it.each(ROWS)("$site: the phone call lands only on the asker, never on phone B", async (row) => {
    const bot = await createBot(row.site.slice(0, 40), true, row.instance);
    // a steer row runs at the bot's own level: a fresh idle send mints phone tools there, and the engine takes the steer (at No limits
    // the second line queues instead, so it would not be a steer)
    if (row.noLimits !== false) await noLimits(bot);
    expect(await row.run(bot)).toEqual(row.expected);
    await idle(bot.id).catch(() => undefined);
  }, 150000);
  // S3 group send: a room turn is never offered the paired phone's tools (phoneAuthorities.mint is only at index.ts 1:1 turn start and the
  // held Ask apply; the room runner mounts none), so a room line from phone A reaches neither phone. Green on base too: a guard row.
  it("S3 group send from phone A: the room turn gets no phone tool, and no job on either phone (guard)", async () => {
    const member = await createBot("Room member");
    await noLimits(member);
    const room = (await api("POST", "/api/groups", { name: "Askphone room", memberIds: [member.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: member.id } } })).body.group as { id: string; threadId: string };
    for (const name of ["hold", "live", "release"]) rmSync(join(askDir(), name), { force: true });
    const before = turns(room.threadId).length;
    expect((await api("POST", `/api/groups/${room.id}/messages`, { text: "check my phone's calendar", sendId: `askphone-room-${++counter}-padding` }, phoneDoor(PHONE_A))).status).toBe(202);
    await expect.poll(() => turns(room.threadId).length, { timeout: 30000 }).toBeGreaterThan(before);
    expect(turns(room.threadId).at(-1).phoneJobs).toBeUndefined();
    expect(await jobsOn(PHONE_A, member.id)).toEqual([]);
    expect(await jobsOn(PHONE_B, member.id)).toEqual([]);
  }, 120000);

  // ARBITER :44106 (arb-askphone2-r3) and MAIN-RULING r175: Regenerate (ChatView.tsx:1863) and the card's Retry (:1464, :1474) post a line's
  // OWN words to the edit route. The same words write nothing new: they replay the line as Send again does (:43724), so they are refused
  // where Send again is, with the send notice's words. Changed words stay an edit at the editing device (:43256). An edit's fork writes no
  // send row, so a fork is read by its own origin and by the line it forked from (its sibling with the same words).
  const quiet = () => { for (const name of ["hold", "live", "release", "phone-jobs-env.json"]) rmSync(join(askDir(), name), { force: true }); };
  /** An ordinary line sent with `headers`, its turn finished. */
  const sentLine = async (bot: { id: string; threadId: string }, text: string, headers: Record<string, string>) => {
    quiet();
    expect(await sendLine(bot, text, headers)).toBe(202);
    await idle(bot.id);
    const line = (await messages(bot.threadId)).filter((m) => m.role === "user" && m.text === text).at(-1);
    expect(typeof line?.sendId, "setup: the line has its send id").toBe("string");
    return line;
  };
  /** The edit route as Regenerate posts it: the line's own words, unless `text` says otherwise. */
  const regenerate = (bot: { id: string; threadId: string }, line: any, headers: Record<string, string>, text: string = line.text, sendId = `askphone-regen-${Date.now()}-${++counter}-padding`) =>
    api("POST", `/api/bots/${bot.id}/messages/${line.id}/edit`, { threadId: bot.threadId, text, sendId }, headers);
  /** setup: an accepted edit (Regenerate, or `text` changed) whose turn finished; the fork it made. */
  const forked = async (bot: { id: string; threadId: string }, line: any, headers: Record<string, string>, text?: string) => {
    quiet();
    const pressed = await regenerate(bot, line, headers, text);
    expect(pressed.status, `setup: the edit was accepted ${JSON.stringify(pressed.body)}`).toBe(202);
    await idle(bot.id);
    const fork = (await messages(bot.threadId)).find((m) => m.id === pressed.body.message?.id);
    expect(fork && fork.id !== line.id && (fork.parentId ?? null) === (line.parentId ?? null), "setup: a fork beside the line").toBe(true);
    return fork;
  };
  /** Regenerate with a fresh hold armed: an accepted one starts the turn, so a failed row still ends it and it never holds the next row. */
  const regenerateHeld = async (bot: { id: string; threadId: string }, line: any, headers: Record<string, string>, text?: string) => {
    quiet();
    arm("hold");
    onTestFailed(() => finish(bot));
    const rows = (await messages(bot.threadId)).length, before = turns(bot.threadId).length;
    return { pressed: await regenerate(bot, line, headers, text), rows, before };
  };
  /** The held turn the accepted Regenerate started: its phone-jobs env. */
  const regeneratedEnv = async (bot: { threadId: string }, before: number) => {
    await expect.poll(() => existsSync(join(askDir(), "live")) && turns(bot.threadId).length > before, { timeout: 30000 }).toBe(true);
    return existsSync(join(askDir(), "phone-jobs-env.json")) ? JSON.parse(readFileSync(join(askDir(), "phone-jobs-env.json"), "utf8")) as Record<string, string> : null;
  };
  /** A refused Regenerate at the desktop: 409 with the send notice's words, no new row, no turn, no phone tool offered, nothing on phone B. */
  const regenerateRefused = async (bot: { id: string; threadId: string }, line: any) => {
    const { pressed, rows, before } = await regenerateHeld(bot, line, desktop);
    // the behaviour: refused, nothing forked, nothing run
    expect(pressed.status, JSON.stringify(pressed.body)).toBe(409);
    expect(pressed.body.code).toBe("resend_unavailable");
    expect(pressed.body.error).toBe(SEND_NOTICE_ENGLISH.refused);
    await new Promise((resolve) => setTimeout(resolve, 3000));
    expect((await messages(bot.threadId)).length, "no new row").toBe(rows);
    expect(turns(bot.threadId).length, "nothing ran").toBe(before);
    expect(existsSync(join(askDir(), "phone-jobs-env.json")), "no phone tool offered").toBe(false);
    expect(await jobsOn(PHONE_B, bot.id)).toEqual([]);
    quiet();
  };
  /** An accepted Regenerate: 202, and the held turn's phone call lands on `on`. */
  const regenerateRuns = async (bot: { id: string; threadId: string }, line: any, headers: Record<string, string>, on: string, text?: string) => {
    const { pressed, before } = await regenerateHeld(bot, line, headers, text);
    expect(pressed.status, JSON.stringify(pressed.body)).toBe(202);
    expect(await callLandsOn(bot, await regeneratedEnv(bot, before))).toEqual([on]);
  };
  it("RGN-E1 Regenerate at the desktop of a line sent from phone A: refused, nothing sent, nothing on phone B", async () => {
    const bot = await createBot("RGN-E1 phone A line at the desktop");
    await noLimits(bot);
    await regenerateRefused(bot, await sentLine(bot, "check my phone's calendar", phoneDoor(PHONE_A)));
  }, 180000);
  it("RGN-E2 Regenerate at the desktop of a line sent from phone A, after a restart: refused, nothing sent, nothing on phone B", async () => {
    const bot = await createBot("RGN-E2 phone A line after a restart");
    await noLimits(bot);
    const line = await sentLine(bot, "check my phone's calendar", phoneDoor(PHONE_A));
    await restartClean();
    await regenerateRefused(bot, line);
  }, 180000);
  it("RGN-E3 Regenerate at the desktop of an answer typed in parts (phone A, then the desktop): refused, nothing sent, nothing on phone B", async () => {
    const bot = await createBot("RGN-E3 mixed answer at the desktop");
    await noLimits(bot);
    rmSync(join(askDir(), "agents-env.json"), { force: true });
    await holdTurn(bot, "ask me which day first", desktop);
    const agents = JSON.parse(readFileSync(join(askDir(), "agents-env.json"), "utf8")) as Record<string, string>;
    expect((await api("POST", "/api/internal/ask-user", { questions: TWO.map(({ question, options }) => ({ question, options })) }, { authorization: `Bearer ${agents.MURAGE_COMMS_TOKEN}` })).status).toBe(201);
    release();
    await idle(bot.id);
    quiet();
    expect([200, 202]).toContain(await typedParts(bot, [phoneDoor(PHONE_A), desktop]));
    await idle(bot.id);
    const line = (await messages(bot.threadId)).filter((m) => m.role === "user" && String(m.text).includes("Morning")).at(-1);
    expect(typeof line?.sendId, "setup: the answer's line has its send id").toBe("string");
    await regenerateRefused(bot, line);
  }, 180000);
  for (const restart of [false, true]) {
    it(`${restart ? "RGN-E6" : "RGN-E5"} Regenerate at the desktop of the fork phone A's own Regenerate made${restart ? ", after a restart" : ""}: refused, nothing sent, nothing on phone B`, async () => {
      const bot = await createBot(`${restart ? "RGN-E6" : "RGN-E5"} fork of a phone A line`);
      await noLimits(bot);
      const line = await sentLine(bot, "check my phone's calendar", phoneDoor(PHONE_A));
      const fork = await forked(bot, line, phoneDoor(PHONE_A));
      if (restart) await restartClean();
      await regenerateRefused(bot, fork);
    }, 180000);
  }
  it("RGN-G1 guard: Regenerate at the desktop of a desktop line runs on the registry's pick (phone B)", async () => {
    const bot = await createBot("RGN-G1 desktop line at the desktop");
    await noLimits(bot);
    await regenerateRuns(bot, await sentLine(bot, "check my phone's calendar", desktop), desktop, PHONE_B);
  }, 180000);
  // MAIN-RULING :44190 control: an eligible edit (a desktop line's own words, at the desktop) on a busy thread keeps the normal busy answer,
  // forks nothing, and is never sent again by itself once the thread frees (edits get no automatic busy resend)
  it("RGN-GB guard: Regenerate at the desktop of a desktop line while the thread is busy: the normal busy answer, nothing forked or resent", async () => {
    const bot = await createBot("RGN-GB busy edit");
    await noLimits(bot);
    const line = await sentLine(bot, "check my phone's calendar", desktop);
    await holdTurn(bot, "keep this thread busy", desktop);
    onTestFailed(() => finish(bot));
    const before = turns(bot.threadId).length;
    const pressed = await regenerate(bot, line, desktop);
    expect(pressed.status, JSON.stringify(pressed.body)).toBe(409);
    expect(pressed.body.error).toBe("the bot is working: stop it before editing");
    release();
    await idle(bot.id);
    await new Promise((resolve) => setTimeout(resolve, 3000));
    expect((await messages(bot.threadId)).filter((m) => m.role === "user" && m.text === line.text).length, "nothing forked").toBe(1);
    expect(turns(bot.threadId).length, "nothing resent").toBe(before);
    quiet();
  }, 180000);
  // Opus r6 review: an ordinary owner send made with noSteer (Help Ask, src/components/help/HelpAsk.tsx) is stored isolated, as a resume or
  // failover copy is, but is no copy: its Regenerate at the desktop runs as any desktop line's does
  it("RGN-GN guard: Regenerate at the desktop of a desktop line sent with noSteer (as Help Ask sends): runs on the registry's pick (phone B)", async () => {
    const bot = await createBot("RGN-GN noSteer desktop line");
    await noLimits(bot);
    quiet();
    expect((await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "check my phone's calendar", sendId: `askphone-${Date.now()}-${++counter}-padding`, noSteer: true }, desktop)).status).toBe(202);
    await idle(bot.id);
    const line = (await messages(bot.threadId)).filter((m) => m.role === "user" && m.text === "check my phone's calendar").at(-1);
    expect(typeof line?.sendId, "setup: the line has its send id").toBe("string");
    await regenerateRuns(bot, line, desktop, PHONE_B);
  }, 180000);
  it("RGN-G2 guard: Regenerate from phone A of a line sent from phone A, same run, runs on phone A", async () => {
    const bot = await createBot("RGN-G2 phone A line from phone A");
    await noLimits(bot);
    await regenerateRuns(bot, await sentLine(bot, "check my phone's calendar", phoneDoor(PHONE_A)), phoneDoor(PHONE_A), PHONE_A);
  }, 180000);
  it("RGN-G3 guard: a CHANGED edit at the desktop of a line sent from phone A runs on the registry's pick (phone B)", async () => {
    const bot = await createBot("RGN-G3 changed words at the desktop");
    await noLimits(bot);
    await regenerateRuns(bot, await sentLine(bot, "check my phone's calendar", phoneDoor(PHONE_A)), desktop, PHONE_B, "check my phone's calendar for today");
  }, 180000);
  it("RGN-G4 guard: a retry of an accepted Regenerate (same sendId), after a restart, answers that edit and runs nothing new", async () => {
    const bot = await createBot("RGN-G4 retry of an accepted edit");
    await noLimits(bot);
    const line = await sentLine(bot, "check my phone's calendar", phoneDoor(PHONE_A));
    const sendId = `askphone-regen-retry-${Date.now()}-${++counter}-padding`;
    const first = await regenerate(bot, line, phoneDoor(PHONE_A), line.text, sendId);
    expect(first.status, "setup: the edit was accepted").toBe(202);
    await idle(bot.id);
    // phone A is no longer known to this run, so a fresh Regenerate from it would be refused; its retry is not a fresh one
    await restartClean();
    const before = turns(bot.threadId).length;
    const again = await regenerate(bot, line, phoneDoor(PHONE_A), line.text, sendId);
    expect(again.status, JSON.stringify(again.body)).toBe(202);
    expect(again.body.message?.id).toBe(first.body.message?.id);
    await new Promise((resolve) => setTimeout(resolve, 3000));
    expect(turns(bot.threadId).length, "nothing ran again").toBe(before);
  }, 180000);
  for (const restart of [false, true]) {
    it(`${restart ? "RGN-G7" : "RGN-G5"} guard: Regenerate twice at the desktop of a desktop line${restart ? ", a restart between" : ""}: the second runs on the registry's pick (phone B)`, async () => {
      const bot = await createBot(`${restart ? "RGN-G7" : "RGN-G5"} desktop line twice`);
      await noLimits(bot);
      const fork = await forked(bot, await sentLine(bot, "check my phone's calendar", desktop), desktop);
      if (restart) await restartClean();
      await regenerateRuns(bot, fork, desktop, PHONE_B);
    }, 180000);
  }
  it("RGN-G6 guard: a changed edit at the desktop of a desktop line, then Regenerate of that fork at the desktop: runs on the registry's pick (phone B)", async () => {
    const bot = await createBot("RGN-G6 edit then Regenerate");
    await noLimits(bot);
    const fork = await forked(bot, await sentLine(bot, "check my phone's calendar", desktop), desktop, "check my phone's calendar for today");
    await regenerateRuns(bot, fork, desktop, PHONE_B);
  }, 180000);

  // ARBITER r5 (:44149) clause (c): a line about as old as the 30-day retention of send rows and question records (send-store.ts
  // TERMINAL_RETENTION_MS, records.ts pruneRecords) is refused, row or not, with a one-day margin. The clock is moved by ageing the stored
  // times while the server is down; its restart runs both prunes.
  const DAY = 24 * 60 * 60 * 1000;
  /** setup: with the server down, `line` and the thread's settled question records are `days` older; its send row is `row`: "kept" (as
   *  fresh as it was), "aged" (as old), "created" (made as long ago, touched since, so not pruned) or "gone" (the 5,000-row cap took it).
   *  Then a restart. */
  const agedRestart = async (bot: { id: string; threadId: string }, line: any, days: number, row: "kept" | "aged" | "created" | "gone" | "none") => {
    quiet();
    await fixture.stop();
    const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { timeout: 5000 });
    try {
      const by = Math.round(days * DAY);
      expect(Number(db.prepare("UPDATE messages SET at=at-?, json=json_set(json,'$.at',json_extract(json,'$.at')-?) WHERE thread_id=? AND id=?").run(by, by, bot.threadId, line.id).changes), "setup: the line is aged").toBe(1);
      db.prepare("UPDATE approval_records SET settled_at=settled_at-? WHERE thread_id=? AND settled_at IS NOT NULL").run(by, bot.threadId);
      if (row === "aged") for (const table of ["owner_sends", "send_attempts"]) db.prepare(`UPDATE ${table} SET created_at=created_at-?, updated_at=updated_at-? WHERE thread_id=? AND send_id=?`).run(by, by, bot.threadId, line.sendId);
      if (row === "created") for (const table of ["owner_sends", "send_attempts"]) db.prepare(`UPDATE ${table} SET created_at=created_at-? WHERE thread_id=? AND send_id=?`).run(by, bot.threadId, line.sendId);
      if (row === "gone") expect(Number(db.prepare("DELETE FROM owner_sends WHERE thread_id=? AND send_id=?").run(bot.threadId, line.sendId).changes), "setup: the row is gone").toBe(1);
    } finally { db.close(); }
    await restartClean();
  };
  const sendRows = (bot: { threadId: string }, line: any) => {
    const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true, timeout: 5000 });
    try { return Number((db.prepare("SELECT count(*) AS n FROM owner_sends WHERE thread_id=? AND send_id=?").get(bot.threadId, line.sendId) as { n: number }).n); }
    finally { db.close(); }
  };
  const questionRecords = (bot: { threadId: string }) => {
    const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true, timeout: 5000 });
    try { return Number((db.prepare("SELECT count(*) AS n FROM approval_records WHERE thread_id=? AND why='question'").get(bot.threadId) as { n: number }).n); }
    finally { db.close(); }
  };
  /** setup: the bot's two-question card answered in parts, phone A then the desktop; the answer's line (a desktop line naming no asker). */
  const mixedAnswer = async (bot: { id: string; threadId: string }) => {
    rmSync(join(askDir(), "agents-env.json"), { force: true });
    await holdTurn(bot, "ask me which day first", desktop);
    const agents = JSON.parse(readFileSync(join(askDir(), "agents-env.json"), "utf8")) as Record<string, string>;
    expect((await api("POST", "/api/internal/ask-user", { questions: TWO.map(({ question, options }) => ({ question, options })) }, { authorization: `Bearer ${agents.MURAGE_COMMS_TOKEN}` })).status).toBe(201);
    release();
    await idle(bot.id);
    quiet();
    expect([200, 202]).toContain(await typedParts(bot, [phoneDoor(PHONE_A), desktop]));
    await idle(bot.id);
    const line = (await messages(bot.threadId)).filter((m) => m.role === "user" && String(m.text).includes("Morning")).at(-1);
    expect(typeof line?.sendId, "setup: the answer's line has its send id").toBe("string");
    expect(questionRecords(bot), "setup: its question record").toBeGreaterThan(0);
    return line;
  };
  it("RGN-E7 Regenerate at the desktop of an answer typed in parts (phone A, then the desktop), its question record and send row pruned: refused, nothing on phone B", async () => {
    const bot = await createBot("RGN-E7 mixed answer past the retention");
    await noLimits(bot);
    const line = await mixedAnswer(bot);
    await agedRestart(bot, line, 31, "aged");
    await expect.poll(() => questionRecords(bot) + sendRows(bot, line), { timeout: 20000, message: "setup: record and row pruned" }).toBe(0);
    await regenerateRefused(bot, line);
  }, 240000);
  it("RGN-E8 Regenerate at the desktop of an answer typed in parts (phone A, then the desktop), its question record pruned and its send row kept, after a restart: refused, nothing on phone B", async () => {
    const bot = await createBot("RGN-E8 mixed answer, row outlives record");
    await noLimits(bot);
    const line = await mixedAnswer(bot);
    await agedRestart(bot, line, 31, "kept");
    await expect.poll(() => questionRecords(bot), { timeout: 20000, message: "setup: the record is pruned" }).toBe(0);
    expect(sendRows(bot, line), "setup: the row is kept").toBe(1);
    await regenerateRefused(bot, line);
  }, 240000);
  // Astra r6 pass 2 High: a split typed answer's refused chip outlives its question record (pruned 30 days after it settled; a refused send
  // row, or one touched since, is not), so 31 days on, after a restart, its Send again at the desktop must still be refused, on its chip and its receipt
  // (ARBITER :44149 (c) at the Send again doors). Guard G-sxo: a plain desktop line's chip 28 days on keeps its Send again and phone tools.
  for (const door of ["chip", "receipt"] as const) {
    it(`R5sxo${door === "receipt" ? "r" : ""} Send again at the desktop on the ${door} of a split typed answer (phone B, then the desktop), its question record pruned 31 days on, after a restart: refused, nothing sent`, async () => {
      const bot = await createBot(`R5sxo ${door} of a split answer past the retention`);
      await noLimits(bot);
      const { line, before } = await refusedSplitAnswer(bot, "refuses");
      await resendableReceipt(bot, line);
      await agedRestart(bot, line, 31, "created");
      await expect.poll(() => questionRecords(bot), { timeout: 20000, message: "setup: the record is pruned" }).toBe(0);
      expect(sendRows(bot, line), "setup: the row is kept").toBe(1);
      arm("hold");
      onTestFailed(() => finish(bot));
      const pressed = door === "chip"
        ? await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "Morning", sendId: line.sendId, resend: true, actionId: `askphone-chip-${++counter}` }, desktop)
        : await pressReceipt(bot, line);
      // the behaviour: refused before acceptance, nothing sent
      expect(pressed.status, `${JSON.stringify(pressed.body)} line=${JSON.stringify(line.text)}`).toBe(409);
      expect(pressed.body.code).toBe(door === "chip" ? "resend_unavailable" : "stale_action");
      await nothingSent(bot, before);
    }, 240000);
  }
  it("G-sxo guard: Send again at the desktop on the chip of a plain desktop line 28 days on, after a restart: taken, phone tools kept", async () => {
    const bot = await createBot("G-sxo chip of a 28-day desktop line");
    await noLimits(bot);
    const { line, before } = await refusedSplitAnswer(bot, "refuses", desktop);
    await resendableReceipt(bot, line);
    await agedRestart(bot, line, 28, "created");
    expect(sendRows(bot, line), "setup: the row is kept").toBe(1);
    arm("hold");
    onTestFailed(() => finish(bot));
    const pressed = await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: line.text, sendId: line.sendId, resend: true, actionId: `askphone-chip-${++counter}` }, desktop);
    expect(pressed.status, JSON.stringify(pressed.body)).toBe(202);
    const ran = await copyTurn(bot, before);
    // the behaviour: the copy's turn keeps the registry's pick and its phone tools
    expect(ran.phoneJobs?.tools ?? "").toContain("phone_calendar_read");
    await finish(bot);
  }, 240000);
  // ARBITER r5 clause (d): a desktop fork an older build made of a phone-A line (same words, same parent, no send row) is refused by its
  // sibling, the phone-A line it forked from. The fork's origin is set to the desktop while the server is down, as that build stored it.
  it("RGN-E10 Regenerate at the desktop of a desktop fork an older build made of a phone A line, after a restart: refused by its sibling, nothing on phone B", async () => {
    const bot = await createBot("RGN-E10 older desktop fork");
    await noLimits(bot);
    const line = await sentLine(bot, "check my phone's calendar", phoneDoor(PHONE_A));
    const fork = await forked(bot, line, phoneDoor(PHONE_A));
    quiet();
    await fixture.stop();
    const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { timeout: 5000 });
    try { expect(Number(db.prepare("UPDATE messages SET json=json_set(json,'$.origin','desktop') WHERE thread_id=? AND id=?").run(bot.threadId, fork.id).changes), "setup: a desktop fork").toBe(1); }
    finally { db.close(); }
    await restartClean();
    expect((await messages(bot.threadId)).find((m) => m.id === fork.id)?.origin, "setup: the fork reads as a desktop line").toBe("desktop");
    await regenerateRefused(bot, fork);
  }, 240000);
  // Astra r24 (clause (d)): the phone-A line the older desktop fork was made from sits behind more than 1,000 newer rows (store.ts
  // RECENT_SEND_ROWS): its sibling is still found. The newer rows are written while the server is down, as a long chat would hold them.
  it("RGN-E11 Regenerate at the desktop of an older build's desktop fork of a phone A line 1,200 rows back, after a restart: refused by its sibling", async () => {
    const bot = await createBot("RGN-E11 older desktop fork, long chat");
    await noLimits(bot);
    const line = await sentLine(bot, "check my phone's calendar", phoneDoor(PHONE_A));
    const fork = await forked(bot, line, phoneDoor(PHONE_A));
    quiet();
    await fixture.stop();
    const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { timeout: 5000 });
    try {
      expect(Number(db.prepare("UPDATE messages SET json=json_set(json,'$.origin','desktop') WHERE thread_id=? AND id=?").run(bot.threadId, fork.id).changes), "setup: a desktop fork").toBe(1);
      // the fork moves to the newest end, behind 1,200 newer bot rows of another branch
      const cols = (db.prepare("PRAGMA table_info(messages)").all() as Array<{ name: string }>).map((c) => c.name).filter((c) => c !== "rowid");
      const pick = (c: string, i: number) => c === "id" ? `'filler-${i}-' || id` : c === "role" ? "'bot'" : c === "text" ? "'filler'" : c === "json"
        ? `json_set(json,'$.id','filler-${i}-' || id,'$.role','bot','$.text','filler','$.parentId','filler-parent','$.origin',NULL,'$.sendId',NULL)` : c === "seq" ? `seq + ${i}` : c;
      for (let i = 1; i <= 1200; i++) db.prepare(`INSERT INTO messages (${cols.join(",")}) SELECT ${cols.map((c) => pick(c, i)).join(",")} FROM messages WHERE thread_id=? AND id=?`).run(bot.threadId, line.id);
    } finally { db.close(); }
    await restartClean();
    await regenerateRefused(bot, fork);
  }, 240000);
  it("RGN-G8 guard: Regenerate at the desktop of a desktop fork a day old (no send row), after a restart: runs on the registry's pick (phone B)", async () => {
    const bot = await createBot("RGN-G8 day-old desktop fork");
    await noLimits(bot);
    const fork = await forked(bot, await sentLine(bot, "check my phone's calendar", desktop), desktop);
    await agedRestart(bot, fork, 1.25, "none");
    await regenerateRuns(bot, fork, desktop, PHONE_B);
  }, 240000);
  it("RGN-G9 guard: Regenerate at the desktop of a desktop line 28 days old whose send row the 5,000-row cap took, after a restart: runs on the registry's pick (phone B)", async () => {
    const bot = await createBot("RGN-G9 28-day desktop line");
    await noLimits(bot);
    const line = await sentLine(bot, "check my phone's calendar", desktop);
    await agedRestart(bot, line, 28, "gone");
    await regenerateRuns(bot, line, desktop, PHONE_B);
  }, 240000);

  // Last: phone A's switch-off bars it for the rest of the file. A turn started from phone A, which switches phone tools off mid-turn:
  // the turn's phone call is refused, never run on phone B.
  it("phone A switches phone tools off during its turn: the turn's phone call is refused, not run on phone B", async () => {
    const bot = await createBot("A switched off");
    const { env } = await holdTurn(bot, "check my phone's calendar", phoneDoor(PHONE_A));
    expect(env?.MURAGE_PHONE_TOOLS).toContain("phone_calendar_read");
    expect((await api("DELETE", "/api/phones/self", undefined, jobsEnv(PHONE_A))).status).toBe(200);
    let answered: any;
    const call = api("POST", "/api/internal/device/call", CAL, { authorization: `Bearer ${env!.MURAGE_CONTROL_TOKEN}` }).then((r) => { answered = r; });
    try {
      // whichever comes first: the call's answer, or a job offered to phone B
      await expect.poll(async () => answered !== undefined || (await jobsOn(PHONE_B, bot.id)).length > 0, { timeout: 30000 }).toBe(true);
      expect(await jobsOn(PHONE_B, bot.id)).toEqual([]);
      expect(answered.body.ok).toBe(false);
    } finally { await finish(bot, call); }
  }, 120000);
});
