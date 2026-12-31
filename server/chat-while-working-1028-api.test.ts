// CHATWHILEROUTINE-1028: the owner talks to a bot in one chat while a routine of the same bot works.
//
// Isolated server, fixture CLI, local driver and browser. No real window or provider.
import { createServer } from "node:http";
import { waitForExit } from "./testing/cleanup.ts";
import { once } from "node:events";
import { connect } from "node:net";
import { brokerPathFromArgv } from "./permission-pipe.ts";
import { fixtureDisplayReply, fixtureMessageEvidence } from "./testing/browser-display-fixture.ts";
import { mkdirSync, readFileSync, rmSync, writeFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it, onTestFinished } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { HOST_POWER_GAP_NOTICE } from "./host-power.ts";
import { LEDGER_REFUSAL_LINE } from "./ledger-refusal.ts";
import { fakeHostDescriptorSource } from "./testing/fake-host-descriptor.ts";
import { withTurnSecrets } from "./testing/fixture-dump.ts";
import { persistentBoundProxyClient } from "./testing/persistent-agents-client.ts";

// The fixture publishes no win32 host descriptor.
const row = it.runIf(process.platform === "darwin" || process.platform === "linux");
/** The start time a turn gets when nothing else runs in this fixture. */
const START = 20_000;

const driver = `import { createInterface } from 'node:readline';
for await (const line of createInterface({ input: process.stdin })) {
  const rpc = JSON.parse(line);
  if (rpc.id === undefined) continue;
  const result = rpc.method === 'initialize' ? { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'fake-host', version: '1' } }
    : rpc.method === 'tools/list' ? { tools: [{ name: 'get_screen_size', description: 'No computer action', inputSchema: { type: 'object', properties: {} } }] }
    : { content: [{ type: 'text', text: 'screen-pong' }] };
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result }) + String.fromCharCode(10));
}`;
let providerCalls = 0;
const provider = createServer(async (req, res) => {
  if (req.url === "/browser") return res.end();
  if (req.url === "/v1/models") return res.end(JSON.stringify({ data: [{ id: "fixture-model" }] }));
  providerCalls++;
  let raw = "";
  for await (const part of req) raw += part;
  const { messages, tools } = JSON.parse(raw);
  const name = tools?.find((t: any) => t.function.name.endsWith("get_screen_size"))?.function.name;
  const answer = messages.findLast((m: any) => m.role === "tool");
  const delta = answer || !name ? { content: answer ? JSON.parse(answer.content).result : "Missing computer tool" }
    : { tool_calls: [{ index: 0, id: "screen", type: "function", function: { name, arguments: "{}" } }] };
  res.writeHead(200, { "content-type": "text/event-stream" });
  res.end(`data: ${JSON.stringify({ choices: [{ delta, finish_reason: answer || !name ? "stop" : "tool_calls" }] })}\n\ndata: [DONE]\n\n`);
});
const instrumentation = (port: number) => `
const fs = await import('node:fs'); const path = await import('node:path');
const { registerHooks } = await import('node:module');
process.env.MURAGE_USER_DATA = process.env.MURAGE_DATA_DIR;
const dataDir = fs.realpathSync(process.env.MURAGE_DATA_DIR);
${fakeHostDescriptorSource({ driverSource: driver, driverEnv: {} })}
const file = path.join(dataDir, 'config.json'), config = JSON.parse(fs.readFileSync(file, 'utf8'));
config.openaiCompat = { url: 'http://127.0.0.1:${port}/v1', key: 'fixture' };
config.instances.openaiCompat = { driver: 'openai-compat' };
fs.mkdirSync(path.join(process.env.HOME, '.fuigo'), { recursive: true });
fs.writeFileSync(path.join(process.env.HOME, '.fuigo', 'auth.json'), '{}');
config.instances.acp = { driver: 'fuigoAgent', config: { cli: path.join(process.cwd(), 'server/testing/fake-acp-cli.ts') },
  environment: { FAKE_ACP_VERSION: '1.0.40', FAKE_ACP_MCP_READY: '1', FAKE_ACP_MCP_LIST: 'all:ready', FAKE_CUSTOM_TOOL_SERVER: 'computer' } };
fs.writeFileSync(file, JSON.stringify(config));
process.env.NODE_ENV = 'test';
process.env.MURAGE_MEMCORE = '1';
globalThis[Symbol.for('murage.browserHost.testHost')] = { assertSandbox() {} };
const binary = path.join(dataDir, 'fake-agent-browser');
fs.writeFileSync(binary, '#!/bin/sh\\nexit 0\\n', { mode: 0o755 });
process.env.MURAGE_AGENT_BROWSER_PATH = binary;
registerHooks({ load(url, context, nextLoad) {
  if (url.endsWith('/routines.ts')) {
    const source = fs.readFileSync(new URL(url), 'utf8');
    return { format: 'module-typescript', shortCircuit: true, source: source.replace('this.now = options.now ?? Date.now;', "this.now = () => Date.now() + (globalThis.process.getBuiltinModule('node:fs').existsSync(process.env.MURAGE_DATA_DIR + '/morning') ? Number(globalThis.process.getBuiltinModule('node:fs').readFileSync(process.env.MURAGE_DATA_DIR + '/morning','utf8')) : 0);") };
  }
  return nextLoad(url, context);
} });
process.env.MURAGE_BROWSER_FIXTURE_URL = 'http://127.0.0.1:${port}/browser';
await import(${JSON.stringify(new URL('./testing/unified-browser-fixture.mjs', import.meta.url).href)});
process.env.FAKE_CLAUDE_DUMP_EACH_TURN = '1';
`;

let fixture: VerificationServer, model: string, headers: Record<string, string> = {};
const api = async (method: string, path: string, body?: unknown) => {
  const response = await fetch(fixture.info.url + path, { method, headers: { ...headers, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: response.status, body: await response.json() as any };
};
const desktop = async () => { headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await api("GET", "/api/desktop-secret")).body.secret }; };
const dump = () => { try { return withTurnSecrets(JSON.parse(readFileSync(fixture.fixtureDumpPath, "utf8"))); } catch { return null; } };
const reached = (label: string) => JSON.stringify(dump()?.prompt ?? "").includes(label);
const task = async (botId: string, threadId: string) => (await api("GET", "/api/bots?messages=0")).body.bots.find((bot: any) => bot.id === botId)?.tasks?.find((item: any) => item.threadId === threadId);
const waits = async (botId: string, threadId: string) => (await task(botId, threadId))?.waitingFor?.resource;
const stop = (botId: string, threadId: string) => api("POST", `/api/bots/${botId}/interrupt`, { threadId });
const internal = async (route: string, token: string, body: unknown) => {
  const response = await fetch(`${fixture.info.url}/api/internal/${route}`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(body) });
  const text = await response.text();
  return { status: response.status, body: text === LEDGER_REFUSAL_LINE ? text : JSON.parse(text) };
};
const step = (token: string) => internal("unified-browser", token, { method: "tools/call", params: { name: "agent_browser_snapshot", arguments: {} } });
const look = (token: string) => internal("host-computer", token, { method: "tools/call", params: { name: "get_screen_size", arguments: {} } });

async function bot(name: string, patch: Record<string, unknown> = {}) {
  const made = await api("POST", "/api/bots", { name, modelSelection: { instanceId: "verification", model } });
  expect(made.status, JSON.stringify(made.body)).toBe(201);
  const patched = await api("PATCH", `/api/bots/${made.body.bot.id}`, { composio: false, browser: true, computer: "local", ...patch });
  expect(patched.status, JSON.stringify(patched.body)).toBe(200);
  const second = (await api("POST", `/api/bots/${made.body.bot.id}/tasks`, { title: "Second chat" })).body.task.threadId as string;
  onTestFinished(async () => { for (const id of [made.body.bot.threadId, second]) await stop(made.body.bot.id, id); });
  return { id: made.body.bot.id as string, first: made.body.bot.threadId as string, second };
}
const say = async (botId: string, threadId: string, label: string) => {
  const sent = await api("POST", `/api/bots/${botId}/messages`, { threadId, text: `__fixture_hold_authority__ ${label}` });
  expect(sent.status, JSON.stringify(sent.body)).toBe(202);
};
/** A held turn that reached its engine, with the tokens of its mounts. */
async function working(botId: string, threadId: string, label: string) {
  await say(botId, threadId, label);
  await expect.poll(() => reached(label), { timeout: START, message: `${label} reaches its engine` }).toBe(true);
  return mounts();
}
async function separateChat(botId: string, thread: string, label: string) {
  await say(botId, thread, label);
  await expect.poll(async () => reached(label) || await waits(botId, thread), { timeout: START }).toBeTruthy();
  expect(reached(label)).toBe(true);
  return mounts(false);
}
function mounts(local = true) {
  const now = dump(), servers = now.mcpConfig.mcpServers;
  expect(servers.browser, "the browser is mounted").toBeTruthy(); if (local) expect(servers.computer, "this computer is mounted").toBeTruthy();
  return { pid: now.pid as number, browser: servers.browser, computer: servers.computer, browserToken: servers.browser.env.MURAGE_CONTROL_TOKEN as string, computerToken: servers.computer?.env.MURAGE_CONTROL_TOKEN as string };
}
async function routine(botId: string, name: string) {
  const made = await api("POST", "/api/routines", { name, prompt: `__fixture_hold_authority__ ${name}`, botId, timeoutMinutes: 5, schedule: { type: "interval", everyMinutes: 60, anchorAt: Date.now() + 3_600_000 }, enabled: false });
  expect(made.status, JSON.stringify(made.body)).toBe(201);
  const path = `/api/routines/${made.body.routine.id}`;
  let id: string;
  const again = async () => {
    const run = await api("POST", path + "/run");
    expect(run.status, JSON.stringify(run.body)).toBe(201);
    id = run.body.run.id;
  };
  await again();
  const end = async () => { await api("POST", `/api/routine-runs/${id}/cancel`); await api("DELETE", path); };
  onTestFinished(end);
  return { again, end, state: async () => (await api("GET", "/api/routines")).body.runs.find((r: any) => r.id === id) };
}

beforeAll(async () => {
  provider.listen(0, "127.0.0.1");
  await once(provider, "listening");
  const address = provider.address();
  if (!address || typeof address === "string") throw Error("No loopback port");
  fixture = await launchVerificationServer({}, undefined, { instrumentationSource: instrumentation(address.port), portRange: { from: 27_399, span: 200 } });
  await desktop();
  model = (await api("GET", "/api/instances")).body.instances.find((item: any) => item.instanceId === "verification").models.options[0].id;
  expect((await api("PATCH", "/api/config", { features: { browser: true } })).status).toBe(200);
}, 60_000);
afterAll(async () => { provider.close(); await fixture?.close(); });

const messages = async (thread: string) => (await api("GET", `/api/threads/${thread}/messages?limit=100`)).body.messages;
// Linux can post its one-time protection notice in the bot's colours before admission.
const reply = async (thread: string) => (await messages(thread))
  .filter((m: any) => m.role === "bot" && !(m.actorKind === "murage" && m.murage?.kind === "status" && m.text === HOST_POWER_GAP_NOTICE))
  .map((m: any) => m.text).join(" ").trim();
function advance(minutes: number) {
  const marker = join(fixture.info.dataDir, "morning");
  onTestFinished(() => rmSync(marker, { force: true }));
  writeFileSync(marker, String(minutes * 60_000));
}

it.each(["off", "idle", "used"])("Auto reports the routine's screen wait with the browser %s and Stop removes the chat", async browser => {
  const b = await bot("Screen queue", { computer: null, browser: browser !== "off" });
  const name = "screen-work-" + browser, label = "waiting-chat-" + browser;
  const work = await routine(b.id, name);
  await expect.poll(() => reached(name), { timeout: START }).toBe(true);
  const servers = dump().mcpConfig.mcpServers;
  expect(servers.computer).toBeTruthy();
  expect(Boolean(servers.browser)).toBe(browser !== "off");
  if (browser === "used") expect((await step(mounts().browserToken)).status).toBe(200);
  await say(b.id, b.first, label);
  await expect.poll(async () => await waits(b.id, b.first) || reached(label), { timeout: START }).toBeTruthy();
  expect((await task(b.id, b.first)).waitingFor).toMatchObject({
    resource: browser === "used" ? "browser" : "computer", routine: "working", position: 1,
  });
  if (browser === "idle") {
    const token = servers.browser.env.MURAGE_CONTROL_TOKEN;
    expect((await internal("unified-browser", token, { method: "tools/list", params: {} })).status).toBe(200);
    expect(await waits(b.id, b.first)).toBe("computer");
    expect((await step(token)).status).toBe(200);
    expect(await waits(b.id, b.first)).toBe("browser");
  }
  expect(reached(label)).toBe(false);
  expect((await stop(b.id, b.first)).status).toBe(200);
  await expect.poll(async () => (await task(b.id, b.first)).busy).toBe(false);
  expect(await waits(b.id, b.first)).toBeUndefined();
  expect((await task(b.id, (await work.state()).threadId)).busy).toBe(true);
  await work.end();
  expect(reached(label)).toBe(false);
}, 90_000);

it("a chat answers beside a routine with only an unused browser", async () => {
  const b = await bot("Separate desks", { computer: "off" });
  const work = await routine(b.id, "separate-work");
  await expect.poll(() => reached("separate-work"), { timeout: START }).toBe(true);
  mounts(false);
  expect((await api("POST", `/api/bots/${b.id}/messages`, { threadId: b.first, text: "What day is it?" })).status).toBe(202);
  await expect.poll(async () => await reply(b.first) || await waits(b.id, b.first), { timeout: START }).toContain("hello from fake claude");
  expect((await task(b.id, (await work.state()).threadId)).busy).toBe(true);
}, 90_000);

it("the owner gets a reply while the routine still waits for approval after 13 minutes", async () => {
  const b = await bot("Approval", { computer: "off", autoApprove: false, fullAccess: false });
  const work = await routine(b.id, "morning-routine");
  await expect.poll(() => reached("morning-routine"), { timeout: START }).toBe(true);
  const held = mounts(false);
  expect((await step(held.browserToken)).status).toBe(200);
  const card = await ask((await work.state()).threadId, "permission");
  advance(13);
  await expect.poll(async () => (await work.state()).status, { timeout: START }).toBe("needs-you");
  expect((await api("POST", `/api/bots/${b.id}/messages`, { threadId: b.first, text: "What day is it?" })).status).toBe(202);
  await expect.poll(async () => await reply(b.first) || await waits(b.id, b.first), { timeout: START }).toContain("hello from fake claude");
  expect(await waits(b.id, b.first)).toBeUndefined();
  expect((await card.card()).answered).toBeFalsy();
  expect((await card.answer()).status).toBe(200);
  await expect.poll(async () => (await step(held.browserToken)).status).toBe(200);
}, 90_000);

it("browser proxy returns the routine name immediately and the same chat can use it later", async () => {
  const b = await bot("Browser", { computer: "off" });
  const work = await routine(b.id, "morning-pages");
  await expect.poll(() => reached("morning-pages"), { timeout: START }).toBe(true);
  const held = mounts(false);
  expect((await step(held.browserToken)).status).toBe(200);
  const chat = await separateChat(b.id, b.first, "browser-second");
  const client = await persistentBoundProxyClient("unifiedBrowser", chat.browser.command, chat.browser.args, chat.browser.env);
  onTestFinished(() => client.close());
  await client.initialize();
  expect(JSON.stringify(await client.request("tools/list", {}))).toContain("snapshot");
  const read = () => client.request("tools/call", { name: "agent_browser_snapshot", arguments: {} });
  let answer = "";
  const call = read().then(value => { answer = value.content?.[0]?.text ?? ""; }, () => { answer = "proxy failed"; });
  await expect.poll(async () => answer || await waits(b.id, b.first), { timeout: 10_000 }).toBeTruthy();
  expect(answer).toBe('The routine "morning-pages" is using the browser. You can ask again when it has ended.');
  await call;
  expect((await step(held.browserToken)).status).toBe(200);
  await work.end();
  expect(JSON.stringify(await read())).toContain("fixture page");
  expect(await waits(b.id, b.first)).toBeUndefined();
}, 90_000);

async function ask(thread: string, kind: "question" | "permission") {
  const socket = connect(brokerPathFromArgv(dump().mcpConfig.mcpServers.muragebox.args[1])!);
  onTestFinished(() => { socket.destroy(); });
  await once(socket, "connect");
  socket.write(JSON.stringify({ t: "ask", kind, id: "owner-question", tool: kind === "question" ? "AskUserQuestion" : "Bash",
    input: kind === "permission" ? { command: "rm ./NEVER_EXECUTED_FIXTURE" } : { questions: [{ question: "Continue?", header: "Continue", options: [{ label: "Yes", description: "Continue" }, { label: "No", description: "Stop" }] }] } }) + "\n");
  const db = join(fixture.info.dataDir, "messages.db");
  const card = async () => fixtureMessageEvidence(db, await messages(thread)).find(m => m.card?.requestId && !m.card.answered)?.card;
  await expect.poll(card, { timeout: 5000 }).toBeTruthy();
  const open = await card();
  return { card, answer: () => api("POST", `/api/threads/${thread}/respond`, fixtureDisplayReply(db, { threadId: thread, requestId: open.requestId,
    ...(kind === "question" ? { behavior: "answer", answers: [{ id: open.questions[0].id, selected: ["Yes"] }] } : { behavior: "deny" }) })) };
}

row("after an owner question the screen holder reclaims its browser ahead of a queued routine", async () => {
  const b = await bot("Screen");
  const chat = await working(b.id, b.first, "screen-first");
  expect((await step(chat.browserToken)).status).toBe(200);
  expect((await look(chat.computerToken)).status).toBe(200);
  const question = await ask(b.first, "question");
  const work = await routine(b.id, "screen-next");
  await expect.poll(async () => (await work.state()).seatWait?.kind, { timeout: START }).toBe("computer");
  expect((await question.answer()).status).toBe(200);
  expect((await step(chat.browserToken)).status).toBe(200);
  expect((await look(chat.computerToken)).body.content[0].text).toBe("screen-pong");
  expect(reached("screen-next")).toBe(false);
  expect((await stop(b.id, b.first)).status).toBe(200);
  await expect.poll(() => reached("screen-next"), { timeout: START }).toBe(true);
  expect((await look(mounts().computerToken)).status).toBe(200);
}, 90_000);

row("a screen chat waits outside the engine and points to the routine card until answered", async () => {
  const b = await bot("Screen wait", { autoApprove: false, fullAccess: false });
  const work = await routine(b.id, "morning-screen");
  await expect.poll(() => reached("morning-screen"), { timeout: START }).toBe(true);
  const held = mounts();
  expect((await look(held.computerToken)).status).toBe(200);
  const card = await ask((await work.state()).threadId, "permission");
  await say(b.id, b.first, "screen-second");
  await expect.poll(async () => await waits(b.id, b.first) || reached("screen-second"), { timeout: START }).toBeTruthy();
  expect(await waits(b.id, b.first)).toBe("computer");
  expect((await task(b.id, b.first)).waitingFor.routine).toBe("answer");
  expect((await card.answer()).status).toBe(200);
  await expect.poll(async () => (await task(b.id, b.first)).waitingFor?.routine).toBe("working");
  expect(reached("screen-second")).toBe(false);
  expect((await look(held.computerToken)).status).toBe(200);
  await work.end();
  await expect.poll(() => reached("screen-second"), { timeout: START }).toBe(true);
  expect((await look(mounts().computerToken)).body.content[0].text).toBe("screen-pong");
}, 90_000);

row.each(["Stop", "engine death", "restart"])("%s releases the queue without a stale browser", async action => {
  const b = await bot("Queue"), name = "next-" + action;
  const first = await working(b.id, b.first, "first-" + action);
  expect((await step(first.browserToken)).status).toBe(200);
  const work = await routine(b.id, name);
  await expect.poll(async () => (await work.state()).seatWait?.kind || reached(name), { timeout: START }).toBeTruthy();
  expect((await work.state()).seatWait?.kind).toBe("shared");
  if (action === "Stop") {
    await work.end();
    expect((await step(first.browserToken)).status).toBe(200);
    expect((await stop(b.id, b.first)).status).toBe(200);
    expect((await step((await working(b.id, b.second, "stop-next")).browserToken)).status).toBe(200);
    return;
  }
  if (action === "engine death") process.kill(first.pid, "SIGKILL"); // only the fixture engine
  else {
    rmSync(fixture.fixtureDumpPath, { force: true });
    await restart();
    expect((await work.state()).status).not.toBe("failed");
    expect((await work.state()).notes.join(" ")).toContain("across a restart");
    expect(await step(first.browserToken)).toEqual({ status: 409, body: LEDGER_REFUSAL_LINE });
    expect(await task(b.id, b.first)).toMatchObject({ busy: false });
    expect(await waits(b.id, b.first)).toBeUndefined();
  }
  await expect.poll(() => reached(name), { timeout: START }).toBe(true);
  expect((await step(mounts().browserToken)).status).toBe(200);
}, 90_000);

it("two chats cannot pass a waiting routine in the same project folder", async () => {
  const b = await bot("Project", { browser: false, computer: "off" });
  const third = (await api("POST", `/api/bots/${b.id}/tasks`, { title: "Third chat" })).body.task.threadId;
  onTestFinished(async () => { await stop(b.id, third); });
  const cwd = join(fixture.info.dataDir, "shared-project");
  mkdirSync(cwd);
  expect((await api("PATCH", `/api/bots/${b.id}`, { cwd })).status).toBe(200);
  await say(b.id, b.first, "folder-holder");
  await expect.poll(() => reached("folder-holder"), { timeout: START }).toBe(true);
  const work = await routine(b.id, "folder-routine");
  await expect.poll(async () => (await work.state()).seatWait?.kind, { timeout: START }).toBe("working-folder");
  for (const [i, thread] of [b.second, third].entries()) {
    await say(b.id, thread, "folder-owner-" + i);
    await expect.poll(() => waits(b.id, thread), { timeout: START }).toBeTruthy();
    expect((await task(b.id, thread)).waitingFor).toMatchObject({ resource: "working-folder", position: 2 + i });
  }
  expect((await stop(b.id, b.first)).status).toBe(200);
  await expect.poll(() => reached("folder-routine"), { timeout: START }).toBe(true);
  expect(await waits(b.id, b.second)).toBe("working-folder");
  await work.end();
  await expect.poll(() => reached("folder-owner-0"), { timeout: START }).toBe(true);
  expect((await stop(b.id, b.second)).status).toBe(200);
  await expect.poll(() => reached("folder-owner-1"), { timeout: START }).toBe(true);
}, 120_000);

it.each(["chat", "routine", "pair"])("the %s keeps its extra folder and the second turn waits", async side => {
  const b = await bot("Projects", { computer: "off" });
  const p = join(fixture.info.dataDir, side + "-p"), q = join(fixture.info.dataDir, side + "-q");
  mkdirSync(p); mkdirSync(q);
  const defaults = (cwd: string) => api("PATCH", `/api/bots/${b.id}`, { cwd });
  expect((await defaults(p)).status).toBe(200);
  const name = side + "-work", label = side + "-owner";
  const grants = () => dump().argv.flatMap((arg: string, i: number, argv: string[]) => arg === "--add-dir" ? [realpathSync(argv[i + 1])] : []);
  const chatFolder = side === "pair" ? join(fixture.info.dataDir, "third") : q;
  if (side === "pair") mkdirSync(chatFolder);
  if (side !== "routine") expect((await api("PATCH", `/api/bots/${b.id}/tasks/${b.second}`, { cwd: chatFolder })).status).toBe(200);
  const work = await routine(b.id, name);
  await expect.poll(() => reached(name), { timeout: START }).toBe(true);
  if (side !== "chat") {
    const first = await work.state();
    expect((await api("POST", `/api/routine-runs/${first.id}/cancel`)).status).toBe(200);
    await expect.poll(async () => (await task(b.id, first.threadId)).busy).toBe(false);
    expect((await defaults(q)).status).toBe(200);
    rmSync(fixture.fixtureDumpPath, { force: true });
    await work.again();
    await expect.poll(() => reached(name), { timeout: START }).toBe(true);
    expect(grants()).toContain(realpathSync(q));
  }
  expect(realpathSync(dump().cwd)).toBe(realpathSync(p));
  await say(b.id, b.second, label);
  await expect.poll(async () => await waits(b.id, b.second) || reached(label), { timeout: START }).toBeTruthy();
  expect.soft(await waits(b.id, b.second)).toBe("browser");
  expect.soft(reached(label)).toBe(false);
  await work.end();
  await expect.poll(() => reached(label), { timeout: START }).toBe(true);
  expect(realpathSync(dump().cwd)).toBe(realpathSync(chatFolder));
  if (side !== "routine") expect(grants()).toContain(realpathSync(side === "chat" ? p : q));
  if (side === "pair") {
    const later = await routine(b.id, "later-work");
    await expect.poll(async () => (await later.state()).seatWait?.kind || reached("later-work"), { timeout: START }).toBeTruthy();
    expect((await later.state()).seatWait?.kind).toBe("browser");
    expect(reached("later-work")).toBe(false);
  }
}, 90_000);

row("overnight approval leaves the routine outside its engine and its five minute clock", async () => {
  const b = await bot("Overnight", { autoApprove: false, fullAccess: false });
  const first = await working(b.id, b.first, "approval");
  expect((await look(first.computerToken)).status).toBe(200);
  const approval = await ask(b.first, "permission");
  const work = await routine(b.id, "overnight-work");
  await expect.poll(async () => (await work.state()).seatWait?.kind || reached("overnight-work"), { timeout: START }).toBeTruthy();
  expect((await work.state()).seatWait?.kind).toBe("computer");
  advance(720);
  await new Promise(resolve => setTimeout(resolve, 11_000)); // let the ten-second routine tick enforce limits in the morning
  expect((await approval.card()).answered).toBeFalsy();
  expect(reached("overnight-work")).toBe(false);
  expect((await approval.answer()).status).toBe(200);
  expect((await stop(b.id, b.first)).status).toBe(200);
  await expect.poll(() => reached("overnight-work"), { timeout: START }).toBe(true);
  const state = await work.state();
  expect(state.seatGrantedAt - state.startedAt).toBeGreaterThanOrEqual(43_200_000);
  expect(state.status).toBe("running");
  expect((await look(mounts().computerToken)).status).toBe(200);
}, 90_000);

row.each([["acp", "fake-acp-model"], ["openaiCompat", "fixture-model"]])("%s waits before starting and gets a screen answer after the routine", async (instanceId, model) => {
  const b = await bot("Engine");
  expect((await api("PATCH", `/api/bots/${b.id}/tasks/${b.second}`, { modelSelection: { instanceId, model } })).status).toBe(200);
  const name = "work-" + instanceId;
  const work = await routine(b.id, name);
  await expect.poll(() => reached(name), { timeout: START }).toBe(true);
  expect((await look(mounts().computerToken)).status).toBe(200);
  const callsBefore = providerCalls;
  await say(b.id, b.second, "read-screen");
  await expect.poll(async () => await reply(b.second) || await waits(b.id, b.second), { timeout: START }).toBeTruthy();
  expect(await waits(b.id, b.second)).toBe("shared");
  expect(await reply(b.second)).toBe("");
  expect((await work.state()).status).toBe("running");
  expect(providerCalls).toBe(callsBefore);
  await work.end();
  await expect.poll(() => reply(b.second), { timeout: START }).toContain("screen-pong");
  if (instanceId === "openaiCompat") expect(providerCalls).toBeGreaterThan(callsBefore);
}, 90_000);

async function restart() {
  await waitForExit(fixture.child, { signal: "SIGKILL" });
  await fixture.restart();
  await desktop();
}

it.each(["Stop", "Forget", "restart"])("%s reaches the overlapping turns", async action => {
  const b = await bot("Two turns", { computer: "off" }), name = "work-" + action;
  const work = await routine(b.id, name);
  await expect.poll(() => reached(name), { timeout: START }).toBe(true);
  const thread = (await work.state()).threadId, held = mounts(false);
  const chat = await separateChat(b.id, b.first, "owner-" + action);
  if (action === "Forget") {
    const forgot = await api("POST", "/api/memory/action", { action: "notes-forget", phrase: "turn finished", idempotencyKey: `${Date.now()}-fixture-words` });
    expect(forgot.status, JSON.stringify(forgot.body)).toBe(200);
    expect((await step(held.browserToken)).status).toBe(401);
    writeFileSync(join(fixture.fixtureFinishGateDir, String(chat.pid)), "");
    await expect.poll(() => reply(b.first), { timeout: START }).toContain("Fixture [forgotten].");
  } else if (action === "Stop") {
    expect((await stop(b.id, b.first)).status).toBe(200);
    expect((await step(chat.browserToken)).status).toBe(401);
    expect((await step(held.browserToken)).status).toBe(200);
    await work.end();
    expect((await step(held.browserToken)).status).toBe(401);
  } else {
    await restart();
    for (const token of [held.browserToken, chat.browserToken]) expect(await step(token)).toEqual({ status: 409, body: LEDGER_REFUSAL_LINE });
  }
  for (const id of [b.first, thread]) await expect.poll(async () => (await task(b.id, id)).busy).toBe(false);
}, 120_000);
