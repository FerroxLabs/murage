// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 1.0.9 phone tools S12 and S14 end to end through the real server with the ask fixture and Fuigo driver. No test seam opens a job or
// registers a phone: the phone registers through PUT /api/phones/self with the door's phone envelope, and jobs are opened by a real owner
// turn whose phone-jobs tool call reaches /api/internal/device/call. Grant-narrowing revokes are read from job outcomes.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { ASKING_LINE, phoneDoor } from "./testing/phone-asking-device-fixture.ts";
import { removeTempDir } from "./testing/cleanup.ts";

const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
const posixOnly = describe.skipIf(process.platform === "win32");
// the suite hands every fixture server this launch secret (testing/setup.ts): it is the door's token and the companion's launch proof here
const DOOR = "c".repeat(64);
const DEVICE = "22222222-2222-4222-8222-222222222222";
let fixture: VerificationServer;
let headers: Record<string, string> = {};
let dir = "";

const askDir = () => join(fixture.info.dataDir, "ask");
const api = async (method: string, path: string, body?: unknown, extra: Record<string, string> | null = headers) => {
  const response = await fetch(`${fixture.info.url}${path}`, { method, headers: { "content-type": "application/json", ...(extra ?? {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await response.text();
  // A retired consuming turn answers fixed plaintext; live phone results remain JSON.
  const parsedBody = text ? response.headers.get("content-type")?.includes("application/json") ? JSON.parse(text) : { error: text } : {};
  return { status: response.status, body: parsedBody as any };
};
const connect = async () => {
  const proof = await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string };
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
};
/** The door's phone envelope (companion/src/phone-door.ts phoneForwardHeaders). */
const envelope = (deviceId: string): Record<string, string> => ({ "x-test-bare-loopback": "1", "x-murage-door-token": DOOR, "x-murage-phone-device": deviceId, "x-murage-phone-scope": "jobs" });
const companion = { "x-test-bare-loopback": "1", "x-murage-companion": "1", "x-murage-companion-token": DOOR };
const phone = (method: string, path: string, body?: unknown, deviceId = DEVICE) => api(method, path, body, envelope(deviceId));
const quiet = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const botState = async (id: string) => (await api("GET", "/api/bots?messages=0")).body.bots.find((bot: any) => bot.id === id);
const idle = async (id: string) => { await expect.poll(async () => (await botState(id))?.busy, { timeout: 30000 }).toBe(false); };
const messages = async (threadId: string) => (await api("GET", `/api/threads/${threadId}/messages?limit=200`)).body.messages as any[];
const arm = (name: string) => writeFileSync(join(askDir(), name), "");
const release = (turnId = "") => writeFileSync(join(askDir(), "release"), turnId);
let counter = 0;
const createBot = async (name: string, grant: Record<string, string>, instanceId: "tools" | "timer" = "tools") => {
  const created = await api("POST", "/api/bots", { name, modelSelection: { instanceId, model: instanceId === "tools" ? "ask-1" : "fake-acp-model" } });
  expect(created.status).toBe(201);
  const bot = created.body.bot as { id: string; threadId: string };
  // Job lifecycle fixtures choose Auto; Ask now correctly waits for an own-write review before opening a job.
  expect((await api("PATCH", `/api/bots/${bot.id}`, { autoApprove: true, computer: "off", phoneApps: grant })).status).toBe(200);
  return bot;
};
/** Starts an owner turn that stays open and returns its device token (the env the engine was handed). */
const holdTurn = async (bot: { id: string; threadId: string }, text: string) => {
  rmSync(join(askDir(), "phone-jobs-env.json"), { force: true });
  rmSync(join(askDir(), "live"), { force: true });
  arm("hold");
  expect((await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text, sendId: `phone-s14-${Date.now()}-${++counter}-padding` })).status).toBe(202);
  await expect.poll(() => existsSync(join(askDir(), "phone-jobs-env.json")) && existsSync(join(askDir(), "live")), { timeout: 30000 }).toBe(true);
  return (JSON.parse(readFileSync(join(askDir(), "phone-jobs-env.json"), "utf8")) as Record<string, string>).MURAGE_CONTROL_TOKEN!;
};
const deviceCall = (token: string, body: unknown) => api("POST", "/api/internal/device/call", body, { authorization: `Bearer ${token}` });
const CAL = { tool: "phone_calendar_read", args: { start: "2026-10-26T09:00:00Z", end: "2026-10-26T17:00:00Z" } };
const REM = { tool: "phone_reminders_read", args: {} };
const state = async (p: Promise<unknown>) => Promise.race([p.then((v) => ({ settled: v })), quiet(400).then(() => "pending" as const)]);
const dumpRows = (threadId: string): any[] => {
  try { return readFileSync(join(askDir(), "dump.jsonl"), "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line)).filter((row) => row.threadId === threadId && !row.steer); } catch { return []; }
};
const admissions = (botId: string) => {
  try { return readFileSync(join(askDir(), "job-admissions.jsonl"), "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line)).filter(row => row.botId === botId); }
  catch { return []; }
};
const waitForAdmissions = async (botId: string, count: number) => {
  await expect.poll(() => admissions(botId).length, { timeout: 30000 }).toBe(count);
};
const offerOf = async (botId: string) => {
  let offer: any;
  await expect.poll(async () => {
    offer = (await phone("GET", "/api/phones/self/jobs")).body.jobs.find((job: any) => job.bot.id === botId);
    return Boolean(offer);
  }, { timeout: 30000 }).toBe(true);
  return offer;
};

posixOnly("phone job routes through the real server (S12, S14)", () => {
  const registration = JSON.parse(readFileSync(join(SERVER_DIR, "..", "apps", "mobile", "contract", "phone-jobs.json"), "utf8")).registration.valid;
  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "murage-phone-jobs-"));
    fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: `
      const fs=await import('node:fs');const path=await import('node:path');
      const dataDir=process.env.MURAGE_DATA_DIR;
      const askDir=path.join(dataDir,'ask');fs.mkdirSync(askDir,{recursive:true});
      // Observe actual request admission and body consumption; never grant or
      // complete an operation on behalf of the product.
      const {PhoneJobs}=await import(${JSON.stringify(pathToFileURL(join(SERVER_DIR, "phones", "jobs.ts")).href)});
      const requestJob=PhoneJobs.prototype.request;
      PhoneJobs.prototype.request=function(input){
        // Exercise first use with a known provider and no saved consent.
        if(input.botName.startsWith('Waiting phone'))input={...input,provider:{id:'openai',name:'OpenAI'}};
        const result=requestJob.call(this,input);
        fs.appendFileSync(path.join(askDir,'job-admissions.jsonl'),JSON.stringify({botId:input.authority.botId,operationId:result.operationId})+'\\n');
        return result;
      };
      const {IncomingMessage}=await import('node:http');
      const emit=IncomingMessage.prototype.emit,seenBodies=new WeakSet();
      IncomingMessage.prototype.emit=function(event,...args){
        if(event==='data'&&this.headers['x-fixture-body-gate']==='phone-late-body'&&this.listenerCount('data')>0&&!seenBodies.has(this)){
          seenBodies.add(this);fs.writeFileSync(path.join(askDir,'device-body-read'),'read');
        }
        return emit.call(this,event,...args);
      };
      const { BUILT_IN_DRIVERS } = await import(${JSON.stringify(pathToFileURL(join(SERVER_DIR, "drivers", "builtIn.ts")).href)});
      const { makeAskDriver } = await import(${JSON.stringify(pathToFileURL(join(SERVER_DIR, "testing", "fake-ask-driver.ts")).href)});
      BUILT_IN_DRIVERS.push(makeAskDriver());
const { PHONE_JOBS_ENGINES } = await import(${JSON.stringify(pathToFileURL(join(SERVER_DIR, "phone-jobs-engines.ts")).href)});
PHONE_JOBS_ENGINES.fakeAsk = { mounts: true, where: 'test fixture' };
      const file=path.join(dataDir,'config.json');const cfg=JSON.parse(fs.readFileSync(file,'utf8'));
      cfg.instances.tools={driver:'fakeAsk',displayName:'Tools',environment:{FAKE_ASK_DIR:askDir,FAKE_ASK_TOOLS:'1'}};
      fs.mkdirSync(path.join(process.env.HOME,'.fuigo'),{recursive:true});
      fs.writeFileSync(path.join(process.env.HOME,'.fuigo','auth.json'),'{}');
      cfg.instances.timer={driver:'fuigoAgent',config:{cli:${JSON.stringify(join(SERVER_DIR, "testing", "fake-acp-cli.ts"))}},
        environment:{FAKE_ACP_MCP_READY:'1',FAKE_ACP_MCP_CONNECT:'1',FAKE_ACP_MCP_READY_AFTER_LIST:'1',
          FAKE_ACP_MCP_TIMELINE:path.join(askDir,'timer.list'),FAKE_ACP_DUMP:path.join(askDir,'timer'),FAKE_ACP_PROMPT_DUMP:path.join(askDir,'timer.prompt')}};
      fs.writeFileSync(file,JSON.stringify(cfg));
    ` });
    mkdirSync(askDir(), { recursive: true });
    await connect();
    // MAIN RULING INT-CONFLICT-DEFAULT: reuse the reviewed phone lifecycle fixture.
    // Keep phone authority independent of optional cold recall; recall retains its own gates.
    expect((await api("POST", "/api/memory/action", { action: "configure", mode: "off" })).status).toBe(200);
    expect((await api("PATCH", "/api/config", { features: { phoneTools: true } })).status).toBe(200);
    expect((await phone("PUT", "/api/phones/self", registration)).status).toBe(200);
  }, 90000);
  afterAll(async () => { await fixture?.close(); if (dir) await removeTempDir(dir); });

  it.each([
    { from: "computer", jobs: true },
    { from: "paired phone", jobs: true },
    { from: "computer without a paired phone", jobs: false, unpaired: true },
    { from: "computer with bot phone access off", jobs: false, off: true },
    { from: "guest", jobs: false },
  ])("Fuigo first timer request from $from", async ({ from, jobs, unpaired, off }) => {
    const bot = await createBot("Timer", off ? {} : { alarms: "set" }, "timer");
    const text = "Set a 1-minute timer on my phone";
    // A guest has only the door proof. The companion launch proof would make this an owner send.
    const sender = from === "guest" ? { "x-murage-door-token": DOOR } : from === "paired phone" ? phoneDoor(DEVICE) : headers;
    const prompt = join(askDir(), "timer.prompt");
    const mounts = join(askDir(), "timer.mcp.json");
    const timeline = join(askDir(), "timer.list");
    for (const file of [prompt, mounts, timeline]) rmSync(file, { force: true });
    if (unpaired) expect((await phone("DELETE", "/api/phones/self")).status).toBe(200);
    try {
      expect((await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text }, sender)).status).toBe(202);
      await expect.poll(() => existsSync(prompt), { timeout: 30000 }).toBe(true);
      await idle(bot.id);
      const servers = JSON.parse(readFileSync(mounts, "utf8")).map((server: { name: string }) => server.name);
      const shown: string = JSON.parse(readFileSync(prompt, "utf8")).map((block: { text?: string }) => block.text).join("\n");
      expect(shown).toContain(text);
      expect(servers.includes("phoneJobs")).toBe(jobs);
      if (jobs) {
        // The only grant is alarms.set, which lists phone_alarm_set and phone_timer_set.
        const listed = readFileSync(timeline, "utf8").trim().split("\n").map(line => JSON.parse(line));
        expect(listed).toContainEqual(expect.objectContaining({ event: "listed", name: "phoneJobs", tools: 2 }));
      }
      expect(shown.includes("use the phone tools listed for you")).toBe(jobs);
      expect(shown.includes("phoneJobs")).toBe(jobs);
      expect(shown.includes(ASKING_LINE)).toBe(from === "paired phone");
      expect(shown.includes("No phone is set up for phone tools")).toBe(unpaired === true);
      expect(servers.includes("phone")).toBe(from !== "guest");
      expect.soft(/Not available in this turn:.*the owner's phone/.test(shown)).toBe(false);
      if (from === "guest") {
        // The only phone references on dd1b97fe39 were the generic reading advice and the question itself.
        expect(shown.replace("Keep it short enough to read on a phone.", "").replace(text, "")).not.toMatch(/phone/i);
      } else {
        expect(shown.includes('Call use_tool with tool_name "phone__status" before the first action.')).toBe(true);
      }
    } finally {
      if (unpaired) {
        expect((await api("POST", "/api/phones/minted", { deviceId: DEVICE }, companion)).status).toBe(200);
        expect((await phone("PUT", "/api/phones/self", registration)).status).toBe(200);
      }
    }
  }, 60000);

  it("GET /api/phones/offered carries flag: true only while features.phoneTools is on (the Cloud card reads it)", async () => {
    const ask = () => api("GET", "/api/phones/offered", undefined, companion);
    const on = await ask();
    expect(on.status).toBe(200);
    expect(on.body.flag).toBe(true);
    // share and ask has its own flag (phoneShareAsk): phoneTools alone never turns it on
    expect(on.body.shareAsk).toBe(false);
    expect((await api("PATCH", "/api/config", { features: { phoneTools: false } })).status).toBe(200);
    try {
      const off = await ask();
      expect(off.body).toEqual({ offered: false, flag: false, shareAsk: false, shareAskFlag: false, blocked: null });
    } finally {
      expect((await api("PATCH", "/api/config", { features: { phoneTools: true } })).status).toBe(200);
    }
    expect((await ask()).body.flag).toBe(true);
  });

  it("every phone route refuses the desktop secret, the companion's launch proof, a bare door token and a scope without a device", async () => {
    const routes: Array<[string, string]> = [
      ["PUT", "/api/phones/self"], ["GET", "/api/phones/self/jobs"], ["GET", "/api/phones/self/jobs/00000000-0000-4000-8000-000000000001"],
      ["POST", "/api/phones/self/jobs/00000000-0000-4000-8000-000000000001/lease"], ["POST", "/api/phones/self/foreground"], ["DELETE", "/api/phones/self"],
    ];
    const callers: Array<[string, Record<string, string>]> = [
      ["desktop secret", headers], ["companion proof", companion],
      ["bare door token", { "x-test-bare-loopback": "1", "x-murage-door-token": DOOR }],
      ["scope without device", { "x-test-bare-loopback": "1", "x-murage-door-token": DOOR, "x-murage-phone-scope": "jobs" }],
      ["wrong scope", { "x-test-bare-loopback": "1", "x-murage-door-token": DOOR, "x-murage-phone-device": DEVICE, "x-murage-phone-scope": "owner-phone" }],
    ];
    for (const [who, extra] of callers) for (const [method, path] of routes) {
      const res = await api(method, path, method === "GET" ? undefined : {}, extra);
      expect(res.status, `${who} ${method} ${path}`).toBe(403);
    }
    expect((await phone("GET", "/api/phones/self/jobs/00000000-0000-4000-8000-000000000001")).body).toEqual({ handled: true, reason: "unknown" });
    // the companion routes take the launch proof only; the desktop lists
    // (a caller that proved nothing gets the plain 404 a companion route gives, the companion on a desktop route the 403)
    expect([403, 404]).toContain((await api("POST", "/api/phones/revoke", { deviceId: DEVICE, reason: "removed" }, envelope(DEVICE))).status);
    expect((await api("GET", "/api/phones", undefined, companion)).status).toBe(403);
    expect(((await api("GET", "/api/phones")).body.phones as any[]).map((p) => p.deviceId)).toContain(DEVICE);
  }, 60000);

  it.each(["cancel", "lease", "together", "revoke"] as const)("desktop calendar with a new provider needs native review, %s", async order => {
    const bot = await createBot("Waiting phone " + order, { calendar: "change" });
    const token = await holdTurn(bot, "move the meeting");
    const args = { id: "event-2", title: "Planning", location: "Room 3" };
    const decisions = async () => (await api("GET", "/api/inbox?view=decisions")).body.decisions;
    const before = await decisions();
    const call = deviceCall(token, order === "revoke" ? CAL : { tool: "phone_calendar_change", args });
    try {
      await waitForAdmissions(bot.id, 1);
      const requestId = admissions(bot.id)[0].operationId;
      const path = "/api/phones/self/jobs/" + requestId;
      const answer = (body: unknown) => api("POST", "/api/threads/" + bot.threadId + "/respond", body);
      const action = order === "revoke" ? "calendar.read" : "calendar.change";
      const card = async () => (await messages(bot.threadId)).find(m => m.card?.tool === action);
      const row = await card();
      expect(await decisions()).toBe(before + 1);
      const requestHandle = "p." + row.id;
      const waiting = "You'll get a request on your phone; open Murage there to allow it.";
      expect.soft(row.card).toMatchObject({ held: waiting, options: ["Cancel"], requestHandle });
      const attention = (await api("GET", "/api/desktop/attention/card?threadId=" + bot.threadId + "&messageId=" + row.id)).body;
      expect.soft(Object.values(attention.outsideOk).some(Boolean)).toBe(false);
      const { digest, approvalId, requestRef, actionHash } = attention;
      const attempts = [{ requestId, behavior: "allow", outside: { surface: "flyout", digest }, approvalId, requestRef, actionHash },
        { requestHandle, action: "allow" }, { requestId, behavior: "allow" }];
      for (const body of attempts) expect.soft((await answer(body)).body.error).toBe(waiting);
      expect((await card()).card.answered).toBeUndefined();
      const offer = (await phone("GET", path)).body.jobs[0];
      expect(offer).toMatchObject({ action, args: order === "revoke" ? CAL.args : args, provider: { id: "openai" } });
      expect.soft(offer).not.toHaveProperty("permission");
      if (order === "revoke") {
        expect((await api("PATCH", "/api/bots/" + bot.id, { phoneApps: {} })).status).toBe(200);
        expect((await call).body.ok).toBe(false);
        for (const result of await Promise.all(attempts.map(answer))) expect(result).toMatchObject({ status: 503,
          body: { code: "delivery_failed_terminal", error: "This phone request expired. Ask the bot again.", outcome: "unavailable" } });
        expect((await card()).card).toMatchObject({ answered: "unavailable", dismissed: true });
        return;
      }
      const cancel = () => answer({ requestHandle, action: "deny" });
      const allow = () => phone("POST", path + "/lease", { offerId: offer.offerId });
      let stop, take;
      if (order === "cancel") { stop = await cancel(); take = await allow(); }
      else if (order === "lease") { take = await allow(); stop = await cancel(); }
      else [stop, take] = await Promise.all([cancel(), allow()]);
      if (order !== "together") expect.soft(take.body.active).toBe(order === "lease");
      if (take.body.active) {
        expect.soft(stop.body.error).toMatch(/may have run/i);
        expect((await phone("POST", path + "/result", { leaseToken: take.body.leaseToken, ok: true, result: { id: args.id } })).status).toBe(200);
      } else {
        expect(stop.body.outcome).toBe("rejected");
        expect((await allow()).body.active).toBe(false);
      }
      expect((await call).body.ok).toBe(take.body.active);
      expect((await card()).card.answered).toBe(take.body.active ? "Allowed" : "Denied");
    } finally { release(); await idle(bot.id); await call; expect(await decisions()).toBe(before); }
  }, 60000);

  it("narrowing a grant ends only that bot's jobs for the dropped capability: leased as may have run, queued as did not run", async () => {
    const bot = await createBot("Jobs narrow", { calendar: "read", reminders: "read" });
    const bystander = await createBot("Jobs bystander", { calendar: "read" });
    const tokenA = await holdTurn(bot, "turn for the narrowed bot");
    const tokenB = await holdTurn(bystander, "turn for the bystander");
    // the first calendar job is the head job: the phone takes it and leases it, so every later job waits behind it
    const leased = deviceCall(tokenA, CAL);
    const head = await offerOf(bot.id);
    expect(head.action).toBe("calendar.read");
    expect((await phone("POST", `/api/phones/self/jobs/${head.operationId}/lease`, { offerId: head.offerId })).body.active).toBe(true);
    const queuedCalendar = deviceCall(tokenA, CAL);
    const queuedReminders = deviceCall(tokenA, REM);
    const bystanderCalendar = deviceCall(tokenB, CAL);
    await waitForAdmissions(bot.id, 3);
    await waitForAdmissions(bystander.id, 1);
    // narrowing: calendar goes, reminders stays
    expect((await api("PATCH", `/api/bots/${bot.id}`, { phoneApps: { reminders: "read" } })).status).toBe(200);
    expect((await leased).body).toMatchObject({ ok: false, code: "timeout" }); // may have run
    expect((await queuedCalendar).body).toMatchObject({ ok: false, code: "denied" }); // did not run
    expect(await state(queuedReminders)).toBe("pending");
    expect(await state(bystanderCalendar)).toBe("pending");
    // widening or re-sending the same grant revokes nothing; dropping the last capability ends the rest; the bystander's job is left alone
    expect((await api("PATCH", `/api/bots/${bot.id}`, { phoneApps: { reminders: "read" } })).status).toBe(200);
    expect(await state(queuedReminders)).toBe("pending"); // re-sending the grant revoked nothing
    expect((await api("PATCH", `/api/bots/${bot.id}`, { phoneApps: {} })).status).toBe(200);
    expect((await queuedReminders).body).toMatchObject({ ok: false, code: "denied" });
    expect(await state(bystanderCalendar)).toBe("pending");
    // Finish this fixture's unrelated job by its own grant revoke instead of
    // waiting for the production request deadline to expire.
    expect((await api("PATCH", `/api/bots/${bystander.id}`, { phoneApps: {} })).status).toBe(200);
    expect((await bystanderCalendar).body).toMatchObject({ ok: false, code: "denied" });
    release(dumpRows(bot.threadId).at(-1).turnId); await idle(bot.id);
    release(dumpRows(bystander.threadId).at(-1).turnId); await idle(bystander.id);
    expect((await bystanderCalendar).status).toBeGreaterThan(0);
  }, 180000);

  it("a job completes through the real routes: poll, lease, result; the thread gets one activity row that names the action and the phone, never the contents", async () => {
    const bot = await createBot("Jobs complete", { calendar: "read" });
    const token = await holdTurn(bot, "turn that reads the calendar");
    const call = deviceCall(token, CAL);
    const offer = await offerOf(bot.id);
    expect(offer).toMatchObject({ action: "calendar.read", capability: "calendar", bot: { id: bot.id } });
    const waiting = await messages(bot.threadId);
    const byRef = await phone("GET", `/api/phones/self/jobs?eventRef=${createHash("sha256").update("murage-phone-job-event-ref/1\n" + offer.operationId).digest("hex")}`);
    expect(byRef.status).toBe(200);
    const lease = (await phone("POST", `/api/phones/self/jobs/${offer.operationId}/lease`, { offerId: (byRef.body.jobs?.[0] ?? offer).offerId })).body;
    expect(lease.active).toBe(true);
    expect((await phone("GET", `/api/phones/self/jobs/${offer.operationId}`)).body).toMatchObject({ leased: true });
    const result = { leaseToken: lease.leaseToken, ok: true, result: { events: [{ id: "ev-1", title: "Standup SECRET-TITLE", start: "2026-10-27T09:00:00-07:00", end: "2026-10-27T09:15:00-07:00", allDay: false, calendar: "Work", location: "Room 4", notes: "Bring the numbers" }], truncated: false } };
    expect((await phone("POST", `/api/phones/self/jobs/${offer.operationId}/result`, result)).status).toBe(200);
    const done = (await call).body;
    expect(done.ok).toBe(true);
    expect(JSON.parse(done.text).phone).toBeTruthy();
    expect((await phone("GET", `/api/phones/self/jobs/${offer.operationId}`)).body).toEqual({ handled: true, reason: "done" });
    const rows = (await messages(bot.threadId)).filter((m) => m.kind === "activity" && /on the iPhone$/.test(m.tool?.name ?? ""));
    expect(rows.map((m) => m.tool.name)).toEqual(["Read your calendar on the iPhone"]);
    expect(JSON.stringify(await messages(bot.threadId))).not.toContain("SECRET-TITLE");
    const settled = (await messages(bot.threadId)).find(m => m.card?.tool === "calendar.read");
    expect(settled.card.answered).toBe("Allowed");
    const late = await api("POST", `/api/threads/${bot.threadId}/respond`, { requestHandle: settled.card.requestHandle, action: "deny" });
    expect.soft(waiting.find(m => m.card?.tool === "calendar.read")?.card.options).toEqual(["Cancel"]);
    expect.soft(late.body.error).toMatch(/may have run/i);
    expect((await messages(bot.threadId)).find(m => m.id === settled.id).card.answered).toBe("Allowed");
    // a late second answer for the same job is refused
    expect((await phone("POST", `/api/phones/self/jobs/${offer.operationId}/result`, result)).status).toBe(409);
    release(); await idle(bot.id);
  }, 120000);

  it("turning phone tools off mid-card ends the open jobs at once (leased: may have run, queued: did not run), never waiting out the deadline", async () => {
    const bot = await createBot("Jobs flag off", { calendar: "read" });
    const token = await holdTurn(bot, "turn that is open when phone tools are turned off");
    const leased = deviceCall(token, CAL);
    const head = await offerOf(bot.id);
    expect(head?.action).toBe("calendar.read");
    expect((await phone("POST", `/api/phones/self/jobs/${head.operationId}/lease`, { offerId: head.offerId })).body.active).toBe(true);
    const queued = deviceCall(token, CAL);
    await waitForAdmissions(bot.id, 2);
    expect(await state(leased)).toBe("pending");
    expect(await state(queued)).toBe("pending");
    const turnedOff = Date.now();
    expect((await api("PATCH", "/api/config", { features: { phoneTools: false } })).status).toBe(200);
    try {
      // the request deadline is 2 minutes and the lease 45 s: an answer inside a few seconds can only be the switch
      const bound = <T>(p: Promise<T>) => Promise.race([p, quiet(10000).then(() => { throw new Error("still waiting 10 s after phone tools were turned off"); })]);
      expect((await bound(leased)).body).toMatchObject({ ok: false, code: "timeout" }); // may have run
      expect((await bound(queued)).body).toMatchObject({ ok: false, code: "denied" }); // did not run
      expect(Date.now() - turnedOff).toBeLessThan(10000);
      // the phone's routes are absent while the flag is off, so its open card cannot answer either
      expect((await phone("POST", `/api/phones/self/jobs/${head.operationId}/result`, { leaseToken: "x".repeat(43), ok: true })).status).toBe(404);
      expect((await phone("GET", "/api/phones/self/jobs")).status).toBe(404);
    } finally {
      expect((await api("PATCH", "/api/config", { features: { phoneTools: true } })).status).toBe(200);
    }
    release(); await idle(bot.id);
  }, 120000);

  it("a phone call whose body is still arriving when phone tools are turned off opens no job", async () => {
    const bot = await createBot("Jobs flag off late body", { calendar: "read" });
    const token = await holdTurn(bot, "turn with a call still uploading when phone tools are turned off");
    const entered = join(askDir(), "device-body-read");
    rmSync(entered, { force: true });
    let finish: () => void = () => {};
    const gate = new Promise<void>((resolve) => { finish = resolve; });
    const text = JSON.stringify(CAL);
    const body = new ReadableStream<Uint8Array>({
      async start(controller) {
        controller.enqueue(new TextEncoder().encode(text.slice(0, 5)));
        await gate;
        controller.enqueue(new TextEncoder().encode(text.slice(5)));
        controller.close();
      },
    });
    const sent = fetch(`${fixture.info.url}/api/internal/device/call`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}`, "x-fixture-body-gate": "phone-late-body" }, body, duplex: "half" } as RequestInit);
    try {
      await expect.poll(() => existsSync(entered), { timeout: 30000 }).toBe(true);
      expect((await api("PATCH", "/api/config", { features: { phoneTools: false } })).status).toBe(200);
      finish();
      // MAIN RULING: the phone RPC uses a typed off result at HTTP 200.
      // Require that refusal and the empty job queue below, including across the body's await.
      expect(await sent.then(async response => ({ status: response.status, body: await response.json() }))).toMatchObject({ status: 200, body: { ok: false, code: "off" } });
    } finally {
      finish();
      expect((await api("PATCH", "/api/config", { features: { phoneTools: true } })).status).toBe(200);
    }
    expect((await phone("GET", "/api/phones/self/jobs")).body.jobs).toEqual([]);
    release(); await idle(bot.id);
  }, 120000);

  it("the barrier: after a revoke every phone route refuses the device even with a valid door envelope, across a restart, until minted", async () => {
    const bot = await createBot("Jobs barrier", { calendar: "read" });
    const token = await holdTurn(bot, "turn that is open when the phone is removed");
    const call = deviceCall(token, CAL);
    const offer = await offerOf(bot.id);
    expect(offer).toBeTruthy();
    const revoked = await api("POST", "/api/phones/revoke", { deviceId: DEVICE, reason: "removed" }, companion);
    expect(revoked).toMatchObject({ status: 200, body: { revoked: 1 } });
    expect((await call).body).toMatchObject({ ok: false, code: "denied" });
    release(); await idle(bot.id);
    const refuseAll = async () => {
      const op = offer.operationId;
      for (const [method, path, body] of [
        ["PUT", "/api/phones/self", registration], ["GET", "/api/phones/self/jobs", undefined], ["GET", `/api/phones/self/jobs/${op}`, undefined],
        ["POST", `/api/phones/self/jobs/${op}/lease`, { offerId: offer.offerId }], ["POST", `/api/phones/self/jobs/${op}/decline`, { offerId: offer.offerId }],
        ["POST", `/api/phones/self/jobs/${op}/result`, { leaseToken: "x".repeat(43), ok: true }], ["POST", "/api/phones/self/foreground", { active: false }],
      ] as const) {
        const res = await phone(method, path, body);
        expect({ path, status: res.status, body: res.body }, `${method} ${path}`).toEqual({ path, status: 403, body: { error: "revoked" } });
      }
    };
    await refuseAll();
    expect(((await api("GET", "/api/phones")).body.phones as any[]).map((p) => p.deviceId)).not.toContain(DEVICE);
    // a bot turn that would use the phone gets no phone tools: the registration is gone
    const bare = await createBot("Jobs barrier after", { calendar: "read" });
    expect((await api("POST", `/api/bots/${bare.id}/messages`, { threadId: bare.threadId, text: "after the revoke", sendId: `phone-s14-${Date.now()}-${++counter}-padding` })).status).toBe(202);
    await expect.poll(() => dumpRows(bare.threadId).length, { timeout: 30000 }).toBe(1);
    expect(dumpRows(bare.threadId)[0].phoneJobs).toBeUndefined();
    await idle(bare.id);
    // the barrier is on messages.db: a restarted harness still refuses
    await fixture.restart();
    await connect();
    await refuseAll();
    const closed = (await messages(bot.threadId)).find(m => m.card?.tool === "calendar.read");
    expect(closed.card).toMatchObject({ answered: "unavailable", dismissed: true });
    const late = await api("POST", `/api/threads/${bot.threadId}/respond`, { requestHandle: closed.card.requestHandle, action: "allow" });
    expect(late.body).toMatchObject({ code: "delivery_failed_terminal", error: "This phone request expired. Ask the bot again." });
    expect((await messages(bot.threadId)).find(m => m.id === closed.id).card.answered).toBe("unavailable");
    // only minted ends it; the unrelated device is never affected
    expect((await phone("PUT", "/api/phones/self", registration, "33333333-3333-4333-8333-333333333333")).status).toBe(200);
    expect([403, 404]).toContain((await api("POST", "/api/phones/minted", { deviceId: DEVICE }, envelope(DEVICE))).status);
    expect(await api("POST", "/api/phones/minted", { deviceId: DEVICE }, companion)).toMatchObject({ status: 200, body: { ok: true } });
    expect((await phone("PUT", "/api/phones/self", registration)).status).toBe(200);
    expect(((await api("GET", "/api/phones")).body.phones as any[]).map((p) => p.deviceId)).toContain(DEVICE);
    // switch-off from the phone bars it the same way, and a second switch-off is still 200
    expect((await phone("DELETE", "/api/phones/self")).status).toBe(200);
    expect((await phone("DELETE", "/api/phones/self")).status).toBe(200);
    expect((await phone("PUT", "/api/phones/self", registration)).status).toBe(403);
  }, 240000);
});
