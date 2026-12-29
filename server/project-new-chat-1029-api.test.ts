// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// A project turn the owner's own message started may open a new chat for a hand-off (destination "new"). A turn started by a routine, a
// guest, a channel, a shared phone or another bot may not: it is told so at the tool call and nothing is queued. Real server and doors, the
// isolated fake Claude CLI, and the real delegate route with each turn's own credential.
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createProxyHandler } from "../companion/src/proxy.ts";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { MCP_ACCESS_FILE } from "./mcp-access.ts";
import { raiseLevel } from "./testing/raise-level.ts";
import { withTurnSecrets } from "./testing/fixture-dump.ts";

type Turn = { pid: number; promptWallMs: number; prompt: unknown; mcpConfig: { mcpServers: { agents?: { env: Record<string, string> } } } };
type Headers = Record<string, string>;
let fixture: VerificationServer, door: Server, doorUrl = "", desktop: Headers = {}, model = "", sequence = 0;

async function request(url: string, method: string, headers: Headers, body?: unknown) {
  const response = await fetch(url, { method, signal: AbortSignal.timeout(20_000), headers: { ...headers, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: response.status, body: await response.json() as any };
}
async function api(method: string, path: string, body?: unknown) {
  const answer = await request(fixture.info.url + path, method, desktop, body);
  expect(answer.status, `${method} ${path} ${JSON.stringify(answer.body).slice(0, 300)}`).toBeLessThan(300);
  return answer.body;
}
const envOf = (turn: Turn) => turn.mcpConfig?.mcpServers.agents?.env ?? {};
function findTurn(matches: (env: Record<string, string>) => boolean, after = 0): Turn | undefined {
  const log = fixture.fixtureDumpLogPath;
  return existsSync(log) ? readFileSync(log, "utf8").trimEnd().split("\n").map(line => withTurnSecrets(JSON.parse(line) as Turn))
    .findLast(turn => turn.promptWallMs > after && matches(envOf(turn))) : undefined;
}
async function waitForTurn(matches: (env: Record<string, string>) => boolean, after = 0): Promise<Turn> {
  await expect.poll(() => Boolean(findTurn(matches, after)), { timeout: 30_000 }).toBe(true);
  return findTurn(matches, after)!;
}
const turnOn = (threadId: string, after = 0) => waitForTurn(env => env.MURAGE_THREAD_ID === threadId, after);
const finish = (turn: Turn) => writeFileSync(join(fixture.fixtureFinishGateDir, String(turn.pid)), "finish");
function handOff(turn: Turn, toBotId: string, message: string, extra: Record<string, unknown> = { destination: "new" }) {
  const env = envOf(turn);
  return request(fixture.info.url + "/api/internal/delegate-bot", "POST", { authorization: "Bearer " + env.MURAGE_COMMS_TOKEN },
    { fromBotId: env.MURAGE_BOT_ID, fromThreadId: env.MURAGE_THREAD_ID, toBotId, message, ...extra });
}
async function bot(name: string) {
  const id = (await api("POST", "/api/bots", { name, modelSelection: { instanceId: "verification", model } })).bot.id as string;
  await api("PATCH", "/api/bots/" + id, { computer: "off", browser: false, composio: false, autoReview: "off" });
  return id;
}
async function project(label: string, lead?: string) {
  const members = [lead ?? await bot("Lead " + label), await bot("First " + label), await bot("Second " + label)];
  const group = (await api("POST", "/api/groups", { name: label, memberIds: members, channelProject: { goal: label },
    setup: { bulletin: "", defaultResponder: { kind: "member", botId: members[0] } } })).group as { id: string; threadId: string };
  return { ...group, path: "/api/groups/" + group.id, members, stop: () => api("POST", `/api/groups/${group.id}/project/control/stop`, {}) };
}
const freshChats = async (botId: string) => ((await api("GET", "/api/bots?messages=0")).bots.find((row: any) => row.id === botId).tasks as any[])
  .map(task => String(task.threadId)).filter(id => /^ho-[0-9a-f]{24}$/.test(id));
const messages = async (threadId: string) => (await api("GET", `/api/threads/${threadId}/messages?limit=100`)).messages as any[];
function queuedTo(botId: string) {
  const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { timeout: 10_000 });
  try {
    return Number(db.prepare("SELECT (SELECT count(*) FROM pending_delegations WHERE to_bot_id = ?1) + (SELECT count(*) FROM room_requests WHERE to_bot_id = ?1) AS n").get(botId)!.n);
  } finally { db.close(); }
}
/** Told why, and how to hand the work over in this same turn. Nothing is queued. */
async function expectRefused(turn: Turn, toBotId: string, shared = false) {
  expect(await handOff(turn, toBotId, "Open a new chat")).toEqual({ status: 200, body: {
    error: shared
      ? "nothing was handed over yet, because in a project a new chat opens only in a turn the owner's own message started, and only for a bot that is not shared with other teams. Hand it off again now, in this turn, with the same bot and message and no destination: a project member normally gets a thread of its own for each task. Do this for every hand-off that got this answer before you tell the owner it is queued"
      : expect.stringMatching(/^nothing was handed over yet, because in a project a new chat opens only in a turn the owner's own message started.*Hand it off again now, in this turn.*no destination/),
  } });
  // a forged proof in the request changes nothing
  expect((await handOff(turn, toBotId, "Open a new chat", { destination: "new", freshRooted: true, freshKey: "k", ownerPackAuthority: true, packAuthority: { inputMessageId: "m" } })).body.error)
    .toMatch(/^nothing was handed over yet/);
  expect(queuedTo(toBotId)).toBe(0);
  expect(await freshChats(toBotId)).toEqual([]);
}

beforeAll(async () => {
  fixture = await launchVerificationServer(process.env, undefined, { dumpLog: true, env: { FAKE_CLAUDE_MODE: "hang", FAKE_CLAUDE_DUMP_EACH_TURN: "1" }, instrumentationSource: `
    const fs = await import("node:fs"), path = await import("node:path");
    process.env.FAKE_TELEGRAM_DIR = path.join(process.env.MURAGE_DATA_DIR, "telegram-fixture");
    fs.mkdirSync(process.env.FAKE_TELEGRAM_DIR, { recursive: true });
    await import(${JSON.stringify(new URL("./testing/telegram-fetch-preload.mjs", import.meta.url).href)});
    const at = file => path.join(process.env.MURAGE_DATA_DIR, file);
    globalThis.pauseDelivery = async stage => {
      if (stage === "submit" && fs.existsSync(at("paused-resume")) && !fs.existsSync(at("done-resume"))) fs.writeFileSync(at("resumed"), "");
      if (!fs.existsSync(at("hold-" + stage))) return;
      fs.renameSync(at("hold-" + stage), at("paused-" + stage));
      while (!fs.existsSync(at("release-" + stage))) await new Promise(resolve => setTimeout(resolve, 20));
    };
    globalThis.fixtureCut = point => {
      if (!fs.existsSync(at(point))) return;
      fs.unlinkSync(at(point));
      if (point === "redispatch") throw new Error("MEMORY_CONTEXT_REVOKED");
      process.exit(83);
    };
    // A turn nobody proved the owner started is not even given the hand-off tool. That guard is taken out here, so the guest, shared phone and
    // channel rows below ask the one behind it: the route must refuse such a turn by itself.
    const { registerHooks } = await import("node:module");
    registerHooks({ load(url, context, next) {
      if (url.endsWith("/server/handoff-dispatch.ts")) {
        const source = fs.readFileSync(new URL(url), "utf8");
        const anchor = "await h.startTurn(target.id, text, {";
        if (source.split(anchor).length !== 2) throw Error("start moved");
        return { format: "module-typescript", shortCircuit: true, source: source.replace(anchor, 'globalThis.fixtureCut("created"); ' + anchor) };
      }
      if (!url.endsWith("/server/index.ts")) return next(url, context);
      let source = fs.readFileSync(new URL(url), "utf8"), guard = "agentsMcp === true && !memoryLastResort && !roomUnproven)";
      for (const [stage, anchor] of Object.entries({
        prompt: "const dlg = opts?.delegationRun;",
        resume: "      assertWorkResume(threadId);",
        submit: "const validateDirectSubmission = () => {",
      })) {
        if (source.split(anchor).length !== 2) throw Error(stage + " moved");
        source = source.replace(anchor, 'if (opts?.delegationRun) await globalThis.pauseDelivery("' + stage + '"); ' + anchor);
      }
      for (const [point, anchor] of Object.entries({
        redispatch: "const roomOutsideMark = turnOutsideMark(threadId);",
        reply: "handoff.settled = true;",
        parent: "for (const step of after) step();",
        room: '}, { op: "project-handoff-publish", busyMs: BACKGROUND_BUSY_MS });',
        desk: "const row = handoffRequest(database(), item.id);",
        published: "if (published) {",
        started: "if (stamped?.groupId) roomRequestsChanged(stamped.groupId, stamped.returnThreadId ?? null);",
      })) {
        if (source.split(anchor).length !== 2) throw Error("cut moved: " + point);
        const cut = ' globalThis.fixtureCut("' + point + '");';
        source = source.replace(anchor, point === "room" ? cut + anchor : point === "started" ? anchor + " if (stamped)" + cut : anchor + cut);
      }
      if (source.split(guard).length !== 2) throw Error("the mount guard moved");
      return { format: "module-typescript", shortCircuit: true, source: source.replace(guard, "agentsMcp === true && !memoryLastResort)")
        // writes down what a browser card would be settled by, for each running turn
        + "\\nsetInterval(() => { const file = process.env.MURAGE_DATA_DIR + '/card-text.json'; process.getBuiltinModule('node:fs').writeFileSync(file + '.new', JSON.stringify(Object.fromEntries([...internalTurnOwners.keys()].map(id => [id, ownerApprovalInstruction(id)?.text ?? null])))); process.getBuiltinModule('node:fs').renameSync(file + '.new', file); }, 100).unref();\\n" };
    } });
    const { Store } = await import(${JSON.stringify(new URL("./store.ts", import.meta.url).href)});
    const seed = new Store(() => ({ instanceId: "verification", model: "claude-sonnet-5" }));
    if (!seed.bots.some(bot => bot.name === "Held worker")) seed.createBot({ name: "Held worker", section: "Studio" }, { seedMessages: false,
      staged: { rev: 1, at: Date.now(), generation: "initial", reason: "outside", byThreadId: "original", byBotId: "creator",
        intended: { autoApprove: false, fullAccess: false, noLimits: false, lead: false }, heldWork: [] } });
  ` });
  desktop = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await request(fixture.info.url + "/api/desktop-secret", "GET", {})).body.secret };
  model = (await api("GET", "/api/instances")).instances.find((row: any) => row.instanceId === "verification").models.options[0].id;
  door = createServer(createProxyHandler({ harnessPort: Number(new URL(fixture.info.url).port), companionToken: String(process.env.MURAGE_TEST_DOOR_TOKEN),
    redeem: () => ({ error: "unused" }), serverName: () => "Fixture",
    authenticate: given => given === "own" || given === "demo" ? { id: `${given}-phone`, cloudDesktopAccess: false, ...(given === "demo" ? { demo: true } : {}) } : null } as Parameters<typeof createProxyHandler>[0]));
  await new Promise<void>(done => door.listen(0, "127.0.0.1", done));
  doorUrl = `http://127.0.0.1:${(door.address() as AddressInfo).port}`;
}, 120_000);
afterAll(async () => { door?.closeAllConnections(); door?.close(); await fixture?.close(); });

describe("the owner's own message started the project turn", () => {
  it("the proof settles no browser card: a project turn still names no site for the owner, their own chat still does", async () => {
    const { path, threadId, members: [lead], stop } = await project("Cards");
    const cardText = () => JSON.parse(readFileSync(join(fixture.info.dataDir, "card-text.json"), "utf8")) as Record<string, string | null>;
    try {
      const own = (await api("GET", "/api/bots?messages=0")).bots.find((row: any) => row.id === lead).threadId as string;
      await api("POST", `/api/bots/${lead}/messages`, { text: "Open example.com" });
      const direct = await turnOn(own);
      await expect.poll(() => cardText()[own]).toBe("Open example.com");
      finish(direct);
      await api("POST", path + "/messages", { text: "Open example.com" });
      await turnOn(threadId);
      await expect.poll(() => threadId in cardText()).toBe(true);
      expect(cardText()[threadId]).toBeNull();
    } finally { await stop(); }
  }, 90_000);
  it("the hand-off runs in a new chat of the teammate, its result comes back to the project, and the follow-up turn may not open another", async () => {
    const { path, threadId, members: [, first, second], stop } = await project("Owner");
    try {
      await api("POST", path + "/messages", { text: "Start the owner's work" });
      const root = await turnOn(threadId);
      expect(await handOff(root, first, "Work in a chat of its own")).toMatchObject({ status: 200, body: { queued: true, taskId: expect.any(String) } });
      finish(root);
      const worker = await waitForTurn(env => env.MURAGE_BOT_ID === first);
      const chat = envOf(worker).MURAGE_THREAD_ID;
      expect(await freshChats(first)).toEqual([chat]);
      expect((await messages(chat)).some(row => String(row.text ?? "").includes("Work in a chat of its own"))).toBe(true);
      const row = (await api("GET", "/api/bots?messages=0")).bots.find((item: any) => item.id === first);
      expect(row.threadId).not.toBe(chat);
      expect((await messages(row.threadId)).some(item => String(item.text ?? "").includes("Work in a chat of its own"))).toBe(false);
      // the new chat is the teammate's own, outside the project: from there it reaches only the bots it reaches anyway, and it opens nothing
      expect(await handOff(worker, second, "Onward")).toEqual({ status: 403, body: { error: "This bot cannot be reached from here." } });
      expect(await freshChats(second)).toEqual([]);
      finish(worker);
      const wake = await turnOn(threadId, root.promptWallMs);
      expect(JSON.stringify(wake.prompt)).toContain("Fixture turn finished.");
      await expectRefused(wake, second);
      expect(await freshChats(first)).toEqual([chat]);
    } finally { await stop(); }
  }, 120_000);

  it("a message from the owner's own paired phone counts as the owner's", async () => {
    const { path, threadId, members: [, first], stop } = await project("Own phone");
    try {
      expect((await request(doorUrl + path + "/messages", "POST", { authorization: "Bearer own" }, { text: "Start from my phone" })).status).toBe(202);
      const root = await turnOn(threadId);
      expect(await handOff(root, first, "Phone work")).toMatchObject({ status: 200, body: { queued: true } });
      finish(root);
      const worker = await waitForTurn(env => env.MURAGE_BOT_ID === first);
      expect(await freshChats(first)).toEqual([envOf(worker).MURAGE_THREAD_ID]);
      expect(JSON.stringify(worker.prompt)).toContain("Phone work");
    } finally { await stop(); }
  }, 90_000);

  it("a teammate shared with other teams keeps the project's work in the project: refused at the tool call, and the ordinary hand-off goes through", async () => {
    const { path, threadId, members: [, first], stop } = await project("Shared teammate");
    try {
      await api("PATCH", `/api/bots/${first}/sharing`, { mode: "all" });
      await api("POST", path + "/messages", { text: "Start with a shared teammate" });
      const root = await turnOn(threadId);
      await expectRefused(root, first, true);
      const ordinary = await handOff(root, first, "Ordinary work", {});
      expect(ordinary).toMatchObject({ status: 200, body: { queued: true } });
      finish(root);
      const worker = await turnOn("handoff-" + ordinary.body.taskId);
      expect(envOf(worker).MURAGE_BOT_ID).toBe(first);
      expect(JSON.stringify(worker.prompt)).toContain("Ordinary work");
      expect(await freshChats(first)).toEqual([]);
    } finally { await stop(); }
  }, 90_000);

  it.each(["enabled", "enabled then disabled"])("sharing %s before publication keeps a new hand-off out of the teammate's private chat", async change => {
    const { path, threadId, members: [, first], stop } = await project("Sharing changed");
    try {
      await api("POST", path + "/messages", { text: "Start the work" });
      const root = await turnOn(threadId);
      expect((await handOff(root, first, "Private destination")).body.queued).toBe(true);
      await api("PATCH", "/api/bots/" + first + "/sharing", { mode: "all" });
      if (change === "enabled then disabled") await api("PATCH", "/api/bots/" + first + "/sharing", { mode: "none" });
      finish(root);
      await expect.poll(async () => (await messages(threadId)).some(row => row.tool?.ok === false) || (await freshChats(first)).length > 0, { timeout: 20_000 }).toBe(true);
      expect(await freshChats(first)).toEqual([]);
      expect(queuedTo(first)).toBe(0);
    } finally { await stop(); }
  }, 90_000);

  it("a hand-off is dropped with the turn when the owner stops the project before the reply ends", async () => {
    const { path, threadId, members: [, first], stop } = await project("Stopped");
    await api("POST", path + "/messages", { text: "Start and stop" });
    expect(await handOff(await turnOn(threadId), first, "Never starts")).toMatchObject({ status: 200, body: { queued: true } });
    await stop();
    await new Promise(done => setTimeout(done, 2_000));
    expect(findTurn(env => env.MURAGE_BOT_ID === first)).toBeUndefined();
    expect(await freshChats(first)).toEqual([]);
  }, 90_000);
});

describe("anything else started the project turn", () => {
  it("a routine", async () => {
    const { id, threadId, members: [lead, first], stop } = await project("Routine");
    try {
      const { routine } = await api("POST", "/api/routines", { botId: lead, name: "Project check", prompt: "Check the project.", target: "room-goal", groupId: id, enabled: false,
        schedule: { type: "interval", everyMinutes: 60, anchorAt: Date.now() } });
      await api("POST", `/api/routines/${routine.id}/run`, {});
      await expectRefused(await turnOn(threadId), first);
    } finally { await stop(); }
  }, 90_000);

  it("a guest", async () => {
    const { path, threadId, members: [, first], stop } = await project("Guest");
    try {
      const key = readFileSync(join(fixture.info.dataDir, MCP_ACCESS_FILE), "utf8").trim();
      expect((await request(fixture.info.url + path + "/messages", "POST", { "x-test-bare-loopback": "1", authorization: `Bearer ${key}` }, { text: "Start as a guest" })).status).toBe(202);
      await expectRefused(await turnOn(threadId), first);
    } finally { await stop(); }
  }, 90_000);

  it("a shared phone", async () => {
    const { path, threadId, members: [, first], stop } = await project("Shared phone");
    try {
      expect((await request(doorUrl + path + "/messages", "POST", { authorization: "Bearer demo" }, { text: "Start from a shared phone" })).status).toBe(202);
      await expectRefused(await turnOn(threadId), first);
    } finally { await stop(); }
  }, 90_000);

  it("another bot", async () => {
    const { path, threadId, members: [, first, second], stop } = await project("Teammate");
    try {
      await api("POST", path + "/messages", { text: "Start the teammate" });
      const root = await turnOn(threadId);
      const accepted = await handOff(root, first, "Ordinary work", {});
      expect(accepted).toMatchObject({ status: 200, body: { queued: true } });
      finish(root);
      await expectRefused(await turnOn("handoff-" + accepted.body.taskId), second);
    } finally { await stop(); }
  }, 90_000);

  it.skipIf(process.platform !== "linux")("a channel", async () => {
    const dir = join(fixture.info.dataDir, "telegram-fixture");
    mkdirSync(dir, { recursive: true });
    const arrive = (text: string) => {
      const id = ++sequence;
      writeFileSync(join(dir, "next"), JSON.stringify([{ update_id: id, message: { message_id: id, date: 1700000000 + id, text, from: { id: 7, is_bot: false }, chat: { id: 7, type: "private" } } }]));
      renameSync(join(dir, "next"), join(dir, "updates.json"));
    };
    const chief = await bot("Guide");
    await api("PATCH", "/api/bots/" + chief, { chiefOfStaff: true, chiefScope: "workspace" });
    await api("PATCH", "/api/config", { telegram: { botToken: "123:" + "a".repeat(34) } });
    arrive("/pair " + (await api("POST", "/api/telegram/pair", { targetBotId: chief })).code);
    let binding: any;
    await expect.poll(async () => binding = (await api("POST", "/api/memory/action", { action: "humans" })).bindings[0], { timeout: 30_000 }).toBeTruthy();
    await api("POST", "/api/memory/action", { action: "human-link", bindingId: binding.id, expectedRevision: binding.revision, as: "owner" });
    const { threadId, members: [, first], stop } = await project("Harbour", chief);
    try {
      arrive("Harbour: start from the channel");
      await expectRefused(await turnOn(threadId), first);
    } finally { await stop(); }
  }, 120_000);
});

it("a formerly shared teammate gets the ordinary hand-off after the new chat is refused", async () => {
  const { path, threadId, members: [, first], stop } = await project("Formerly shared");
  try {
    for (const mode of ["all", "none"]) await api("PATCH", "/api/bots/" + first + "/sharing", { mode });
    await api("POST", path + "/messages", { text: "Open a new chat" });
    const root = await turnOn(threadId);
    await expectRefused(root, first, true);
    const ordinary = await handOff(root, first, "Work after sharing", {});
    expect(ordinary).toMatchObject({ status: 200, body: { queued: true } });
    finish(root);
    const worker = await turnOn("handoff-" + ordinary.body.taskId);
    expect(envOf(worker).MURAGE_BOT_ID).toBe(first);
    expect((await messages(threadId)).filter(row => row.tool?.ok === false).map(row => row.tool.errorDetails)).toEqual([]);
    expect(await freshChats(first)).toEqual([]);
    expect(JSON.stringify(worker.prompt)).toContain("Work after sharing");
    finish(worker);
    expect(JSON.stringify((await turnOn(threadId, root.promptWallMs)).prompt)).toContain("Fixture turn finished.");
  } finally { await stop(); }
}, 90_000);

async function unlimitedProject(label: string) {
  const lead = await bot("Lead " + label);
  expect((await raiseLevel((method, path, body) => request(fixture.info.url + path, method, desktop, body), lead,
    { noLimits: true, acknowledgeNoLimits: true })).status).toBe(200);
  return project(label, lead);
}

it("sharing returns while a No limits hand-off waits behind three chats", async () => {
  const { path, threadId, members: [, first], stop } = await unlimitedProject("Busy");
  const target = "/api/bots/" + first;
  const busy: Turn[] = [];
  const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true, timeout: 10_000 });
  try {
    await api("PATCH", target + "/sharing", { mode: "none" });
    for (let i = 0; i < 3; i++) {
      const chat = (await api("POST", target + "/tasks", { title: "Work " + i })).task.threadId;
      await api("POST", target + "/messages", { text: "Stay busy", threadId: chat });
      busy.push(await turnOn(chat));
    }
    await api("POST", path + "/messages", { text: "Start the work" });
    const root = await turnOn(threadId);
    const sent = await handOff(root, first, "Private project work");
    expect(sent.body.queued).toBe(true);
    finish(root);
    const pending = db.prepare("SELECT phase, json_extract(item,'$.executionAudience.admission.kind') AS admission FROM pending_delegations WHERE id=?");
    await expect.poll(() => pending.get(sent.body.taskId), { timeout: 20_000 }).toMatchObject({ phase: "busy", admission: "owner-no-limits-admitted" });
    expect(await freshChats(first)).toEqual([]);
    await api("PATCH", target + "/sharing", { mode: "all" });
    finish(busy.pop()!);
    const failures = async () => (await messages(threadId)).filter(row => row.tool?.ok === false);
    await expect.poll(async () => (await failures()).length || (await freshChats(first)).length, { timeout: 30_000 }).toBeGreaterThan(0);
    expect(await freshChats(first)).toEqual([]);
    expect(await failures()).toEqual([expect.objectContaining({ tool: expect.objectContaining({ name: expect.stringMatching(/^Delegation to @.* canceled:/) }) })]);
    expect(pending.get(sent.body.taskId)).toBeUndefined();
    expect(findTurn(env => env.MURAGE_BOT_ID === first && env.MURAGE_THREAD_ID.startsWith("ho-"))).toBeUndefined();
  } finally { db.close(); busy.forEach(finish); await stop(); }
}, 90_000);

it.each(["prompt", "resume", "submit"])("sharing changes during No limits delivery before %s", async stage => {
  const { path, threadId, members: [, first], stop } = await unlimitedProject(stage);
  const file = (name: string) => join(fixture.info.dataDir, name + "-" + stage);
  try {
    await api("POST", path + "/messages", { text: "Start the work" });
    const root = await turnOn(threadId);
    expect((await handOff(root, first, "Private task")).body.queued).toBe(true);
    writeFileSync(file("hold"), "");
    finish(root);
    await expect.poll(() => existsSync(file("paused")), { timeout: 20_000 }).toBe(true);
    await api("PATCH", "/api/bots/" + first + "/sharing", { mode: "all" });
    writeFileSync(file("release"), "");
    const started = () => !!findTurn(env => env.MURAGE_BOT_ID === first);
    await expect.poll(async () => started() || (await messages(threadId)).some(row => row.tool?.ok === false), { timeout: 30_000 }).toBe(true);
    if (stage === "prompt") {
      const [chat] = await freshChats(first);
      if (chat) expect((await messages(chat)).some(row => row.text?.includes("Private task"))).toBe(false);
    }
    if (stage === "resume") expect(existsSync(join(fixture.info.dataDir, "resumed"))).toBe(false);
    expect(started()).toBe(false);
  } finally { writeFileSync(file("release"), ""); writeFileSync(file("done"), ""); await stop(); }
}, 90_000);

it("a staged teammate gets the requested new chat at release", async () => {
  const sender = await bot("Sender");
  await api("PATCH", "/api/bots/" + sender, { section: "Studio" });
  const path = "/api/bots/" + sender;
  const { threadId } = (await api("GET", path)).bot;
  const held = (await api("GET", "/api/bots?messages=0")).bots.find((row: any) => row.name === "Held worker");
  try {
    await api("POST", path + "/messages", { text: "Start the held work in a new chat" });
    const root = await turnOn(threadId);
    expect(await handOff(root, held.id, "Held work")).toMatchObject({ status: 200, body: { held: true } });
    expect(await freshChats(held.id)).toEqual([]);
    finish(root);
    await expect.poll(async () => (await messages(threadId)).some(row => row.text === "Fixture turn finished."), { timeout: 20_000 }).toBe(true);
    const review = "/api/bots/" + held.id + "/review";
    await api("POST", review, { action: "activate", seen: { renderer: "bot-review@1", digest: (await api("GET", review)).digest } });
    const worker = await waitForTurn(env => env.MURAGE_BOT_ID === held.id);
    finish(worker);
    expect(await freshChats(held.id)).toEqual([envOf(worker).MURAGE_THREAD_ID]);
    expect(JSON.stringify(worker.prompt)).toContain("Held work");
  } finally { await api("POST", path + "/interrupt", { threadId }); }
}, 90_000);

it("queued owner and guest turns keep their own origin in a mixed project", async () => {
  const { path, threadId, members: [lead, first], stop } = await project("Mixed");
  try {
    await api("POST", path + "/messages", { text: "Start work" });
    const opening = await turnOn(threadId);
    const guest = await request(doorUrl + path + "/messages", "POST", { authorization: "Bearer demo" },
      { text: "Guest in line", responderId: lead, sendId: crypto.randomUUID() });
    expect(guest.body.queued).toBe(true);
    expect((await api("POST", path + "/messages", { text: "Owner in line", responderId: lead, sendId: crypto.randomUUID() })).queued).toBe(true);
    finish(opening);
    const next = await turnOn(threadId, opening.promptWallMs);
    expect(JSON.stringify(next.prompt)).toContain("Guest in line");
    await expectRefused(next, first);
    finish(next);
    const owner = await turnOn(threadId, next.promptWallMs);
    expect(JSON.stringify(owner.prompt)).toContain("Owner in line");
    expect(await handOff(owner, first, "Queued work")).toMatchObject({ status: 200, body: { queued: true } });
  } finally { await stop(); }
}, 120_000);

it("memory redispatch still answers the original owner line", async () => {
  const { path, threadId, members: [, first], stop } = await project("Redispatch");
  try {
    writeFileSync(join(fixture.info.dataDir, "redispatch"), "");
    await api("POST", path + "/messages", { text: "Please try this work" });
    const root = await turnOn(threadId);
    expect(readFileSync(fixture.info.logPath, "utf8")).toContain("re-preparing (1 of");
    expect(await handOff(root, first, "Retried work")).toMatchObject({ status: 200, body: { queued: true } });
  } finally { await stop(); }
}, 90_000);

it("an answered card does not borrow the owner's opening line", async () => {
  const { path, threadId, members: [lead, first], stop } = await project("Answered");
  try {
    await api("POST", path + "/messages", { text: "Start this work" });
    const root = await turnOn(threadId);
    const card = await request(fixture.info.url + "/api/internal/request-credential", "POST", { authorization: "Bearer " + envOf(root).MURAGE_COMMS_TOKEN },
      { fromBotId: lead, fromThreadId: threadId, credentialId: "xaiApiKey" });
    expect(card.status).toBe(201);
    finish(root);
    await expect.poll(async () => (await api("GET", "/api/bots?messages=0")).bots.find((row: any) => row.id === lead).busy, { timeout: 25_000 }).toBe(false);
    expect(await api("POST", `/api/bots/${lead}/secret-cards/${card.body.messageId}/dismiss`, { threadId })).toMatchObject({ dismissed: true, resumed: true });
    const resumed = await turnOn(threadId, root.promptWallMs);
    expect(JSON.stringify(resumed.prompt)).toContain("Murage credential update");
    await expectRefused(resumed, first);
  } finally { await stop(); }
}, 90_000);

it.each(["Compare both drafts", "Open two new chats to compare both drafts"])("per-call destinations carry no owner count — %s", async text => {
  const { path, threadId, members: [, first], stop } = await project("Counts");
  try {
    await api("POST", path + "/messages", { text });
    const root = await turnOn(threadId);
    const ids = new Set<string>();
    for (const message of ["Compare draft A", "Compare draft B"]) {
      const result = await handOff(root, first, message);
      expect(result.body.queued).toBe(true);
      ids.add(result.body.taskId);
    }
    expect(ids.size).toBe(2);
    finish(root);
    const worker = await waitForTurn(env => env.MURAGE_BOT_ID === first);
    finish(worker);
    const next = await waitForTurn(env => env.MURAGE_BOT_ID === first && env.MURAGE_THREAD_ID !== envOf(worker).MURAGE_THREAD_ID);
    finish(next);
    expect((await freshChats(first)).sort()).toEqual([envOf(worker).MURAGE_THREAD_ID, envOf(next).MURAGE_THREAD_ID].sort());
  } finally { await stop(); }
}, 90_000);

async function restart() {
  await fixture.restart();
  desktop = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await request(fixture.info.url + "/api/desktop-secret", "GET", {})).body.secret };
}

it.each(["accepted", "card", "reply", "parent", "room", "desk", "published-room", "published-desk", "published-created", "published-started"])("project hand-off cut at %s", async point => {
  const { path, threadId, members: [lead, first], stop } = await project("Cut " + point);
  const published = point.startsWith("published-");
  const notice = async () => (await messages(threadId)).filter(row => row.tool?.name === "The hand-off did not start before Murage restarted.");
  if (point === "card") await api("PATCH", "/api/bots/" + lead, { approvePeerComms: true, alwaysAllow: [] });
  await api("POST", path + "/messages", { text: "Start the work" });
  const root = await turnOn(threadId);
  const sent = await handOff(root, first, "Work at " + point, point.endsWith("room") ? {} : { destination: "new" });
  expect(sent.body.queued).toBe(true);
  if (point === "accepted" || point === "card") {
    if (point === "card") {
      finish(root);
      await expect.poll(async () => (await messages(threadId)).some(row => row.card?.tool === "delegate_bot" && !row.card.answered), { timeout: 20_000 }).toBe(true);
      await expect.poll(async () => (await messages(threadId)).some(row => row.text === "Fixture turn finished."), { timeout: 20_000 }).toBe(true);
    }
    fixture.child.kill("SIGKILL");
    await expect.poll(() => fixture.child.signalCode).toBe("SIGKILL");
    if (point === "accepted") finish(root);
  } else {
    writeFileSync(join(fixture.info.dataDir, point === "published-created" || point === "published-started" ? point.slice(10) : published ? "published" : point), "");
    finish(root);
    await expect.poll(() => fixture.child.exitCode, { timeout: 30_000 }).toBe(83);
  }
  await restart();
  try {
    if (published) {
      const started = () => findTurn(env => env.MURAGE_BOT_ID === first);
      const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true });
      try {
        const state = db.prepare("SELECT state FROM room_requests WHERE id=?");
        await expect.poll(() => !!started() || state.get(sent.body.taskId)?.state === "cancelled", { timeout: 30_000 }).toBe(true);
        expect(state.get(sent.body.taskId)?.state).toBe("running");
      } finally { db.close(); }
      const worker = started()!;
      expect(JSON.stringify(worker.prompt)).toContain("Work at " + point);
      expect(envOf(worker).MURAGE_THREAD_ID).toBe(point.endsWith("room") ? "handoff-" + sent.body.taskId : (await freshChats(first))[0]);
      finish(worker);
      await turnOn(threadId, root.promptWallMs);
    }
    await restart();
    const starts = readFileSync(fixture.fixtureDumpLogPath, "utf8").trimEnd().split("\n").filter(line => envOf(withTurnSecrets(JSON.parse(line) as Turn)).MURAGE_BOT_ID === first);
    expect(starts).toHaveLength(published ? 1 : 0);
    if (!published) expect(queuedTo(first)).toBe(0);
    expect(await notice()).toHaveLength(published ? 0 : 1);
  } finally { await stop(); }
}, 120_000);
