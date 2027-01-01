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
import { afterAll, afterEach, beforeAll, expect, vi } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../../scripts/control-murage.ts";
import { removeTempDir } from "./cleanup.ts";
import { raiseLevel } from "./raise-level.ts";

const SERVER_DIR = dirname(fileURLToPath(new URL("../index.ts", import.meta.url)));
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
const phoneDoor = (deviceId: string, cls: "app" | "browser" = "app"): Record<string, string> => ({ "x-test-bare-loopback": "1", "x-murage-companion": "1", "x-murage-companion-token": DOOR, "x-murage-door-token": DOOR, "x-murage-paired-profile": DOOR, "x-murage-send-device": deviceId, "x-murage-send-device-class": cls });
const jobsOn = async (device: string, botId: string, cleanup = false): Promise<any[]> => {
  const { status, body } = await api("GET", "/api/phones/self/jobs?snapshot", undefined, jobsEnv(device));
  // The switch-off cases revoke A or turn off the whole jobs family before cleanup.
  if (cleanup && ((status === 403 && body.error === "revoked") || (status === 404 && body.error === "no such route"))) return [];
  expect(status).toBe(200);
  return body.jobs.filter((job: any) => job.bot?.id === botId);
};
const phones = [PHONE_A, PHONE_B];
const bothPhones = async <T>(read: (device: string) => Promise<T>) => {
  const results = await Promise.allSettled(phones.map(read));
  return results.map((result) => {
    if (result.status === "rejected") throw result.reason;
    return result.value;
  });
};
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
  expect((await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text, sendId: `askphone-${Date.now()}-${nextSendNumber()}-padding` }, headers)).status).toBe(202);
  await expect.poll(() => existsSync(join(askDir(), "live")) && turns(bot.threadId).length > before, { timeout: 30000 }).toBe(true);
  const env = existsSync(join(askDir(), "phone-jobs-env.json")) ? JSON.parse(readFileSync(join(askDir(), "phone-jobs-env.json"), "utf8")) as Record<string, string> : null;
  return { env, turn: turns(bot.threadId).at(-1) };
};
const CAL = { tool: "phone_calendar_read", args: { start: "2026-10-26T09:00:00Z", end: "2026-10-26T17:00:00Z" } };
type Admission = { botId: string; deviceId: string; operationId: string };
const admissions = () => readFileSync(join(askDir(), "jobs.jsonl"), "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as Admission);
const seen: Admission[] = [];
/** Account for every admission, even a second or short-lived job between reads or across a restart. */
export function registerAskingDeviceFixture() {
  registerPhoneFixture();
  let checked = 0;
  afterEach(() => {
    const jobs = admissions();
    const current = jobs.slice(checked);
    checked = jobs.length;
    expect(current).toEqual(seen.splice(0));
  });
}

/** Wait for the server to queue a job or finish the call, then check both real phone responses. */
const offeredTo = async (botId: string, answered = () => false): Promise<string[]> => {
  await expect.poll(() => answered() || admissions().some((job) => job.botId === botId), { timeout: 30000 }).toBe(true);
  const jobs = await bothPhones((device) => jobsOn(device, botId));
  return phones.filter((deviceId, i) => {
    if (!jobs[i].length) return false;
    seen.push({ botId, deviceId, operationId: jobs[i][0].operationId });
    return true;
  });
};

/** A failed read must not strand the other phone's offer or the held turn. */
const finish = async (bot: { id: string }, call?: Promise<unknown>) => {
  try {
    await bothPhones(async (device) => {
      const decline = async (job: { operationId: string; offerId: string }) => {
        const declined = await api("POST", `/api/phones/self/jobs/${job.operationId}/decline`, { offerId: job.offerId }, jobsEnv(device));
        expect(declined.status).toBe(200);
      };
      let jobs;
      try { jobs = await jobsOn(device, bot.id, true); }
      catch (error) {
        // The call can hold the turn open. Recover the offer by its recorded operation before surfacing the failed poll.
        for (const job of admissions()) {
          if (job.botId !== bot.id || job.deviceId !== device) continue;
          const res = await api("GET", `/api/phones/self/jobs/${job.operationId}`, undefined, jobsEnv(device));
          expect(res.status).toBe(200);
          if (res.body.jobs) await decline(res.body.jobs[0]);
        }
        throw error;
      }
      for (const job of jobs) await decline(job);
    });
  } finally {
    release();
    try { await call; } finally { await idle(bot.id); }
  }
};

export function registerPhoneFixture(options?: { withoutPhones?: boolean; instrumentationSource?: string; extraSetup?: string }) {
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
const __recover=SendStore.prototype.recover;SendStore.prototype.recover=function(...given){if(__fs.existsSync(__dir+'throw-recover'))throw new Error('test: send recovery fails');return __recover.apply(this,given);};}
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
      // PHONESHARED-1028 rows 12, 18: no real event takes a chat out of the owner's private chats while a request waits, and nobody waits 120 s in
      // a test. A chat named in 'not-private' reads as not private; 'late-clock' holds the milliseconds the phone requests' clock runs ahead
      // (no timer fires early: a late timer). Both replacements do nothing on a build without the function.
      // PhoneJobs.poll picks a ready offer before checking abort. Only our snapshot reads skip installing an empty waiter.
      const phoneIndex = (source) => source
        .replace("signal: gone.signal", 'signal: url.searchParams.has("snapshot") ? AbortSignal.abort() : gone.signal')
        .replace(/function ownerPhoneThread\\([^)]*\\)[^{]*\\{/, (head) => head+" { const __fs=process.getBuiltinModule('node:fs'),__f=process.env.MURAGE_DATA_DIR+'/ask/not-private'; if(__fs.existsSync(__f)&&__fs.readFileSync(__f,'utf8')===threadId) return false; }")
        .replace(/now: \\(\\) => Date\\.now\\(\\),(\\s*setTimer: \\(ms, fn\\))/, (whole, rest) => "now: () => { const __fs=process.getBuiltinModule('node:fs'),__f=process.env.MURAGE_DATA_DIR+'/ask/late-clock'; return Date.now()+(__fs.existsSync(__f)?Number(__fs.readFileSync(__f,'utf8')):0); },"+rest);
      registerHooks({ load(url, context, nextLoad) { const loaded=nextLoad(url, context);
        if (url.endsWith('/server/index.ts')) return { ...loaded, source: phoneIndex(String(loaded.source)) };
        if (url.endsWith('/server/send-store.ts')) return { ...loaded, source: String(loaded.source)+holdCopy };
        if (url.endsWith('/server/conversation-deletion.ts')) return { ...loaded, source: String(loaded.source)+holdForget };
        return url.endsWith('/server/ask-turn-device.ts') ? { ...loaded, source: String(loaded.source)+evictSends } : loaded; } });
      const fs=await import('node:fs');const path=await import('node:path');
      const dataDir=process.env.MURAGE_DATA_DIR;
      const askDir=path.join(dataDir,'ask');fs.mkdirSync(askDir,{recursive:true});
      const { PhoneJobs } = await import(${JSON.stringify(pathToFileURL(join(SERVER_DIR, "phones", "jobs.ts")).href)});
      const request = PhoneJobs.prototype.request;
      const log = path.join(askDir, 'jobs.jsonl');
      fs.appendFileSync(log, '');
      PhoneJobs.prototype.request = function(input) {
        const job = request.call(this, input);
        fs.appendFileSync(log, JSON.stringify({ botId: input.authority.botId, deviceId: input.deviceId, operationId: job.operationId }) + '\\n');
        return job;
      };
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
      ${options?.instrumentationSource ?? ""}
      fs.writeFileSync(file,JSON.stringify(cfg));
      ${options?.extraSetup ?? ""}
    ` });
    mkdirSync(askDir(), { recursive: true });
    const proof = await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string };
    setDesktopSecret(proof.secret);
    expect((await api("POST", "/api/memory/action", { action: "configure", mode: "off" })).status).toBe(200);
    expect((await api("PATCH", "/api/config", { features: { phoneTools: true, phoneShareAsk: true } })).status).toBe(200);
    if (options?.withoutPhones) return;
    const valid = JSON.parse(readFileSync(join(SERVER_DIR, "..", "apps", "mobile", "contract", "phone-jobs.json"), "utf8")).registration.valid;
    expect((await api("PUT", "/api/phones/self", { ...valid, name: "Phone A" }, jobsEnv(PHONE_A))).status).toBe(200);
    // Retry a same-tick registration until the registry lists B first.
    await vi.waitFor(async () => {
      expect((await api("PUT", "/api/phones/self", { ...valid, name: "Phone B" }, jobsEnv(PHONE_B))).status).toBe(200);
      expect((await api("GET", "/api/phones")).body.phones[0].deviceId).toBe(PHONE_B);
    });
  }, 90000);
  afterAll(async () => { await fixture?.close(); if (dir) await removeTempDir(dir); });
}
const nextSendNumber = () => ++counter;
const setDesktopSecret = (secret: string) => { desktop = { "x-murage-surface": "desktop", "x-murage-surface-secret": secret }; };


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
    setDesktopSecret(proof.secret);
  };
  /** Restarts the server and reads the turn after `before` whose text has `text`, once it ran. */
  const restartAndRead = async (bot: { threadId: string }, before: number, text: string) => {
    await restartClean();
    await expect.poll(() => turns(bot.threadId).some((turn, i) => i >= before && String(turn.text).includes(text)), { timeout: 60000 }).toBe(true);
    return turns(bot.threadId).slice(before).find((turn) => String(turn.text).includes(text));
  };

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
    const action = { contract: 1, kind: "resend", actionId: `askphone-press-${nextSendNumber()}`, replacementSendId: `askphone-replacement-${Date.now()}-${counter}-padding`, threadId: bot.threadId,
      sendId: line.sendId, attemptId: receipt.attemptId, receiptRevision: receipt.receiptRevision, bindingEpoch: receipt.bindingEpoch, confirmDuplicate: false };
    return api("POST", `/api/bots/${bot.id}/send-actions`, action, headers);
  };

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
    api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text, sendId: `askphone-${Date.now()}-${nextSendNumber()}-padding` }, headers).then((r) => r.status);
  /** The door forwarding a send with no device named: a paired session that cannot name its device (no x-murage-send-device). */
  const unnamedDoor: Record<string, string> = { "x-test-bare-loopback": "1", "x-murage-companion": "1", "x-murage-companion-token": DOOR, "x-murage-door-token": DOOR, "x-murage-paired-profile": DOOR };
  /** The phone call the held turn makes: who was offered the job, or [] when the call was answered with no job on either phone. */
  const callLandsOn = async (bot: { id: string }, env: Record<string, string> | null): Promise<string[]> => {
    // no phone tools: still end the held turn, so its wait never takes the next row's any-turn release
    if (!env?.MURAGE_PHONE_TOOLS?.includes("phone_calendar_read")) { await finish(bot); return []; }
    let answered: any;
    const call = api("POST", "/api/internal/device/call", CAL, { authorization: `Bearer ${env.MURAGE_CONTROL_TOKEN}` }).then((r) => { answered = r; });
    try { return await offeredTo(bot.id, () => answered !== undefined); }
    finally { await finish(bot, call); }
  };
  /** The door's card answer from phone A: the send device (routes.ts sendDeviceHeaders) beside the approval device it already names. */
  const answerDoor = (device: string) => ({ ...phoneDoor(device), "x-murage-approval-device": device, "x-murage-approval-class": "app" });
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

  // ARBITER :44106 (arb-askphone2-r3) and MAIN-RULING r175: Regenerate (ChatView.tsx:1863) and the card's Retry (:1464, :1474) post a line's
  // OWN words to the edit route. The same words write nothing new: they replay the line as Send again does (:43724), so they are refused
  // where Send again is, with the send notice's words. Changed words stay an edit at the editing device (:43256). An edit's fork writes no
  // send row, so a fork is read by its own origin and by the line it forked from (its sibling with the same words).
  const quiet = () => { for (const name of ["hold", "live", "release", "phone-jobs-env.json"]) rmSync(join(askDir(), name), { force: true }); };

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
  const questionRecords = (bot: { threadId: string }) => {
    const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true, timeout: 5000 });
    try { return Number((db.prepare("SELECT count(*) AS n FROM approval_records WHERE thread_id=? AND why='question'").get(bot.threadId) as { n: number }).n); }
    finally { db.close(); }
  };
export { DOOR, PHONE_A, PHONE_B, LAPTOP, PHONE_C, ASKING_LINE, fixture, desktop, askDir, api, jobsEnv, askEnv, phoneDoor, jobsOn, admissions, botState, idle, arm, release, turns, messages, createBot, noLimits, holdTurn, CAL, offeredTo, finish, askTwoHeld, restartClean, restartAndRead, refusedSplitAnswer, nothingSent, copyTurn, resendableReceipt, pressReceipt, heldBy, sendLine, unnamedDoor, callLandsOn, answerDoor, TWO, typedParts, quiet, DAY, agedRestart, questionRecords, nextSendNumber, setDesktopSecret };
