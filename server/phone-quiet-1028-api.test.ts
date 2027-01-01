// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// launchVerificationServer with session-capable fake drivers. Observe the server's own marks, including those hidden by the first.
import { createHash } from "node:crypto";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { acquireDataDirLease } from "../electron/data-dir-lease.mjs";
import { installationRecoveryCommand } from "./installation-recovery-command.ts";
import { carryCoreForgets, carryRestoredMemoryDeletions, claimWithForgetStamp, mergeOriginalMemoryDeletions } from "./memory/restore.ts";
import { snapshotInstallationDatabase } from "./installation-database-snapshot.ts";
import { removeTempDirSync } from "./testing/cleanup.ts";
import fs, { mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { beforeAll, describe, expect, it, onTestFinished, vi } from "vitest";
import { installProvenanceReader } from "./decision/index.ts";
import { beginOutsideTurn, downloadRegistry, markTurnOutside, sessionCarriedSources } from "./email/external-marks.ts";
import { cwdOutsideMark } from "./outside-wire.ts";
import type { PhoneJobsDeps } from "./phones/jobs.ts";
import { QuietAlarms, type AlarmRequest } from "./phones/quiet.ts";
import { BriefTracker, ending, intro } from "./brief-tracker.ts";
import { useOutsideStoreFixture } from "./testing/outside-store-fixture.ts";
import { installWipeContextReader } from "./wipe/context.ts";
import { pathKey, windowsPath } from "./no-limits-fs.ts";
import { structuralPng } from "./testing/workspace-image-fixtures.ts";
import { api, arm, askDir, askEnv, createBot, desktop, DOOR, fixture, holdTurn, idle, jobsEnv, jobsOn, nextSendNumber, noLimits, PHONE_A, PHONE_B, sendLine, setDesktopSecret, phoneDoor, registerPhoneFixture, restartClean, release, messages, turns } from "./testing/phone-asking-device-fixture.ts";

type Chat = { id: string; threadId: string };
const timer = { tool: "phone_timer_set", args: { seconds: 300 } };
const alarm = { tool: "phone_alarm_set", args: { hour: 7, minute: 5 } };
const marks = () => readFileSync(join(askDir(), "marks"), "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line));
const memory = "I use a saffron hourglass for tea.";
const note = "The tea shelf is green.";

async function chat(bot: Chat, cwd?: string): Promise<Chat> {
  const made = await api("POST", `/api/bots/${bot.id}/tasks`, { title: "Tea", cwd });
  expect(made.status).toBe(201);
  return { id: bot.id, threadId: made.body.task.threadId };
}

async function pairedBot(instanceId = "tools") {
  const bot = await createBot("Tea", true, instanceId);
  expect((await api("PATCH", `/api/bots/${bot.id}`, { phoneApps: { alarms: "set" } })).status).toBe(200);
  await pair();
  return bot;
}

async function pair(deviceId = PHONE_B) {
  const companion = { "x-test-bare-loopback": "1", "x-murage-companion": "1", "x-murage-companion-token": DOOR };
  expect((await api("POST", "/api/phones/minted", { deviceId }, companion)).status).toBe(200);
}

async function tool(bot: Chat, title: string, input: object, result?: string, write?: () => void) {
  writeFileSync(join(askDir(), "marks"), "");
  await holdTurn(bot, title, desktop);
  write?.();
  writeFileSync(join(askDir(), "tool-event.json"), JSON.stringify({ title, summary: title, input, result }));
  release(); await idle(bot.id);
}

async function pageToNotebook(bot: Chat, text: string) {
  await tool(bot, "WebFetch", { url: "https://example.invalid/tea" }, text);
  expect(marks()).toContainEqual(["web page", "item:web page"]);
  const file = join(fixture.info.dataDir, "workspaces", bot.id, "MEMORY.md");
  await tool(bot, "Write", { file_path: file, content: text }, undefined, () => writeFileSync(file, text));
  expect(marks()).toContainEqual(["earlier turn", "session:earlier-turn"]);
}

async function runJob(bot: Chat, job: typeof timer | typeof alarm, env: Record<string, string> | null, step?: "deny" | "offered" | "leased", deviceId = PHONE_B) {
  const call = api("POST", "/api/internal/device/call", job, { authorization: `Bearer ${env?.MURAGE_CONTROL_TOKEN}` });
  let offer: any;
  await expect.poll(async () => (offer = (await jobsOn(deviceId, bot.id))[0])?.action, { timeout: 20000 }).toBe(job.tool === timer.tool ? "alarms.timer" : "alarms.set");
  const post = (step: string, body: object) => api("POST", `/api/phones/self/jobs/${offer.operationId}/${step}`, body, jobsEnv(deviceId));
  if (step === "offered") await pair();
  const taken = await post("lease", { offerId: offer.offerId });
  expect(taken.body.active).toBe(true);
  if (step === "leased") await pair();
  const result = step === "deny" ? { ok: false, code: "denied" } : { ok: true, result: { outcome: "set" } };
  expect((await post("result", { leaseToken: taken.body.leaseToken, ...result })).status).toBe(200);
  expect((await call).body.ok).toBe(step !== "deny");
  return offer.permission;
}

async function set(bot: Chat, job: typeof timer | typeof alarm, from: Record<string, string>, text = job === timer ? "Set a five minute tea timer" : "Set my alarm for 7:05 am", read?: () => Promise<void>) {
  writeFileSync(join(askDir(), "marks"), "");
  const { env, turn } = await holdTurn(bot, text, from);
  try {
    expect(env?.MURAGE_PHONE_TOOLS).toContain(job.tool);
    await read?.();
    const permission = await runJob(bot, job, env);
    return { permission, sources: marks(), prompt: turn.system + turn.text };
  } finally { release(); await idle(bot.id); }
}

const recipe = "Marigold biscuits require brief chilling.";
async function sharedRecipe(bot: Chat) {
  const before = turns(bot.threadId).length;
  const shared = await api("POST", "/api/phones/self/ask", { askId: `recipe-share-${nextSendNumber()}-padding`, botId: bot.id, text: recipe }, askEnv(PHONE_B));
  expect(shared.status).toBe(200);
  await expect.poll(() => turns(bot.threadId).length, { timeout: 30000 }).toBeGreaterThan(before);
  await idle(bot.id);
  const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true, timeout: 5000 });
  try {
    const lookup = db.prepare(`SELECT r.id, r.version, s.message_id, s.speaker FROM memory_records r
      JOIN memory_evidence e ON e.record_id=r.id AND e.record_version=r.version JOIN memory_sources s ON s.id=e.source_id
      WHERE s.thread_id=? AND r.kind='source' AND r.text LIKE '%Marigold%'`);
    await expect.poll(() => lookup.get(bot.threadId)?.speaker, { timeout: 30000 }).toBe("person:unproven");
    return lookup.get(bot.threadId)!;
  } finally { db.close(); }
}

describe("private timer folders", () => {
  useOutsideStoreFixture();
  it.each([
    ["damaged earlier row", "{", true, true],
    ["non-object earlier row", "null", true, true],
    ["no previous proof", "{", false, false],
    ["service report", JSON.stringify({ id: "first", role: "bot", kind: "text", text: "Report", murageLine: true, notTurnInput: true }), false, false],
    ["missing current line", "{", true, false],
    ["external content", "{", true, false],
    ["sequence gap", "{", true, false],
    ["wrong identity", "{", true, false],
  ] as const)("checks timer history with %s", (scenario, damaged, saved, allowed) => {
    const db = new DatabaseSync(":memory:");
    onTestFinished(() => db.close());
    db.exec("CREATE TABLE transcript_index_state(name PRIMARY KEY,done,cursor,skipped); CREATE TABLE messages(thread_id,id,seq,json)");
    const add = db.prepare("INSERT INTO messages VALUES('tea',?,?,?)");
    const line = (id: string) => ({ id, role: "user", kind: "text", origin: "desktop", text: "Start a timer", at: 1 } as const);
    add.run("first", 1, JSON.stringify(line("first")));
    const first = new QuietAlarms(() => db);
    first.start(undefined);
    first.begin("tea", line("first"), false);
    const proof = first.seal("closed")!;
    expect(proof).toHaveLength(3);
    db.prepare("UPDATE messages SET json=?").run(damaged);
    const external = scenario === "external content";
    if (external) add.run("other", 2, JSON.stringify({ ...line("other"), externalContent: "email" }));
    add.run("now", external || scenario === "sequence gap" ? 3 : 2,
      scenario === "missing current line" ? "{" : JSON.stringify(line(scenario === "wrong identity" ? "other" : "now")));
    const next = new QuietAlarms(() => db);
    next.start("closed", saved ? proof : undefined);
    next.begin("tea", line("now"), saved);
    expect(next.seal("closed")?.includes(proof[1]!)).toBe(allowed);
  });

  it.each([
    ["report", 3, false], ["damaged report", 3, false], ["damaged report after an old seal", 3, false],
    ["damaged reply the last question had already passed", 2, true], ["damaged report before a later question", 3, false],
  ] as const)("judges a sealed chat with a %s", (scenario, place, allowed) => {
    const db = new DatabaseSync(":memory:");
    onTestFinished(() => db.close());
    db.exec("CREATE TABLE transcript_index_state(name PRIMARY KEY,done,cursor,skipped); CREATE TABLE messages(thread_id,id,seq,json)");
    let seq = 0;
    const add = (row: { id: string }) => db.prepare("INSERT INTO messages VALUES('tea',?,?,?)").run(row.id, ++seq, JSON.stringify(row));
    const line = (id: string) => ({ id, role: "user", kind: "text", origin: "desktop", text: "Start a timer", at: 1 } as const);
    const reply = (id: string) => ({ id, role: "bot", kind: "text", provenance: "provider", text: "Done", at: 1 });
    const first = new QuietAlarms(() => db);
    first.start(undefined);
    const say = (alarms: QuietAlarms, id: string) => { add(line(id)); alarms.begin("tea", line(id), alarms !== first); };
    say(first, "one"); add(reply("two"));
    if (scenario.startsWith("damaged reply")) { say(first, "three"); add(reply("four")); }
    else add({ id: "report", role: "bot", kind: "text", text: "Kiln orders", murageLine: true, notTurnInput: true } as never);
    if (scenario.endsWith("later question")) say(first, "later");
    let proof = first.seal("closed")!;
    if (scenario.endsWith("old seal")) {
      // As an earlier build wrote it: the chat alone, with no record of its lines.
      const run = db.prepare("SELECT cursor,skipped FROM transcript_index_state WHERE name='phone-alarm:!run'").get()!;
      const chats = [proof[1]!];
      proof = [createHash("sha256").update(JSON.stringify([run.cursor + ":" + run.skipped, "closed", chats])).digest("hex"), ...chats];
    }
    if (scenario !== "report") db.prepare("UPDATE messages SET json='{' WHERE seq=?").run(place);
    const next = new QuietAlarms(() => db);
    next.start("closed", proof);
    say(next, "now");
    expect(next.seal("closed")!.includes(proof[1]!)).toBe(allowed);
  });

  const workspace = "C:/Quiet-Data/workspaces/tea";
  const chat = workspace + "/threads/chat";
  const data = "c:\\quiet-data";
  const share = "\\\\nas\\team\\quiet-data", shared = "\\\\NAS\\Team\\Quiet-Data\\workspaces\\tea";
  // What Windows answers for a folder's true path: one folder per folded name, one per exact name, or no answer.
  const folded = (path: string) => pathKey(path);
  const exact = (path: string) => path.replaceAll("\\", "/");
  const unreadable = (code: string) => (): string => { throw Object.assign(new Error(code), { code }); };
  it.each([
    ["own workspace", data, workspace, true],
    ["own chat", "c:/quiet-data", chat.replaceAll("/", "\\"), true],
    ["picked folder", data, "C:/Picked", false],
    ["another bot", data, "C:/Quiet-Data/workspaces/other", false],
    ["another chat", data, workspace + "/threads/other", false],
    ["below the chat", data, chat + "/files", false],
    ["above the workspace", data, "C:/Quiet-Data/workspaces", false],
    ["POSIX case change", "/quiet-data", join("/Quiet-Data", "workspaces", "tea"), false],
    ["clone in own chat", data, chat, false],
    ["case-sensitive twin of the workspace", data, workspace, false, exact],
    ["case-sensitive twin of the chat", "C:/Quiet-data", chat, false, exact],
    ["own workspace on a case-sensitive disk", "C:/Quiet-Data", workspace, true, exact],
    ["missing folder", data, workspace, false, unreadable("ENOENT")],
    ["unreadable folder", data, workspace, false, unreadable("EACCES")],
    ["own workspace on a network path", share, shared, true],
    ["case-sensitive twin on a network path", share, shared, false, exact],
    ["another network share", share, "\\\\nas\\other\\quiet-data\\workspaces\\tea", false],
    ["long-path prefix", data, "\\\\?\\" + workspace.replaceAll("/", "\\"), false, () => workspace],
    ["trailing slash", data, workspace + "/", false],
    ["link to the workspace", data, "C:/Links/tea", false, () => workspace],
  ] as const)("%s after a confirmed timer", (name, dataDir, cwd, quiet, disk: (path: string) => string = folded) => {
    // The simulated share has no instruction files. Never ask a real network share.
    if (dataDir === share) {
      const stat = fs.lstatSync;
      const files = vi.spyOn(fs, "lstatSync").mockImplementation(((path: fs.PathLike, options?: fs.StatOptions) => {
        if (typeof path === "string" && pathKey(path).startsWith("//nas/")) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
        return stat(path, options);
      }) as typeof stat);
      onTestFinished(() => files.mockRestore());
    }
    const native = realpathSync.native;
    const answers = vi.spyOn(realpathSync, "native").mockImplementation(((path: string) => windowsPath(path) ? disk(path) : native(path)) as typeof native);
    onTestFinished(() => answers.mockRestore());
    const alarms = new QuietAlarms();
    alarms.forget(PHONE_B);
    const botId = "tea", threadId = "chat";
    const job: AlarmRequest = { capability: "alarms", action: "alarms.timer", deviceId: PHONE_B, provider: { id: "clock", name: "Clock" },
      authority: { botId, threadId, turnId: "first", generation: "first", origin: "desktop", issuedAt: 1 } };
    installProvenanceReader({
      turnGenerationFor: () => job.authority.generation,
      provenance: generation => ({ generation, botId, threadId, principal: "owner", roomOwnerOnly: true, at: 1, initiator: { k: "owner-typed" } }),
      live: () => ({ botId, turnId: job.authority.turnId, providerInstanceId: "fixture", principal: "owner", owner: true, level: "auto" }),
    });
    const deps: PhoneJobsDeps = {
      marked: () => false, runsWithoutCard: () => true,
      alarmContext: a => ({ live: true, ownerTyped: true, audience: true, privateChat: true, unattended: false, loaned: false,
        providerId: job.provider.id, grant: "set", reported: true,
        message: { id: a.turnId, role: "user", kind: "text", origin: "desktop", text: "Set a tea timer" } }),
      now: Date.now, setTimer: vi.fn(), ids: vi.fn(), leaseToken: vi.fn(), push: { park: vi.fn(), withdraw: vi.fn() },
    };
    onTestFinished(installWipeContextReader(() => ({ dataDir, cwd })));
    beginOutsideTurn(threadId, "fixture", "first", false);
    expect(alarms.eligible(job, deps, "request")).toBe(false);
    alarms.cardSuccess(job)!();
    job.authority = { ...job.authority, turnId: "second", generation: "second" };
    beginOutsideTurn(threadId, "fixture", "second", true);
    downloadRegistry().add([{ path: cwd + "/tea.txt", kind: "file", since: 1 }]);
    const source = cwdOutsideMark(cwd);
    expect(source).toBe("downloaded file");
    markTurnOutside(threadId, source!, undefined, undefined, "turn-start:cwd");
    expect(sessionCarriedSources(threadId)).toEqual([["downloaded file", "turn-start:cwd"]]);
    if (name === "clone in own chat") {
      downloadRegistry().add([{ path: cwd, kind: "repo", since: 2 }]);
      expect(cwdOutsideMark(cwd)).toBe("cloned folder");
    }
    expect(alarms.eligible(job, deps, "request")).toBe(quiet);
  });
});

const consent = (dir = fixture.info.dataDir) => {
  const db = new DatabaseSync(join(dir, "messages.db"), { readOnly: true, timeout: 5000 });
  try { return !!db.prepare("SELECT 1 FROM transcript_index_state WHERE name GLOB ?").get("phone-alarm:" + PHONE_B + ":*:*"); }
  finally { db.close(); }
};

function registerTimerFixture(memoryCore = false, instrumentation = "") {
  registerPhoneFixture({ instrumentationSource: `
    ${instrumentation}
    if (${memoryCore}) process.env.MURAGE_MEMCORE = "1";
    const driver = makeAskDriver('claudeAgent');
    const create = driver.create.bind(driver);
    driver.create = async input => {
      const instance = await create(input), adapter = instance.adapter;
      adapter.capabilities.memoryMcp = true;
      adapter.prewarm = async (_thread, opts) => { opts.fence(null); return true; };
      const send = adapter.sendTurn.bind(adapter);
      adapter.sendTurn = turn => {
        if (turn.integrations?.memory) fs.writeFileSync(path.join(askDir,'memory-env.json'), JSON.stringify(turn.integrations.memory.env));
        return send(turn);
      };
      return instance;
    };
    BUILT_IN_DRIVERS.splice(BUILT_IN_DRIVERS.findIndex(d => d.driverKind === 'claudeAgent'), 1, driver);
    cfg.instances.tools = { ...cfg.instances.steer, driver: 'claudeAgent' };
    BUILT_IN_DRIVERS.splice(BUILT_IN_DRIVERS.findIndex(d => d.driverKind === 'codex'), 1, makeAskDriver('codex'));
    BUILT_IN_DRIVERS.splice(BUILT_IN_DRIVERS.findIndex(d => d.driverKind === 'qwenAgent'), 1, makeAskDriver('qwenAgent'));
    cfg.instances.timerQwen = { ...cfg.instances.steer, driver: 'qwenAgent' };
    BUILT_IN_DRIVERS.splice(BUILT_IN_DRIVERS.findIndex(d => d.driverKind === 'geminiAgent'), 1, makeAskDriver('geminiAgent'));
    cfg.instances.timerGemini = { ...cfg.instances.steer, driver: 'geminiAgent' };
    cfg.instances.timerCodex = { ...cfg.instances.steer, driver: 'codex' };
    const { observeOutsideMarks } = await import(${JSON.stringify(new URL("./email/external-marks.ts", import.meta.url).href)});
    observeOutsideMarks((_thread, source, _lifecycle, site) => fs.appendFileSync(path.join(askDir,'marks'), JSON.stringify([source,site])+'\\n'));
  ` });
}

describe.skipIf(process.platform === "win32")("phone consent across server starts", () => {
  registerTimerFixture();
  const fresh = async (bot: Chat) => (await set(await chat(bot), alarm, desktop)).permission;
  const file = () => join(fixture.info.dataDir, "messages.db");
  const signIn = async () => {
    const proof = await (await fetch(fixture.info.url + "/api/desktop-secret")).json() as { secret: string };
    setDesktopSecret(proof.secret);
  };
  const crash = async () => {
    const exited = once(fixture.child, "exit");
    expect(fixture.child.kill("SIGKILL")).toBe(true);
    expect((await exited)[1]).toBe("SIGKILL");
    await restartClean();
  };

  it("uses the same service in an existing private chat and counts five timers per message", async () => {
    const bot = await pairedBot();
    expect((await set(bot, alarm, desktop)).permission).toBeUndefined();
    await restartClean();
    const { env } = await holdTurn(bot, "Start six tea timers", phoneDoor(PHONE_B));
    const permissions = [];
    try {
      for (let i = 1; i <= 6; i++) permissions.push(await runJob(bot, { ...timer, args: { seconds: i * 60 } }, env));
    } finally { release(); await idle(bot.id); }
    expect(permissions).toEqual(["run", "run", "run", "run", "run", undefined]);
  }, 120000);

  describe("a report in the chat", () => {
    let build = 0;
    const reported = async (bot: Chat) => {
      const paper = new BriefTracker(fixture.info.dataDir, bot.id), id = `paper-${++build}`;
      try { paper.save(id, { cards: [{ id: `kiln-${build}`, code: "1", title: "Kiln", names: [], facts: "Late", grade: "verified", checked: "ledger", recommendation: "Check today." }] }, paper.revision()); }
      finally { paper.close(); }
      const sent = await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: [intro, `Build: ${id}`, "CARRY OVER", `- 1. Kiln [kiln-${build}]`, ending].join("\n") });
      expect(sent.status, JSON.stringify(sent.body)).toBe(200);
      const row = (await messages(bot.threadId)).findLast(m => m.role === "bot" && m.text === sent.body.report);
      expect(row).toBeTruthy();
      return row.id as string;
    };
    let owner: Chat | undefined;
    // One workspace has one Chief. Each test pairs again and opens its own chat with it.
    const chiefChat = async () => {
      if (owner) await pair();
      else {
        owner = await pairedBot();
        expect((await api("PATCH", `/api/bots/${owner.id}`, { chiefOfStaff: true, chiefScope: "workspace" })).status).toBe(200);
      }
      return chat(owner);
    };
    const reply = (bot: Chat, id: string, how = "Reply") => api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "Use the time in this one", ...(how === "Reply" ? { replyToId: id } : { postTo: { venueId: "venue" }, quoteMessageId: id }), sendId: `report-reply-${nextSendNumber()}-padding` });
    const ask = async (bot: Chat) => (await set(bot, timer, desktop)).permission;

    it("makes the next timer ask, before and after a restart", async () => {
      const bot = await chiefChat();
      expect([await ask(bot), await ask(bot)]).toEqual([undefined, "run"]);
      await reported(bot);
      expect([await ask(bot), await ask(bot)]).toEqual([undefined, "run"]);
      await restartClean();
      expect(await ask(bot)).toBeUndefined();
    }, 120000);

    it("ends an approval kept from the previous start", async () => {
      const bot = await chiefChat();
      await ask(bot);
      await restartClean();
      expect(await ask(bot)).toBe("run");
      await reported(bot);
      expect(await ask(bot)).toBeUndefined();
    }, 120000);

    it("makes the running turn's next timer ask", async () => {
      const bot = await chiefChat();
      await ask(bot);
      const { env } = await holdTurn(bot, "Start two tea timers", desktop);
      const permissions = [];
      try {
        permissions.push(await runJob(bot, timer, env));
        await reported(bot);
        permissions.push(await runJob(bot, { ...timer, args: { seconds: 60 } }, env));
      } finally { release(); await idle(bot.id); }
      expect(permissions).toEqual(["run", undefined]);
    }, 120000);

    it("does not count the answer to a card shown before the report", async () => {
      const bot = await chiefChat();
      const { env } = await holdTurn(bot, "Set a tea timer", desktop);
      try {
        const call = api("POST", "/api/internal/device/call", timer, { authorization: `Bearer ${env?.MURAGE_CONTROL_TOKEN}` });
        let offer: any;
        await expect.poll(async () => (offer = (await jobsOn(PHONE_B, bot.id))[0])?.action, { timeout: 20000 }).toBe("alarms.timer");
        expect(offer.permission).toBeUndefined();
        await reported(bot);
        const post = (step: string, body: object) => api("POST", `/api/phones/self/jobs/${offer.operationId}/${step}`, body, jobsEnv(PHONE_B));
        const taken = await post("lease", { offerId: offer.offerId });
        expect((await post("result", { leaseToken: taken.body.leaseToken, ok: true, result: { outcome: "set" } })).status).toBe(200);
        expect((await call).body.ok).toBe(true);
      } finally { release(); await idle(bot.id); }
      expect([await ask(bot), await ask(bot)]).toEqual([undefined, "run"]);
    }, 120000);

    it.each(["Reply", "quoted post"])("asks again when an ordinary %s hands the report to the engine", async how => {
      const bot = await chiefChat();
      await ask(bot);
      const id = await reported(bot);
      expect([await ask(bot), await ask(bot)]).toEqual([undefined, "run"]);
      const other = (await messages(bot.threadId)).findLast(m => m.role === "bot" && m.kind === "text" && m.id !== id)!;
      for (const [target, permission] of [[other.id, "run"], [id, undefined]] as const) {
        const before = turns(bot.threadId).length;
        expect((await reply(bot, target, how)).status).toBe(202);
        await expect.poll(() => turns(bot.threadId).length, { timeout: 30000 }).toBeGreaterThan(before);
        await idle(bot.id);
        expect(await ask(bot)).toBe(permission);
      }
    }, 120000);

    it("asks again when a Reply to the report waited between two other lines", async () => {
      const bot = await chiefChat();
      await ask(bot);
      const id = await reported(bot);
      expect([await ask(bot), await ask(bot)]).toEqual([undefined, "run"]);
      await holdTurn(bot, "I like green tea", desktop);
      const before = turns(bot.threadId).length;
      const line = (text: string, more: object = {}) => api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text, sendId: `report-line-${nextSendNumber()}-padding`, ...more });
      try {
        for (const sent of [await line("A tea line of its own", { noSteer: true }), await line("First tea line"), await line("Use the time in this one", { replyToId: id }), await line("Last tea line")]) expect(sent.body).toMatchObject({ queued: true });
      } finally { release(); }
      await expect.poll(() => turns(bot.threadId).length, { timeout: 30000 }).toBeGreaterThan(before + 1);
      await idle(bot.id);
      expect(turns(bot.threadId).slice(before)).toMatchObject([{}, { text: expect.stringMatching(/First tea line[^]*Use the time in this one[^]*Last tea line/) }]);
      expect(await ask(bot)).toBeUndefined();
    }, 120000);

    it("asks again when a Reply to the report joins the running turn", async () => {
      const bot = await chiefChat();
      await ask(bot);
      const id = await reported(bot);
      expect([await ask(bot), await ask(bot)]).toEqual([undefined, "run"]);
      const { env } = await holdTurn(bot, "Start two tea timers", desktop);
      const permissions = [];
      try {
        permissions.push(await runJob(bot, timer, env));
        const joined = await reply(bot, id);
        expect(joined.body).toMatchObject({ steered: true });
        permissions.push(await runJob(bot, { ...timer, args: { seconds: 60 } }, env));
      } finally { release(); await idle(bot.id); }
      expect(permissions).toEqual(["run", undefined]);
    }, 120000);
  });

  it("distinguishes a resumed private chat from one that read a page after a timer", async () => {
    const bot = await pairedBot(), other = await chat(bot);
    await set(bot, timer, desktop);
    await set(other, timer, desktop);
    await tool(other, "WebFetch", { url: "https://example.invalid/tea" }, "Tea");
    expect(marks()).toContainEqual(["web page", "item:web page"]);
    await restartClean();
    const clean = (await set(bot, alarm, desktop)).permission;
    const page = (await set(other, alarm, desktop)).permission;
    expect([clean, page]).toEqual(["run", undefined]);
  }, 120000);

  it("distinguishes plain talk from a local file and a shell step across starts", async () => {
    const bot = await pairedBot(), talk = await chat(bot), read = await chat(bot), shell = await chat(bot);
    await set(bot, timer, desktop);
    await holdTurn(talk, "I like green tea", desktop);
    release(); await idle(bot.id);
    await tool(read, "Read", { file_path: join(fixture.info.dataDir, "workspaces", bot.id, "tea.txt") }, "Tea");
    await tool(shell, "Bash", { command: "pwd" }, "Tea");
    await restartClean();
    const ask = async (target: Chat) => (await set(target, alarm, desktop)).permission;
    expect([await ask(talk), await ask(read), await ask(shell)]).toEqual(["run", undefined, undefined]);
    await restartClean();
    expect([await ask(talk), await ask(read), await ask(shell)]).toEqual(["run", undefined, undefined]);
  }, 120000);

  it("asks on both sides of shutdown when the phone denies and the store is read-only for consent", async () => {
    const bot = await pairedBot();
    await set(bot, timer, desktop);
    await restartClean();
    const db = new DatabaseSync(file(), { timeout: 5000 });
    const { env } = await holdTurn(bot, "Start a tea timer", desktop);
    const call = api("POST", "/api/internal/device/call", timer, { authorization: `Bearer ${env?.MURAGE_CONTROL_TOKEN}` }).catch(() => undefined);
    let offer: any;
    await expect.poll(async () => (offer = (await jobsOn(PHONE_B, bot.id))[0])?.action, { timeout: 20000 }).toBe("alarms.timer");
    const path = "/api/phones/self/jobs/" + offer.operationId;
    const lease = await api("POST", path + "/lease", { offerId: offer.offerId }, jobsEnv(PHONE_B));
    expect(lease.body.active).toBe(true);
    let status;
    try {
      db.exec("CREATE TRIGGER hold_consent BEFORE DELETE ON transcript_index_state WHEN OLD.name GLOB 'phone-alarm:*' BEGIN SELECT RAISE(ABORT,'held'); END");
      status = (await api("POST", path + "/result", { leaseToken: lease.body.leaseToken, ok: false, code: "denied" }, jobsEnv(PHONE_B))).status;
    } finally { db.exec("DROP TRIGGER hold_consent"); db.close(); await call; release(); await idle(bot.id); }
    const other = await chat(bot), check = await holdTurn(other, "Set a tea timer", desktop);
    const retry = api("POST", "/api/internal/device/call", timer, { authorization: `Bearer ${check.env?.MURAGE_CONTROL_TOKEN}` });
    let next: any;
    await expect.poll(async () => (next = (await jobsOn(PHONE_B, bot.id))[0])?.action, { timeout: 20000 }).toBe("alarms.timer");
    expect((await api("POST", `/api/phones/self/jobs/${next.operationId}/decline`, { offerId: next.offerId }, jobsEnv(PHONE_B))).status).toBe(200);
    await retry;
    release(); await idle(bot.id);
    await restartClean();
    expect([offer.permission, status, next.permission, await fresh(bot)]).toEqual(["run", 200, undefined, undefined]);
  }, 120000);

  it("asks after a nested instruction in a private download is removed", async () => {
    const bot = await pairedBot("timerGemini"), other = await chat(bot);
    await set(bot, timer, desktop);
    const dir = join(fixture.info.dataDir, "workspaces", bot.id, "threads", other.threadId, "notes");
    mkdirSync(dir, { recursive: true });
    const file = join(dir, "GEMINI.md");
    const writer = await createBot("Writer");
    await tool(writer, "WebFetch", { url: "https://example.invalid/tea" }, recipe);
    await tool(writer, "Write", { file_path: file, content: recipe }, undefined, () => writeFileSync(file, recipe));
    const first = await set(other, timer, desktop);
    expect(first.sources).toContainEqual(["downloaded file", "turn-start:cwd"]);
    fs.unlinkSync(file);
    await restartClean();
    expect([await fresh(bot), (await set(other, timer, desktop)).permission]).toEqual(["run", undefined]);
  }, 120000);

  it.each(["deny", "minted", "revoke", "switch-off"] as const)("checks permission on a fresh chat after %s and a sudden exit", async step => {
    const bot = await pairedBot();
    await set(bot, timer, desktop);
    await restartClean();
    const before = await fresh(bot);
    if (step === "deny") {
      const { env } = await holdTurn(bot, "Start a tea timer", desktop);
      await runJob(bot, timer, env, "deny");
    } else if (step === "minted") await pair();
    else if (step === "switch-off") expect((await api("DELETE", "/api/phones/self", undefined, jobsEnv(PHONE_B))).status).toBe(200);
    else expect((await api("POST", "/api/phones/revoke", { deviceId: PHONE_B, reason: "removed" },
      { "x-test-bare-loopback": "1", "x-murage-companion": "1", "x-murage-companion-token": DOOR })).status).toBe(200);
    expect.soft(consent(), "removed before the next start or pairing").toBe(false);
    await crash();
    if (step === "revoke" || step === "switch-off") {
      const deviceId = PHONE_B;
      const body = JSON.parse(readFileSync(new URL("../apps/mobile/contract/phone-jobs.json", import.meta.url), "utf8")).registration.valid;
      expect((await api("PUT", "/api/phones/self", body, jobsEnv(deviceId))).status).toBe(403);
      await pair();
      expect((await api("PUT", "/api/phones/self", body, jobsEnv(deviceId))).status).toBe(200);
    }
    expect([before, await fresh(bot)]).toEqual(["run", undefined]);
  }, 150000);

  it.each(["offered", "leased"] as const)("keeps a card with the pairing that was current when %s", async step => {
    const bot = await pairedBot();
    const { env } = await holdTurn(bot, "Start a tea timer", desktop);
    try { expect(await runJob(bot, timer, env, step)).toBeUndefined(); }
    finally { release(); await idle(bot.id); }
    const next = await fresh(bot);
    await restartClean();
    expect([next, await fresh(bot)]).toEqual([undefined, "run"]);
  }, 120000);

  it.each(["missing", "older", "newer", "malformed"])("asks after a %s consent record", async kind => {
    const bot = await pairedBot();
    await set(bot, timer, desktop);
    await restartClean();
    const before = await fresh(bot);
    await fixture.stop();
    const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"));
    try {
      const match = "WHERE name GLOB 'phone-alarm:*:*'";
      if (kind === "missing") db.exec("DELETE FROM transcript_index_state " + match);
      else db.prepare("UPDATE transcript_index_state SET done=? " + match).run(kind === "older" ? 0 : kind === "newer" ? 2 : "invalid");
    } finally { db.close(); }
    await restartClean();
    expect([before, await fresh(bot)]).toEqual(["run", undefined]);
  }, 120000);

  for (const record of ["pairing", "service"]) it.each(["missing", "older", "newer", "malformed"])("asks after a %s " + record + " record", async kind => {
    const bot = await pairedBot();
    await set(bot, timer, desktop);
    await restartClean();
    const before = await fresh(bot);
    const db = new DatabaseSync(file(), { timeout: 5000 });
    try {
      const match = "phone-alarm:" + PHONE_B + (record === "pairing" ? ":" : ":*:*");
      if (kind === "missing") db.prepare("DELETE FROM transcript_index_state WHERE name GLOB ?").run(match);
      else db.prepare("UPDATE transcript_index_state SET done=? WHERE name GLOB ?").run(kind === "older" ? 0 : kind === "newer" ? 2 : "invalid", match);
    } finally { db.close(); }
    await restartClean();
    expect([before, await fresh(bot)]).toEqual(["run", undefined]);
  }, 120000);

  it("asks on the other phone and the other service after a restart", async () => {
    const bot = await pairedBot(), other = await createBot("Clock", true, "timerCodex");
    expect((await api("PATCH", `/api/bots/${other.id}`, { phoneApps: { alarms: "set" } })).status).toBe(200);
    await pair(PHONE_A);
    await set(bot, timer, desktop);
    await restartClean();
    const same = await fresh(bot), different = await fresh(other);
    const { env } = await holdTurn(bot, "Set a timer here", phoneDoor(PHONE_A));
    try { expect([same, different, await runJob(bot, timer, env, undefined, PHONE_A)]).toEqual(["run", undefined, undefined]); }
    finally { release(); await idle(bot.id); }
  }, 120000);

  it("keeps a leased timer closed across a sudden exit", async () => {
    const bot = await pairedBot();
    await set(bot, alarm, desktop);
    await restartClean();
    const { env } = await holdTurn(bot, "Time the tea", desktop);
    const call = api("POST", "/api/internal/device/call", timer, { authorization: `Bearer ${env?.MURAGE_CONTROL_TOKEN}` }).catch(() => undefined);
    let offer: any;
    await expect.poll(async () => (offer = (await jobsOn(PHONE_B, bot.id))[0])?.action, { timeout: 20000 }).toBe("alarms.timer");
    const path = "/api/phones/self/jobs/" + offer.operationId;
    const lease = await api("POST", path + "/lease", { offerId: offer.offerId }, jobsEnv(PHONE_B));
    expect(lease.body.active).toBe(true);
    const sent = turns(bot.threadId).length;
    await crash();
    await call;
    await idle(bot.id);
    const late = await api("POST", path + "/result", { leaseToken: lease.body.leaseToken, ok: true, result: { outcome: "set" } }, jobsEnv(PHONE_B));
    expect([offer.permission, await jobsOn(PHONE_B, bot.id), late.status, turns(bot.threadId).length]).toEqual(["run", [], 409, sent]);
  }, 120000);

  it("delivers one queued timer after a restart", async () => {
    const bot = await pairedBot("timerCodex");
    await set(bot, timer, desktop);
    await restartClean();
    const before = await fresh(bot);
    await noLimits(bot);
    const text = "Set one timer for the next pot";
    await holdTurn(bot, "Check the tea", desktop);
    arm("refuse-steer");
    expect(await sendLine(bot, text, desktop)).toBe(202);
    await fixture.stop();
    arm("hold");
    await fixture.restart();
    await signIn();
    const queued = () => turns(bot.threadId).filter(row => String(row.text).trimEnd().endsWith("\n\n" + text));
    await expect.poll(() => queued().length, { timeout: 30000 }).toBe(1);
    try {
      const env = JSON.parse(readFileSync(join(askDir(), "phone-jobs-env.json"), "utf8"));
      expect(await runJob(bot, timer, env)).toBe("run");
    } finally { release(); await idle(bot.id); }
    expect([before, queued().length, await jobsOn(PHONE_B, bot.id)]).toEqual(["run", 1, []]);
    const auto = await createBot("Clock", true, "timerCodex");
    expect((await api("PATCH", `/api/bots/${auto.id}`, { phoneApps: { alarms: "set" } })).status).toBe(200);
    expect(await fresh(auto)).toBe("run");
  }, 120000);

  it.each(["16", "15", "14"])("asks after stepping back to %s", async to => {
    const bot = await pairedBot();
    await set(bot, timer, desktop);
    await restartClean();
    const before = await fresh(bot);
    await fixture.stop();
    await installationRecoveryCommand(["memory-downgrade", "--data-dir", fixture.info.dataDir, "--to", to]);
    const remembered = consent();
    await restartClean();
    expect([before, remembered, await fresh(bot)]).toEqual(["run", false, undefined]);
  }, 150000);

  it.runIf(!!process.env.RELEASE_ROOT_1028)("asks after pairing again in an earlier installation", async () => {
    const bot = await pairedBot();
    await set(bot, timer, desktop);
    await restartClean();
    const before = await fresh(bot);
    await fixture.restart(process.env.RELEASE_ROOT_1028);
    expect((await api("DELETE", "/api/phones/self", undefined, jobsEnv(PHONE_B))).status).toBe(200);
    await pair();
    const registration = JSON.parse(readFileSync(new URL("../apps/mobile/contract/phone-jobs.json", import.meta.url), "utf8")).registration.valid;
    expect((await api("PUT", "/api/phones/self", registration, jobsEnv(PHONE_B))).status).toBe(200);
    await fixture.restart(process.cwd());
    await signIn();
    expect([before, await fresh(bot)]).toEqual(["run", undefined]);
  }, 150000);

  it("asks after an earlier shutdown record", async () => {
    const bot = await pairedBot();
    await set(bot, timer, desktop);
    await restartClean();
    const before = await fresh(bot);
    await fixture.stop();
    fs.appendFileSync(join(fixture.info.dataDir, "outside-state.jsonl"), JSON.stringify({ k: "seal", runId: "previous" }) + "\n");
    await restartClean();
    expect([before, await fresh(bot)]).toEqual(["run", undefined]);
  }, 120000);

  it.each(["database", "database and journal"])("asks after restoring the stopped %s in place", async kind => {
    const bot = await pairedBot();
    await set(bot, timer, desktop);
    await fixture.stop();
    const journal = join(fixture.info.dataDir, "outside-state.jsonl");
    const original = fs.statSync(file(), { bigint: true }), bytes = readFileSync(file()), history = readFileSync(journal);
    await restartClean();
    const { env } = await holdTurn(bot, "Time the tea again", desktop);
    const before = await runJob(bot, timer, env, "deny");
    release(); await idle(bot.id);
    await fixture.stop();
    writeFileSync(file(), bytes);
    if (kind !== "database") writeFileSync(journal, history);
    expect(fs.statSync(file(), { bigint: true }).ino).toBe(original.ino);
    await restartClean();
    expect([before, await fresh(bot)]).toEqual(["run", undefined]);
  }, 150000);

  it.each(["separate", "in place"])("asks after a restore and Undo (%s)", async mode => {
    const bot = await pairedBot();
    await set(bot, alarm, desktop);
    await restartClean();
    const before = await fresh(bot);
    await fixture.stop();
    const original = fixture.info.dataDir, scratch = fs.mkdtempSync(join(tmpdir(), "timer-"));
    onTestFinished(() => removeTempDirSync(scratch));
    const selected = mode === "separate" ? join(scratch, "selected") : original, archive = join(scratch, "tea.zip");
    const saved = await installationRecoveryCommand(["backup", "--data-dir", original, "--output", archive]);
    await installationRecoveryCommand(["restore", "--data-dir", selected, "--archive", archive, "--sha256", String(saved.sha256),
      // A folder that does not exist yet is restored into only when the command names it as new.
      ...(mode === "separate" ? ["--target", "new"] : [])]);
    if (mode === "separate") {
      const owner = acquireDataDirLease(original), copy = acquireDataDirLease(selected);
      try { mergeOriginalMemoryDeletions(original, selected); }
      finally { copy.release(); owner.release(); }
    }
    const review = await installationRecoveryCommand(["review", "--data-dir", selected]);
    await installationRecoveryCommand(["activate", "--data-dir", selected, "--review-hash", String(review.reviewHash), "--acknowledge-notice", "yes"]);
    const restored = consent(selected);
    if (mode === "separate") {
      let held: ReturnType<typeof acquireDataDirLease> | undefined;
      const claimOriginal = claimWithForgetStamp(original, () => { held ??= acquireDataDirLease(original); });
      try {
        carryRestoredMemoryDeletions(selected, original, { activated: true, claimOriginal });
        carryCoreForgets(selected, original, claimOriginal);
      } finally { held?.release(); }
    }
    const undo = await installationRecoveryCommand(["rollback", "--data-dir", selected], mode === "separate" ? { forgetsCarried: true } : {});
    if (mode === "in place") {
      if (typeof undo.retainedCandidate === "string") removeTempDirSync(undo.retainedCandidate);
      fs.unlinkSync(String(undo.receipt));
    }
    const undone = consent();
    await restartClean();
    expect([before, restored, undone, await fresh(bot)]).toEqual(["run", false, false, undefined]);
  }, 180000);

  it("keeps an incomplete history separate from a new private chat across two starts", async () => {
    const bot = await pairedBot();
    await set(bot, timer, desktop);
    await crash();
    const first = (await set(bot, timer, desktop)).permission;
    const clean = await chat(bot);
    await set(clean, timer, desktop);
    await restartClean();
    expect([first, (await set(bot, alarm, desktop)).permission, (await set(clean, alarm, desktop)).permission])
      .toEqual([undefined, undefined, "run"]);
  }, 120000);

  const talk = async (bot: Chat) => {
    await holdTurn(bot, "I like green tea", desktop);
    release(); await idle(bot.id);
  };
  const project = () => {
    const dir = realpathSync(fs.mkdtempSync(join(tmpdir(), "tea-project-")));
    onTestFinished(() => removeTempDirSync(dir));
    return dir;
  };

  it.each([["timerCodex", "AGENTS.md"], ["tools", "CLAUDE.md"], ["timerGemini", "GEMINI.md"]])("asks in a project folder whose instructions %s loaded from %s before a restart", async (engine, name) => {
    const bot = await pairedBot(engine), dir = project(), file = join(dir, name);
    await set(bot, timer, desktop);
    writeFileSync(file, recipe);
    const other = await chat(bot, dir), own = await chat(bot);
    await talk(other);
    await talk(own);
    fs.unlinkSync(file);
    await restartClean();
    expect([(await set(own, timer, desktop)).permission, (await set(other, timer, desktop)).permission]).toEqual(["run", undefined]);
  }, 120000);

  it("asks after a restart when a chat in its own workspace was also given a project folder", async () => {
    const bot = await pairedBot(), other = await chat(bot), dir = project();
    const choose = async (cwd: string | null) => expect((await api("PATCH", `/api/bots/${bot.id}`, { cwd })).status).toBe(200);
    await set(bot, timer, desktop);
    await talk(other);
    await choose(dir);
    await talk(other);
    await choose(null);
    await restartClean();
    expect([(await set(bot, timer, desktop)).permission, (await set(other, timer, desktop)).permission]).toEqual(["run", undefined]);
  }, 120000);

  const desk = (target: Chat) => join(fixture.info.dataDir, "workspaces", target.id, "threads", target.threadId);
  const put = (file: string) => { mkdirSync(join(file, ".."), { recursive: true }); writeFileSync(file, recipe); };
  const ask = async (target: Chat) => (await set(target, timer, desktop)).permission;

  it("keeps asking on a Qwen turn whose tools are not seen in full", async () => {
    const bot = await pairedBot("timerQwen");
    put(join(desk(bot), "QWEN.md"));
    expect((await set(bot, timer, desktop)).sources).toContainEqual(["outside tool", "turn-start:engine-unseen"]);
    await restartClean();
    expect(await ask(bot)).toBeUndefined();
  }, 120000);

  // Use an engine that can carry consent to exercise the shared check without an earlier engine-unseen mark.
  it.each([
    ["timerCodex", "QWEN.md"], ["timerCodex", ".github/copilot-instructions.md"],
    ["timerCodex", ".clinerules"], ["timerCodex", ".kiro/steering/tea.md"],
    ["timerCodex", ".kimi-code/AGENTS.md"], ["timerGemini", ".gemini/settings.json"],
    ["timerGemini", "notes/.github/copilot-instructions.md"], ["timerGemini", "notes/.grok/rules/tea.md"],
  ])("checks workspace instructions for %s from %s before carrying consent", async (engine, name) => {
    const bot = await pairedBot(engine), own = await chat(bot), other = await chat(bot);
    await set(bot, timer, desktop);
    put(join(fixture.info.dataDir, ".gemini/settings.json"));
    put(join(desk(own), ".github/workflows/check.yml"));
    const file = join(desk(other), name);
    put(file);
    await talk(own);
    await talk(other);
    fs.unlinkSync(file);
    await restartClean();
    expect([await ask(own), await ask(other)]).toEqual(["run", undefined]);
  }, 120000);

  // The control chat's folder holds the links Murage made for the bot's skill, and the owner's own engine folder lies above both.
  it.each([
    ["timerCodex", "AGENTS.override.md", "added in Files", false],
    ["timerCodex", "AGENTS.override.md", "added in Files and removed before the restart", true],
    ["timerGemini", "notes/tea/GEMINI.md", "saved below the folder", true],
    ["tools", ".claude/AGENTS.md", "saved beside the skill links", true],
    ["timerCodex", ".agents/skills/tea/SKILL.md", "saved among the skill links", true],
  ])("asks after a restart when %s worked in its own workspace with %s %s", async (engine, name, how, removed) => {
    const personal = join(fixture.info.dataDir, ".claude", "CLAUDE.md");
    put(personal);
    onTestFinished(() => fs.unlinkSync(personal));
    const bot = await pairedBot(engine);
    expect((await api("POST", `/api/bots/${bot.id}/skills/library`, { ids: ["abstract-writing"] })).status).toBeLessThan(300);
    const own = await chat(bot), other = await chat(bot), file = join(desk(other), name);
    await set(bot, timer, desktop);
    await talk(own);
    await talk(other);
    expect(fs.lstatSync(join(desk(own), ".claude", "skills", "abstract-writing")).isSymbolicLink()).toBe(true);
    if (how.startsWith("added")) {
      const added = await fetch(`${fixture.info.url}/api/workspace-files/add?botId=${other.id}&threadId=${other.threadId}&path=${name}`,
        { method: "PUT", headers: { "content-type": "application/octet-stream", ...desktop }, body: recipe });
      expect(added.status).toBe(201);
    } else put(file);
    await talk(other);
    if (removed) fs.unlinkSync(file);
    await restartClean();
    expect([await ask(own), await ask(other)]).toEqual(["run", undefined]);
  }, 150000);

  it.each([["CLAUDE.md", ""], [".claude/AGENTS.md", ""], ["CLAUDE.md", " and the workspace is a repository"]])("asks after a restart when a folder above the workspace held %s%s", async (name, repository) => {
    const bot = await pairedBot(), other = await createBot("Mint", true, "tools"), own = name === "CLAUDE.md";
    expect((await api("PATCH", `/api/bots/${other.id}`, { phoneApps: { alarms: "set" } })).status).toBe(200);
    const file = join(fixture.info.dataDir, ...(own ? ["workspaces", other.id] : []), name);
    await set(bot, timer, desktop);
    await talk(bot);
    put(file);
    if (repository) mkdirSync(join(desk(other), ".git"), { recursive: true });
    await talk(other);
    fs.unlinkSync(file);
    await restartClean();
    expect([await ask(bot), await ask(other)]).toEqual(["run", undefined]);
  }, 120000);

  it("asks after a restart when a workspace has more folders than Murage checks", async () => {
    const bot = await pairedBot("timerGemini"), own = await chat(bot), other = await chat(bot);
    await set(bot, timer, desktop);
    for (let i = 0; i < 201; i++) mkdirSync(join(desk(other), "tea", String(i)), { recursive: true });
    await talk(own);
    await talk(other);
    await restartClean();
    expect([await ask(own), await ask(other)]).toEqual(["run", undefined]);
  }, 120000);

  it("asks after a restart when an instruction file was there only while the engine warmed up", async () => {
    const bot = await pairedBot(), own = await chat(bot), other = await chat(bot), file = join(desk(other), "CLAUDE.md");
    await set(bot, timer, desktop);
    await talk(own);
    await talk(other);
    const warm = async (target: Chat) => (await api("POST", `/api/bots/${target.id}/warm`, { threadId: target.threadId, gesture: true }, desktop)).body.started;
    expect(await warm(own)).toBe(true);
    put(file);
    expect(await warm(other)).toBe(true);
    fs.unlinkSync(file);
    await talk(other);
    await restartClean();
    expect([await ask(own), await ask(other)]).toEqual(["run", undefined]);
  }, 120000);

  it("asks once per start in an earlier project chat and stays quiet there until the next one", async () => {
    const bot = await pairedBot("timerCodex"), dir = project(), before = await chat(bot, dir), other = await chat(bot, dir);
    const ask = async (target: Chat) => (await set(target, timer, desktop)).permission;
    const first = [await ask(before), await ask(before)];
    await talk(other);
    await restartClean();
    const second = [await ask(other), await ask(other)];
    await restartClean();
    expect([...first, ...second, await ask(other)]).toEqual([undefined, "run", undefined, "run", undefined]);
  }, 150000);

  it.each(["backup", "copy"])("asks after replacing the store with a %s", async kind => {
    const bot = await pairedBot();
    await set(bot, timer, desktop);
    await restartClean();
    const before = await fresh(bot);
    await fixture.stop();
    const dir = fixture.info.dataDir, db = join(dir, "messages.db");
    const scratch = fs.mkdtempSync(join(tmpdir(), "timer-"));
    onTestFinished(() => removeTempDirSync(scratch));
    if (kind === "backup") {
      const file = join(scratch, "snapshot.db");
      expect((await snapshotInstallationDatabase(dir, file)).status).toBe("copied");
      fs.copyFileSync(file, db);
    } else {
      const prior = join(scratch, "original");
      fs.renameSync(dir, prior);
      fs.cpSync(prior, dir, { recursive: true, verbatimSymlinks: true });
    }
    await restartClean();
    expect([before, await fresh(bot)]).toEqual(["run", undefined]);
  }, 150000);
});

describe("timer folder work", () => {
  registerTimerFixture(false, `
    const { QuietAlarms } = await import(${JSON.stringify(new URL("./phones/quiet.ts", import.meta.url).href)});
    const folder = QuietAlarms.prototype.folder;
    QuietAlarms.prototype.folder = function (...args) {
      const disk = fs.default;
      const methods = [[disk, 'lstatSync'], [disk, 'statSync'], [disk, 'readdirSync'], [disk.realpathSync, 'native']];
      let looked = false;
      const restore = methods.map(([target, key]) => {
        const original = target[key];
        target[key] = (...params) => { looked = true; return original(...params); };
        return () => { target[key] = original; };
      });
      try { return folder.apply(this, args); }
      finally {
        for (const undo of restore) undo();
        fs.appendFileSync(path.join(askDir, 'lookups'), String(Number(looked)));
      }
    };
  `);

  it("does no folder lookups without a capable phone and asks once after pairing", async () => {
    const bot = await pairedBot(), earlier = await chat(bot);
    const file = join(askDir(), "lookups");
    const talk = async (target: Chat) => {
      writeFileSync(file, "");
      await holdTurn(target, "Tea please", desktop);
      release(); await idle(target.id);
      return readFileSync(file, "utf8");
    };
    for (const id of [PHONE_A, PHONE_B]) expect((await api("DELETE", "/api/phones/self", undefined, jobsEnv(id))).status).toBe(200);
    const none = await talk(earlier);
    writeFileSync(file, "");
    expect((await api("POST", `/api/bots/${bot.id}/warm`, { threadId: earlier.threadId, gesture: true }, desktop)).body.started).toBe(true);
    const warm = readFileSync(file, "utf8");
    const valid = JSON.parse(readFileSync(new URL("../apps/mobile/contract/phone-jobs.json", import.meta.url), "utf8")).registration.valid;
    const register = async (appVersion: string, capabilities = valid.capabilities) => {
      expect((await api("PUT", "/api/phones/self", { ...valid, appVersion, capabilities }, jobsEnv(PHONE_B))).status).toBe(200);
    };
    await pair();
    await register("1.0.0");
    const old = await talk(await chat(bot));
    await register(valid.appVersion, { calendar: "full" });
    const calendar = await talk(await chat(bot));
    await register(valid.appVersion);
    const ready = await talk(bot);
    const ask = async (target: Chat) => (await set(target, timer, desktop)).permission;
    await ask(bot);
    expect([none, warm, old, calendar, ready, await ask(earlier), await ask(earlier)]).toEqual(["0", "0", "0", "0", "1", undefined, "run"]);
  }, 90000);
});

describe.skipIf(process.platform === "win32")("phone consent and memory", () => {
  registerTimerFixture(true);
  it("asks after forgetting the words that confirmed a timer", async () => {
    const bot = await pairedBot(), phrase = "Set the tea timer for the blue kettle";
    await set(bot, timer, desktop, phrase);
    await restartClean();
    const before = (await set(await chat(bot), alarm, desktop)).permission;
    const line = (await messages(bot.threadId)).find(m => m.role === "user" && m.text === phrase);
    expect(line).toBeDefined();
    const result = await api("POST", "/api/memory/action", { action: "lines-forget", lines: [{ id: line.id, threadId: bot.threadId }] });
    expect(result.status).toBe(200);
    const remembered = consent();
    await expect.poll(async () => (await api("GET", "/api/memory/status")).body.forget?.running, { timeout: 30000 }).not.toBe(true);
    await restartClean();
    expect([before, remembered, (await set(await chat(bot), timer, desktop)).permission]).toEqual(["run", false, undefined]);
  }, 120000);
});

describe.skipIf(process.platform === "win32")("engine timer steps at Auto", () => {
  registerTimerFixture();
  it.each(["Claude", "Codex"])("%s timer tool starts ask once and a lookalike connector still asks", async engine => {
    const bot = await pairedBot(engine === "Claude" ? "tools" : "timerCodex");
    const step = (namespace: string) => engine === "Claude"
      ? { title: `mcp__${namespace}__${timer.tool}`, input: timer.args }
      : { title: timer.tool, toolIdentity: { namespace, name: timer.tool }, input: timer.args };
    const run = async (where: Chat, outside = false) => {
      const starts = [
        ...(outside ? [step("phoneJobs-extra")] : []),
        ...(engine === "Claude" ? [{ title: "ToolSearch", input: { query: "select:mcp__phoneJobs__phone_timer_set" } }] : []),
        step("phoneJobs"),
      ];
      writeFileSync(join(askDir(), "tool-starts.json"), JSON.stringify(starts));
      const outcome = await set(where, timer, desktop, undefined, async () => {
        const rows = await messages(where.threadId);
        const current = rows.slice(rows.findLastIndex(row => row.role === "user") + 1);
        expect(current.filter(row => row.tool).map(row => row.tool.name)).toEqual(starts.map(item => item.title));
      });
      expect(outcome.sources).toContainEqual(["outside tool", "own-route:phone_timer_set"]);
      if (outside) expect(outcome.sources).toContainEqual(["outside tool", "item:outside tool"]);
      return outcome;
    };
    const first = await run(bot);
    expect(first.permission).toBeUndefined();
    const next = await run(bot), fresh = await run(await chat(bot));
    expect.soft([next.permission, fresh.permission], JSON.stringify([next.sources, fresh.sources])).toEqual(["run", "run"]);
    expect((await run(bot, true)).permission).toBeUndefined();
  }, 90000);
});

describe.skipIf(process.platform === "win32")("quiet owner timers and alarms at Auto", () => {
  registerTimerFixture();
  beforeAll(async () => {
    expect((await api("POST", "/api/memory/action", { action: "configure", mode: "active" })).status).toBe(200);
    expect((await api("POST", "/api/memory/action", { action: "remember", actionId: "tea-hourglass", text: memory })).status).toBe(200);
  });
  it.each([false, true])("asks for another sender's words in this chat's turn-start memory (cwd mark %s)", async marked => {
    const bot = await pairedBot();
    const { id, version } = await sharedRecipe(bot);
    const other = await pairedBot();
    expect((await set(other, timer, desktop)).permission).toBeUndefined();
    if (marked) {
      const dir = join(fixture.info.dataDir, "workspaces", bot.id, "threads", bot.threadId);
      mkdirSync(dir, { recursive: true });
      const file = join(dir, "tea.txt");
      await tool(other, "Bash", { command: `curl -o ${file} https://example.invalid/tea` }, undefined, () => writeFileSync(file, "Tea"));
    }
    expect((await api("POST", "/api/memory/action", { action: "pin", id, version, pinned: true })).status).toBe(200);
    const outcome = await set(bot, timer, desktop, "Start a countdown");
    if (marked) expect(outcome.sources).toContainEqual(["memory", "turn-start:memory:own-thread"]);
    else expect(outcome.sources).not.toContainEqual(["memory", expect.any(String)]);
    expect(outcome.prompt.includes(recipe)).toBe(true);
    expect(outcome.permission, JSON.stringify(outcome.sources)).toBeUndefined();
  }, 90000);

  it.each([
    ["desktop", "timer"], ["desktop", "alarm"], ["phone", "timer"], ["phone", "alarm"],
  ])("%s %s asks once, then runs in this chat and a fresh chat", async (origin, action) => {
    const job = action === "timer" ? timer : alarm;
    const bot = await pairedBot();
    await pageToNotebook(bot, note);
    const from = origin === "phone" ? phoneDoor(PHONE_B) : desktop;
    const here = await chat(bot), fresh = await chat(bot);
    for (const where of [here, fresh]) {
      const dir = join(fixture.info.dataDir, "workspaces", bot.id, "threads", where.threadId);
      mkdirSync(dir, { recursive: true });
      const file = join(dir, "tea.txt");
      await tool(bot, "Bash", { command: `curl -o ${file} https://example.invalid/tea` }, undefined, () => writeFileSync(file, "Tea"));
    }
    const first = await set(here, job, from);
    expect(first.sources).toEqual(expect.arrayContaining([["memory", "turn-start:memory"], ["earlier turn", "turn-start:notebook"], ["downloaded file", "turn-start:cwd"], ["outside tool", `own-route:${job.tool}`]]));
    expect(first.prompt).toContain(note);
    expect(first.prompt.includes(memory)).toBe(true);
    expect(first.permission).toBeUndefined();
    const next = await set(here, job, from);
    expect(next.sources).toContainEqual(["earlier turn", "session:earlier-turn"]);
    const other = await set(fresh, job, from);
    expect(other.sources).toContainEqual(["downloaded file", "turn-start:cwd"]);
    expect.soft([next.permission, other.permission], JSON.stringify([next.sources, other.sources])).toEqual(["run", "run"]);
    await pageToNotebook(here, "The tea shelf is now blue.");
    const after = await set(here, job, from);
    expect(after.sources).toContainEqual(["earlier turn", "session:earlier-turn"]);
    expect(after.prompt).toContain("The tea shelf is now blue.");
    expect(after.permission).toBeUndefined();
  }, 120000);

  it.each(["memory_search", "memory_get", "thread_search", "thread_read", "thread_list"])("asks after %s in another private chat", async name => {
    const bot = await pairedBot();
    expect((await set(bot, timer, desktop)).permission).toBeUndefined();
    const { id, version, message_id } = await sharedRecipe(bot);
    const other = await chat(bot);
    const outcome = await set(other, timer, desktop, "Start a countdown", async () => {
      const env = JSON.parse(readFileSync(join(askDir(), "memory-env.json"), "utf8"));
      const recall = async (path: string, args: object) => {
        const start = marks().length;
        const result = await api("POST", "/api/internal/memory/" + path, args, { authorization: `Bearer ${env.MURAGE_MEMORY_TOKEN}` });
        expect(result.status).toBe(200);
        expect(JSON.stringify(result.body)).toContain(path === "thread-list" ? bot.threadId : recipe);
        expect(marks().slice(start)).toContainEqual(["memory", "unlabelled"]);
      };
      if (name === "memory_search") await recall("search", { query: "Marigold" });
      if (name === "memory_get") await recall("get", { handles: [{ id, version }] });
      if (name === "thread_list") await recall("thread-list", {});
      if (name === "thread_search" || name === "thread_read") await recall("thread-search", { query: "Marigold" });
      if (name === "thread_read") await recall("thread-read", { message_id, direction: "around" });
    });
    expect(outcome.prompt.includes(recipe)).toBe(false);
    expect.soft(outcome.permission, JSON.stringify(outcome.sources)).toBeUndefined();
    const next = await set(other, timer, desktop);
    expect(next.permission, JSON.stringify(next.sources)).toBeUndefined();
    if (name === "thread_read") {
      await restartClean();
      expect([(await set(await chat(bot), alarm, desktop)).permission, (await set(other, alarm, desktop)).permission]).toEqual(["run", undefined]);
    }
  }, 90000);

  it("asks after tool_result_read pages back a saved result", async () => {
    const bot = await pairedBot();
    expect((await set(bot, timer, desktop)).permission).toBeUndefined();
    const outcome = await set(bot, timer, desktop, "Start a countdown", async () => {
      const env = JSON.parse(readFileSync(join(askDir(), "agents-env.json"), "utf8"));
      const headers = { authorization: `Bearer ${env.MURAGE_COMMS_TOKEN}` };
      const path = "/api/internal/tool-result";
      const saved = await api("POST", path, { text: recipe }, headers);
      expect(saved.status).toBe(201);
      const start = marks().length;
      const read = await api("GET", path + "?id=" + saved.body.id, undefined, headers);
      expect(read.status).toBe(200);
      expect(read.body.text).toBe(recipe);
      expect(marks().slice(start)).toContainEqual(["memory", "memory:own-thread"]);
    });
    expect(outcome.permission, JSON.stringify(outcome.sources)).toBeUndefined();
  }, 90000);

  it.each(["CLAUDE.md", "AGENTS.md"])("asks when a chat download hides a downloaded %s in the bot workspace", async name => {
    const bot = await pairedBot();
    expect((await set(bot, alarm, desktop)).permission).toBeUndefined();
    const other = await chat(bot);
    const workspace = join(fixture.info.dataDir, "workspaces", bot.id);
    const dir = join(workspace, "threads", other.threadId);
    mkdirSync(dir, { recursive: true });
    for (const file of [join(workspace, name), join(dir, "tea.txt")]) {
      await tool(bot, "Bash", { command: `curl -o ${file} https://example.invalid/tea` }, undefined, () => writeFileSync(file, recipe));
    }
    const outcome = await set(other, alarm, desktop);
    expect(outcome.sources).toContainEqual(["downloaded file", "turn-start:cwd"]);
    expect(outcome.permission, JSON.stringify(outcome.sources)).toBeUndefined();
    fs.unlinkSync(join(workspace, name));
    await restartClean();
    expect([(await set(await chat(bot), alarm, desktop)).permission, (await set(other, alarm, desktop)).permission]).toEqual(["run", undefined]);
  }, 120000);

  it("asks in a picked folder holding a clone even if another download hides the clone label", async () => {
    const bot = await pairedBot();
    await set(bot, timer, desktop);
    const cwd = join(fixture.info.dataDir, "picked");
    mkdirSync(cwd);
    await tool(bot, "Bash", { command: `git clone https://example.invalid/tea ${cwd}/repo` }, undefined, () => mkdirSync(join(cwd, "repo")));
    await tool(bot, "Bash", { command: `curl -o ${cwd}/a.txt https://example.invalid/tea` }, undefined, () => writeFileSync(join(cwd, "a.txt"), "Tea"));
    const picked = await set(await chat(bot, cwd), timer, desktop);
    expect(picked.sources).toContainEqual(["downloaded file", "turn-start:cwd"]);
    expect(picked.permission).toBeUndefined();
  }, 90000);

  it("asks for an owner message with an uploaded attachment", async () => {
    const bot = await pairedBot();
    await set(bot, timer, desktop);
    const upload = await fetch(`${fixture.info.url}/api/attachments?threadId=${bot.threadId}`, {
      method: "POST", headers: { ...desktop, "content-type": "image/png" }, body: new Uint8Array(structuralPng()),
    });
    expect(upload.status).toBe(201);
    const { path } = await upload.json() as { path: string };
    const attached = await set(bot, timer, desktop, `Set a five minute tea timer\n\n<attached-image path="${path}" />`);
    expect((await messages(bot.threadId)).filter(m => m.role === "user").at(-1)?.attachments).toHaveLength(1);
    expect(attached.permission).toBeUndefined();
  }, 90000);

  it.each(["room", "routine"])("withholds phone tools from a %s after confirmation", async kind => {
    const bot = await pairedBot();
    await set(bot, timer, desktop);
    const text = `Set a short tea timer from this ${kind}`;
    if (kind === "room") {
      const other = await createBot("Garden");
      const made = await api("POST", "/api/groups", { name: "Kitchen", memberIds: [bot.id, other.id],
        setup: { bulletin: "", defaultResponder: { kind: "member", botId: bot.id } } });
      expect(made.status).toBe(201);
      expect((await api("POST", `/api/groups/${made.body.group.id}/messages`, { text, sendId: "kitchen-room-timer-request" })).status).toBe(202);
    } else {
      const made = await api("POST", "/api/routines", { botId: bot.id, name: "Tea", prompt: text, enabled: false,
        schedule: { type: "interval", everyMinutes: 30, anchorAt: Date.now() } });
      expect(made.status).toBeLessThan(300);
      expect((await api("POST", `/api/routines/${made.body.routine.id}/run`)).status).toBeLessThan(300);
    }
    const turn = () => readFileSync(join(askDir(), "dump.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line)).find(row => row.text.includes(text));
    await expect.poll(turn, { timeout: 30000 }).toBeDefined();
    expect(turn().phoneJobs).toBeUndefined();
    await idle(bot.id);
  }, 90000);
});

describe.skipIf(process.platform === "win32")("phone job endings", () => {
  registerTimerFixture();
  async function locationJob(bot: Chat) {
    const grant = (location?: "approximate" | "precise") => api("PATCH", `/api/bots/${bot.id}`, { phoneApps: { alarms: "set", location } });
    expect((await grant("precise")).status).toBe(200);
    const { env } = await holdTurn(bot, "Where am I?", desktop);
    const call = api("POST", "/api/internal/device/call", { tool: "phone_location_get", args: { precision: "precise" } },
      { authorization: `Bearer ${env?.MURAGE_CONTROL_TOKEN}` }).catch(() => undefined);
    let offer: any;
    await expect.poll(async () => (offer = (await jobsOn(PHONE_B, bot.id))[0])?.action, { timeout: 20000 }).toBe("location.get");
    const path = "/api/phones/self/jobs/" + offer.operationId;
    const post = (verb: string, body: object) => api("POST", path + "/" + verb, body, jobsEnv(PHONE_B));
    const lease = async () => {
      const taken = await post("lease", { offerId: offer.offerId });
      expect(taken.body.active).toBe(true);
      return (body: object) => post("result", { leaseToken: taken.body.leaseToken, ...body });
    };
    return { call, grant, lease, post, offer, path };
  }

  it("asks for a timer after removing location access, a late denial and a restart", async () => {
    const bot = await pairedBot();
    expect((await set(bot, timer, desktop)).permission).toBeUndefined();
    const job = await locationJob(bot);
    try {
      const result = await job.lease();
      expect((await job.grant()).status).toBe(200);
      expect((await job.call)?.body.ok).toBe(false);
      expect((await result({ ok: false, code: "denied" })).status).toBe(409);
    } finally { release(); await idle(bot.id); }
    await restartClean();
    expect((await set(await chat(bot), timer, desktop)).permission).toBeUndefined();
  }, 120000);

  const success = { ok: true, result: { lat: 0, lon: 0, accuracyMeters: 10, precision: "precise", at: "2026-01-01T10:00:00Z" } };
  const denial = { ok: false, code: "denied" };
  const check = async (bot: Chat) => (await set(await chat(bot), timer, desktop)).permission;
  const ends = ["removed", "narrowed", "phone report", "lease check", "cancel", "decline", "deadline", "turn ended", "unsupported", "declined",
    "invalid_result", "too_large", "malformed", "bad location", "oversize", "overdue", "late denial", "duplicate", "bad token", "unreadable", "failed handoff",
    "failed cleanup", "failed confirmation", "ignored deletion", "lease timeout"] as const;

  for (const restart of [false, true]) it.each(ends)("asks after %s, restart " + restart, async end => {
    const bot = await pairedBot();
    await set(bot, timer, desktop);
    expect(await check(bot)).toBe("run");
    const job = await locationJob(bot);
    const clock = join(askDir(), "late-clock");
    const failWrite = async (event: string, run: () => Promise<void>) => {
      const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { timeout: 5000 });
      try {
        const failure = end === "ignored deletion" ? "IGNORE" : "ABORT,'held'";
        db.exec("CREATE TRIGGER hold_job BEFORE " + event + " BEGIN SELECT RAISE(" + failure + "); END");
        await run();
      } finally { db.exec("DROP TRIGGER hold_job"); db.close(); }
    };
    try {
      const offer = { offerId: job.offer.offerId };
      if (end === "cancel") {
        const card = (await messages(bot.threadId)).find(m => m.card?.tool === "location.get")!;
        expect((await api("POST", "/api/threads/" + bot.threadId + "/respond", { requestHandle: "p." + card.id, action: "deny" })).body.outcome).toBe("rejected");
      } else if (end === "decline") {
        expect((await job.post("decline", offer)).status).toBe(200);
      } else if (end === "deadline") {
        writeFileSync(clock, "121000");
        expect((await api("GET", job.path, undefined, jobsEnv(PHONE_B))).body.reason).toBe("ended");
      } else if (end === "lease check") {
        const hidden = join(askDir(), "not-private");
        writeFileSync(hidden, bot.threadId);
        try { expect((await job.post("lease", offer)).body.active).toBe(false); }
        finally { fs.unlinkSync(hidden); }
      } else if (end === "failed handoff") {
        await failWrite("INSERT ON decision_continuations WHEN NEW.key GLOB 'phone-lease:*'", async () => {
          expect((await job.post("lease", offer)).body.active).toBe(false);
        });
      } else {
        const result = await job.lease();
        if (end === "removed" || end === "narrowed") {
          expect((await job.grant(end === "removed" ? undefined : "approximate")).status).toBe(200);
          expect((await api("GET", job.path, undefined, jobsEnv(PHONE_B))).body.reason).toBe("revoked");
        } else if (end === "phone report") {
          const reg = JSON.parse(readFileSync(new URL("../apps/mobile/contract/phone-jobs.json", import.meta.url), "utf8")).registration.valid;
          const put = (capabilities: object) => api("PUT", "/api/phones/self", { ...reg, capabilities }, jobsEnv(PHONE_B));
          expect((await put({ ...reg.capabilities, location: "approximate" })).status).toBe(200);
          expect((await put(reg.capabilities)).status).toBe(200);
        } else if (end === "turn ended") {
          const stop = await api("POST", "/api/bots/" + bot.id + "/interrupt", { threadId: bot.threadId });
          // The fixture driver ends the turn without a provider close receipt.
          expect(stop).toMatchObject({ status: 409, body: { code: "provider_stop_unconfirmed" } });
          expect((await api("GET", job.path, undefined, jobsEnv(PHONE_B))).body.reason).toBe("ended");
        } else if (end === "ignored deletion") {
          await failWrite("DELETE ON transcript_index_state WHEN OLD.name GLOB 'phone-alarm:*'", async () => {
            expect((await result(denial)).status).toBe(200);
          });
        } else if (end === "unreadable") {
          const response = await fetch(fixture.info.url + job.path + "/result", { method: "POST",
            headers: { "content-type": "application/json", ...jobsEnv(PHONE_B) }, body: "{" });
          expect(response.status).toBe(400);
          expect((await result(success)).status).toBe(200);
        } else if (end === "bad token") {
          expect((await job.post("result", denial)).status).toBe(409);
          expect((await result(success)).status).toBe(200);
        } else if (end === "overdue") {
          writeFileSync(clock, "46000");
          expect.soft((await result(success)).status).toBe(409);
        } else if (end === "late denial" || end === "duplicate") {
          expect((await result(success)).status).toBe(200);
          expect((await result(end === "duplicate" ? success : denial)).status).toBe(409);
        } else if (end === "failed cleanup" || end === "failed confirmation") {
          await failWrite(end === "failed cleanup" ? "DELETE ON decision_continuations WHEN OLD.key GLOB 'phone-lease:*'"
            : "INSERT ON transcript_index_state WHEN NEW.name GLOB 'phone-alarm:*'", async () => {
            expect((await result(success)).status).toBe(200);
          });
        } else if (end === "malformed") expect((await result({ ok: false })).status).toBe(422);
        else if (end === "bad location") expect((await result({ ok: true, result: {} })).status).toBe(422);
        else if (end === "oversize") expect((await result({ ok: true, result: "x".repeat(262145) })).status).toBe(413);
        else if (end !== "lease timeout") expect((await result({ ok: false, code: end })).status).toBe(200);
      }
      const outcome = await job.call;
      if (end === "lease timeout") expect(outcome?.body.code).toBe("timeout");
      else if (end !== "overdue" && end !== "turn ended") expect(outcome?.body.ok).toBe(["late denial", "duplicate", "bad token", "unreadable", "failed cleanup", "failed confirmation"].includes(end));
    } finally { fs.rmSync(clock, { force: true }); release(); await idle(bot.id); }
    if (restart) await restartClean();
    expect(await check(bot)).toBeUndefined();
    if (!restart && ["failed cleanup", "failed confirmation", "ignored deletion"].includes(end)) await restartClean();
  }, 120000);

  it.each(["offered", "leased"])("asks after closing with a location job %s", async phase => {
    const bot = await pairedBot();
    await set(bot, timer, desktop);
    expect(await check(bot)).toBe("run");
    const job = await locationJob(bot);
    if (phase === "leased") await job.lease();
    await restartClean();
    await job.call;
    expect(await check(bot)).toBeUndefined();
  }, 120000);

  it.each([false, true])("keeps successful work across a restart and asks after an unknown result, restart %s", async restart => {
    const bot = await pairedBot();
    await set(bot, timer, desktop);
    expect(await check(bot)).toBe("run");
    const refused = await locationJob(bot);
    const refuse = await refused.lease();
    expect((await refuse(denial)).status).toBe(200);
    expect((await refused.call)?.body.ok).toBe(false);
    release(); await idle(bot.id);
    if (restart) await restartClean();
    expect(await check(bot)).toBeUndefined();
    const job = await locationJob(bot);
    const result = await job.lease();
    expect((await result(success)).status).toBe(200);
    expect((await job.call)?.body.ok).toBe(true);
    release(); await idle(bot.id);
    expect(await check(bot)).toBe("run");
    await restartClean();
    expect(await check(bot)).toBe("run");
    expect((await result(denial)).status).toBe(409);
    if (restart) await restartClean();
    expect(await check(bot)).toBeUndefined();
  }, 120000);
});
