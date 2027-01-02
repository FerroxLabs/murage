// CHATWHILEROUTINE-1028: the owner talks to a bot in one chat while a routine of the same bot works.
//
// Isolated server, fixture CLI, local driver and browser. No real window or provider.
import { createServer } from "node:http";
import { waitForExit } from "./testing/cleanup.ts";
import { once } from "node:events";
import { connect } from "node:net";
import { brokerPathFromArgv } from "./permission-pipe.ts";
import { fixtureDisplayReply, fixtureMessageEvidence } from "./testing/browser-display-fixture.ts";
import { mkdirSync, readFileSync, rmSync, rmdirSync, writeFileSync, realpathSync } from "node:fs";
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
import { appendFileSync } from 'node:fs';
for await (const line of createInterface({ input: process.stdin })) {
  const rpc = JSON.parse(line);
  if (rpc.id === undefined) continue;
  if (rpc.method === 'tools/call') appendFileSync(process.env.FIXTURE_DRIVER_LOG, rpc.params.name + '\\n');
  const result = rpc.method === 'initialize' ? { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'fake-host', version: '1' } }
    : rpc.method === 'tools/list' ? { tools: [
        { name: 'get_screen_size', description: 'Read screen size', inputSchema: { type: 'object', properties: {} } },
        { name: 'get_window_state', description: 'Read a window', inputSchema: { type: 'object', properties: { window_id: { type: 'number' } } } },
      ] }
    : rpc.params?.name === 'list_windows' ? { structuredContent: { windows: [{ pid: 7, window_id: 12, app_name: 'Editor', title: 'Fixture window' }] } }
    : { content: [{ type: 'text', text: 'screen-pong' }] };
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result }) + String.fromCharCode(10));
}`;
let providerCalls = 0, browserSnapshots = 0;
const provider = createServer(async (req, res) => {
  let raw = "";
  for await (const part of req) raw += part;
  if (req.url === "/browser") {
    if (JSON.parse(raw).operation === "agent_browser_snapshot") browserSnapshots++;
    return res.end();
  }
  if (req.url === "/v1/models") return res.end(JSON.stringify({ data: [{ id: "fixture-model" }] }));
  providerCalls++;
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
${fakeHostDescriptorSource({ driverSource: driver, driverEnv: { FIXTURE_DRIVER_LOG: "path.join(dataDir, 'late-screen-driver')" } })}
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
process.env.MURAGE_BROWSER_FIXTURE_STEPS = '1';
await import(${JSON.stringify(new URL('./testing/unified-browser-fixture.mjs', import.meta.url).href)});
process.env.FAKE_CLAUDE_DUMP_EACH_TURN = '1';
`;

let fixture: VerificationServer, model: string, headers: Record<string, string> = {};
const api = async (method: string, path: string, body?: unknown) => {
  const response = await fetch(fixture.info.url + path, { method, headers: { ...headers, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: response.status, body: await response.json() as any };
};
const desktop = async () => { headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await api("GET", "/api/desktop-secret")).body.secret }; };
const dump = (label?: string) => {
  try {
    const saved = label === undefined ? readFileSync(fixture.fixtureDumpPath, "utf8")
      : readFileSync(fixture.fixtureDumpLogPath, "utf8").split("\n").findLast(line => line.includes(label));
    if (!saved) return null;
    const turn = JSON.parse(saved);
    return label === undefined || JSON.stringify(turn.prompt ?? "").includes(label) ? withTurnSecrets(turn) : null;
  } catch { return null; }
};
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
const screenCall = (token: string, name: string, args: object = { window_id: 12 }) => internal("host-computer", token, { method: "tools/call", params: { name, arguments: args } });
const look = (token: string) => screenCall(token, "get_window_state");
const driverCalls = () => { try { return readFileSync(join(fixture.info.dataDir, "late-screen-driver"), "utf8").trim().split("\n"); } catch { return []; } };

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
  fixture = await launchVerificationServer({}, undefined, { dumpLog: true, instrumentationSource: instrumentation(address.port), portRange: { from: 27_399, span: 200 } });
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
  const b = await bot("Screen queue", { computer: null, browser: browser !== "off", hostComputerConsent: "allowed" });
  const name = "screen-work-" + browser, label = "waiting-chat-" + browser;
  const work = await routine(b.id, name);
  await expect.poll(() => dump(name) !== null, { timeout: START }).toBe(true);
  const servers = dump(name).mcpConfig.mcpServers;
  expect(servers.computer).toBeTruthy();
  expect(Boolean(servers.browser)).toBe(browser !== "off");
  if (browser === "used") expect((await step(servers.browser.env.MURAGE_CONTROL_TOKEN)).status).toBe(200);
  else expect(await look(servers.computer.env.MURAGE_CONTROL_TOKEN)).toMatchObject({ status: 200, body: { content: [{ text: "screen-pong" }] } });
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

it.each([false, true])("a chat starts beside an Auto text routine with browser %s", async browser => {
  const b = await bot("Text and screen", { computer: null, browser, hostComputerConsent: "allowed" });
  const name = `text-routine-${browser}`;
  const work = await routine(b.id, name);
  await expect.poll(() => reached(name), { timeout: START }).toBe(true);
  const routineToken = dump().mcpConfig.mcpServers.computer.env.MURAGE_CONTROL_TOKEN;
  expect((await internal("host-computer", routineToken, { method: "tools/list" })).body.tools).toBeInstanceOf(Array);
  if (browser) expect((await internal("unified-browser", mounts().browserToken, { method: "tools/list" })).body.tools).toBeInstanceOf(Array);
  expect((await api("POST", `/api/bots/${b.id}/messages`, { threadId: b.first, text: "What day is it?" })).status).toBe(202);
  await expect.poll(async () => (await reply(b.first)).includes("hello from fake claude") || Boolean(await waits(b.id, b.first)), { timeout: START }).toBe(true);
  expect(await waits(b.id, b.first)).toBeUndefined();
  expect(await reply(b.first)).toContain("hello from fake claude");
  await expect.poll(async () => (await task(b.id, b.first))?.busy, { timeout: START }).toBe(false);
  expect((await work.state()).status).toBe("running");
  const label = `chat-beside-text-${browser}`;
  await say(b.id, b.second, label);
  await expect.poll(async () => await waits(b.id, b.second) || reached(label), { timeout: START }).toBeTruthy();
  expect(await waits(b.id, b.second)).toBeUndefined();
  expect(reached(label)).toBe(true);
  expect((await work.state()).status).toBe("running");
  const chatToken = dump().mcpConfig.mcpServers.computer.env.MURAGE_CONTROL_TOKEN;
  expect(await look(chatToken)).toMatchObject({ status: 200, body: { content: [{ text: "screen-pong" }] } });
  expect((await look(routineToken)).body).toMatchObject({ isError: true });
  expect((await stop(b.id, b.second)).status).toBe(200);
  await expect.poll(async () => (await look(routineToken)).body.content?.[0]?.text, { timeout: START }).toBe("screen-pong");
  await say(b.id, b.second, "after-routine-screen-use");
  await expect.poll(async () => await waits(b.id, b.second) || reached("after-routine-screen-use"), { timeout: START }).toBeTruthy();
  expect(await waits(b.id, b.second)).toBe("computer");
  expect(reached("after-routine-screen-use")).toBe(false);
  await work.end();
  await expect.poll(() => reached("after-routine-screen-use"), { timeout: START }).toBe(true);
}, 90_000);

it.each([
  { name: "explicit local", computer: "local", cloudBackend: "box", useMyChrome: false, waiting: "shared" },
  { name: "VPS fallback", computer: null, cloudBackend: "vps", useMyChrome: false, waiting: "computer" },
  { name: "owner Chrome", computer: null, cloudBackend: "box", useMyChrome: true, waiting: "computer" },
])("keeps the normal seat for $name", async ({ name: mode, computer, cloudBackend, useMyChrome, waiting }) => {
  const b = await bot("Regular seat", { computer, cloudBackend, hostComputerConsent: "allowed" });
  if (useMyChrome) {
    const path = `/api/bots/${b.id}`;
    const preview = await api("GET", `${path}/browser-choice/preview?mode=chrome-extension`);
    expect(preview.status).toBe(200);
    const { baseRevision, disclosure } = preview.body;
    expect(await api("PATCH", path, { browserChoice: { mode: "chrome-extension", baseRevision, disclosureKey: disclosure.disclosureKey } }))
      .toMatchObject({ status: 200, body: { bot: { useMyChrome: true } } });
  }
  const name = `regular-seat-${mode}`, label = `chat-after-${name}`;
  const work = await routine(b.id, name);
  await expect.poll(() => reached(name), { timeout: START }).toBe(true);
  expect(dump().mcpConfig.mcpServers.computer).toBeTruthy();
  await say(b.id, b.first, label);
  await expect.poll(async () => await waits(b.id, b.first) || reached(label), { timeout: START }).toBeTruthy();
  expect(await waits(b.id, b.first)).toBe(waiting);
  expect(reached(label)).toBe(false);
  await work.end();
  await expect.poll(() => reached(label), { timeout: START }).toBe(true);
}, 90_000);

it.each(["winner Stop", "loser Stop", "restart"])("competing first host and browser calls send exactly one step before %s", async ending => {
  const b = await bot("First step", { computer: null, hostComputerConsent: "allowed" });
  const host = await routine(b.id, "first-host");
  await expect.poll(() => reached("first-host"), { timeout: START }).toBe(true);
  const { computerToken } = mounts();
  const hostCwd = dump().cwd;
  const browser = await routine(b.id, "first-browser");
  await expect.poll(async () => reached("first-browser") || Boolean((await browser.state()).seatWait?.kind), { timeout: START }).toBe(true);
  expect((await browser.state()).seatWait?.kind).toBeUndefined();
  expect(reached("first-browser")).toBe(true);
  const { browserToken } = mounts();
  const browserCwd = dump().cwd;
  const beforeHost = driverCalls().length, beforeBrowser = browserSnapshots;
  const hostRead = () => look(computerToken), browserStep = () => step(browserToken);
  const [read, shot] = await Promise.all([hostRead(), browserStep()]);
  const readWon = read.body?.content?.some((part: { text?: string }) => part.text === "screen-pong") === true;
  const browserWon = shot.body?.content?.some((part: { text?: string }) => part.text === "fixture page") === true;
  expect(Number(readWon) + Number(browserWon)).toBe(1);
  expect(driverCalls().slice(beforeHost).filter(name => name === "get_window_state")).toHaveLength(Number(readWon));
  expect(browserSnapshots - beforeBrowser).toBe(Number(browserWon));
  const winner = readWon ? host : browser, loser = readWon ? browser : host;
  const winCall = readWon ? hostRead : browserStep, loseCall = readWon ? browserStep : hostRead;
  const peer = await bot("Folder peer", { cwd: readWon ? browserCwd : hostCwd, computer: "off", browser: false });
  await say(peer.id, peer.first, "after-losing-folder");
  await expect.poll(async () => await waits(peer.id, peer.first) || reached("after-losing-folder"), { timeout: START }).toBe("working-folder");
  expect(reached("after-losing-folder")).toBe(false);
  if (ending === "restart") {
    await restart();
    for (const result of await Promise.all([winCall(), loseCall()])) expect(result).toEqual({ status: 409, body: LEDGER_REFUSAL_LINE });
    await working(b.id, b.first, "after-first-call-restart");
    expect(await look(mounts().computerToken)).toMatchObject({ status: 200, body: { content: [{ text: "screen-pong" }] } });
  } else {
    const stopped = ending === "winner Stop" ? winner : loser;
    const stoppedCall = ending === "winner Stop" ? winCall : loseCall;
    const retry = ending === "winner Stop" ? loseCall : winCall;
    expect((await stop(b.id, (await stopped.state()).threadId)).status).toBe(200);
    expect(await stoppedCall()).toEqual({ status: 401, body: { error: "internal turn owner is unavailable" } });
    if (ending === "loser Stop") await expect.poll(() => reached("after-losing-folder"), { timeout: START }).toBe(true);
    const result = await retry();
    expect(result.status).toBe(200);
    expect(result.body.isError).toBeFalsy();
  }
}, 90_000);

it("a late host read checks the busy seat before consent or a driver preflight", async () => {
  const b = await bot("Consent and seat", { computer: null, hostComputerConsent: "ask" });
  const browser = await routine(b.id, "browser-before-consent");
  await expect.poll(() => reached("browser-before-consent"), { timeout: START }).toBe(true);
  const { browserToken } = mounts();
  const host = await routine(b.id, "host-before-consent");
  await expect.poll(async () => reached("host-before-consent") || Boolean((await host.state()).seatWait?.kind), { timeout: START }).toBe(true);
  expect((await host.state()).seatWait?.kind).toBeUndefined();
  expect(reached("host-before-consent")).toBe(true);
  const { computerToken } = mounts();
  expect(await step(browserToken)).toMatchObject({ status: 200, body: { content: [{ text: "fixture page" }] } });
  const before = driverCalls().length;
  let result: Awaited<ReturnType<typeof look>> | undefined;
  const asking = look(computerToken).then(answer => { result = answer; });
  try {
    await expect.poll(async () => Boolean(result) || (await host.state()).status === "waiting", { timeout: START }).toBe(true);
    expect((await host.state()).status).toBe("running");
    expect(result?.body).toMatchObject({ isError: true, content: [{ text: expect.stringContaining("Another thread is using this computer") }] });
    expect((await messages((await host.state()).threadId)).some((message: any) => message.card?.requestHandle)).toBe(false);
    expect(driverCalls().slice(before)).toEqual([]);
  } finally { await host.end(); await asking; }
  expect((await browser.state()).status).toBe("running");
}, 90_000);

it("a late screen routine refuses the old view after the owner hands the screen back", async () => {
  const b = await bot("Hand-back", { computer: null, browser: false, hostComputerConsent: "allowed" });
  const work = await routine(b.id, "hand-back");
  await expect.poll(() => reached("hand-back"), { timeout: START }).toBe(true);
  const token = dump().mcpConfig.mcpServers.computer.env.MURAGE_CONTROL_TOKEN;
  expect((await api("POST", `/api/bots/${b.id}/messages`, { threadId: b.first, text: "What day is it?" })).status).toBe(202);
  await expect.poll(async () => (await reply(b.first)).includes("hello from fake claude") || Boolean(await waits(b.id, b.first)), { timeout: START }).toBe(true);
  expect(await waits(b.id, b.first)).toBeUndefined();
  expect(await reply(b.first)).toContain("hello from fake claude");
  await expect.poll(async () => (await task(b.id, b.first)).busy, { timeout: START }).toBe(false);
  const call = (name: string, args: object = { window_id: 12, pid: 7 }) => screenCall(token, name, args);
  const front = await call("bring_to_front");
  expect(front.body).toMatchObject({ content: [{ text: "screen-pong" }] });
  const old = (await call("get_window_state")).body.structuredContent?.screen_view;
  expect(old).toEqual(expect.any(String));
  const control = (action: string) => api("POST", `/api/bots/${b.id}/computer/control`, { action });
  expect((await control("take")).body.held).toBe(true);
  expect((await control("release")).body.held).toBe(false);
  const mark = driverCalls().length;
  expect((await call("click", { window_id: 12, pid: 7, screen_view: old })).body.isError).toBe(true);
  expect(driverCalls().slice(mark)).not.toContain("click");
  const fresh = (await call("get_window_state")).body.structuredContent?.screen_view;
  expect(fresh).toEqual(expect.any(String));
  expect(fresh).not.toBe(old);
  expect((await call("click", { window_id: 12, pid: 7, screen_view: fresh })).body.isError).toBeFalsy();
  expect(driverCalls().slice(mark)).toContain("click");
  expect((await work.state()).status).toBe("running");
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
  // F29: one waits for the owner, the other is in line behind it: nothing keeps the computer awake.
  expect((await api("GET", "/api/automation-admission")).body.working).toBe(false);
  expect((await card.answer()).status).toBe(200);
  await expect.poll(async () => (await task(b.id, b.first)).waitingFor?.routine).toBe("working");
  expect((await api("GET", "/api/automation-admission")).body.working).toBe(true);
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

it.each([...(["chat", "routine", "pair"].flatMap(side => [[side, "off"], [side, null]] as const)), ["unknown", null] as const])(
"the %s keeps its extra folder and the second turn waits (computer %s)", async (side, computer) => {
  const b = await bot("Projects", { computer, hostComputerConsent: "allowed" });
  const project = join(fixture.info.dataDir, `${side}-${computer ?? "auto"}`);
  const p = join(project, "p"), q = join(project, "q");
  mkdirSync(p, { recursive: true }); mkdirSync(q);
  const defaults = (cwd: string) => api("PATCH", `/api/bots/${b.id}`, { cwd });
  expect((await defaults(p)).status).toBe(200);
  const name = side + "-work", label = `${side}-owner-${b.id}`;
  const grants = (turn = dump()) => turn.argv.flatMap((arg: string, i: number, argv: string[]) => arg === "--add-dir" ? [realpathSync(argv[i + 1])] : []);
  const chatFolder = side === "pair" || side === "unknown" ? join(project, "third") : q;
  if (chatFolder !== q) mkdirSync(chatFolder);
  if (side !== "routine") expect((await api("PATCH", `/api/bots/${b.id}/tasks/${b.second}`, { cwd: chatFolder })).status).toBe(200);
  const work = await routine(b.id, name);
  await expect.poll(() => reached(name), { timeout: START }).toBe(true);
  if (side !== "chat") {
    const first = await work.state();
    expect((await api("POST", `/api/routine-runs/${first.id}/cancel`)).status).toBe(200);
    await expect.poll(async () => (await task(b.id, first.threadId)).busy).toBe(false);
    expect((await defaults(q)).status).toBe(200);
    if (side === "unknown") rmdirSync(q);
    rmSync(fixture.fixtureDumpPath, { force: true });
    await work.again();
    await expect.poll(() => reached(name), { timeout: START }).toBe(true);
    if (side !== "unknown") expect(grants()).toContain(realpathSync(q));
  }
  expect(realpathSync(dump().cwd)).toBe(realpathSync(p));
  if (computer === null) mounts();
  await say(b.id, b.second, label);
  await expect.poll(async () => await waits(b.id, b.second) || dump(label), { timeout: START }).toBeTruthy();
  expect.soft((await task(b.id, b.second)).waitingFor).toMatchObject({ resource: "working-folder", position: 1, routine: "working" });
  expect.soft(dump(label)).toBeNull();
  await work.end();
  await expect.poll(() => Boolean(dump(label)), { timeout: START, message: "the waiting chat reaches its engine" }).toBe(true);
  const next = dump(label);
  expect(realpathSync(next.cwd)).toBe(realpathSync(chatFolder));
  if (side === "chat" || side === "pair") expect(grants(next)).toContain(realpathSync(side === "chat" ? p : q));
  if (side === "pair") {
    const later = await routine(b.id, "later-work");
    await expect.poll(async () => (await later.state()).seatWait?.kind || reached("later-work"), { timeout: START }).toBeTruthy();
    expect((await later.state()).seatWait?.kind).toBe("working-folder");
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
  expect((await step(mounts().browserToken)).status).toBe(200);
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
