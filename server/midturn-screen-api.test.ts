// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// MT1-MT7 (arb-rung3a Part B, q1025-rung3): a mid-turn move to the screen (a turn whose browser is mounted makes its first allowed computer
// call) writes the request's route line {screen, 3, midturn_screen} from the host route (POST /api/internal/host-computer), once, after
// every check, capped by the owner's Off, never over a line already shown. The words wait on Sean (MIDTURN_SCREEN_TEXT, COPY-PENDING-SEAN).
//
// Real path: the owner's POST /api/bots/:id/messages on a booted server starts a held turn with this computer (a fake descriptor, so
// readCuaConnection really mounts it) and the bot's own browser (a stub engine spec) mounted; the computer call goes to the host route
// with the turn's own control token, exactly as the bot's proxy sends it; the line is read back from GET /api/bots.
import { appendFileSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { AGENT_BROWSER_VERSION } from "./browser-engine-release.ts";
import { handoverStatusLine } from "./computer-handover.ts";
import { shouldMountLocalComputer } from "./local-routing.ts";
import { confirmedBrowserFields } from "./testing/browser-choice.ts";
import { fakeHostDescriptorSource } from "./testing/fake-host-descriptor.ts";
import { withTurnSecrets } from "./testing/fixture-dump.ts";

/** "This computer" mounts only on macOS and Linux; elsewhere there is no mid-turn move to witness. */
const LOCAL_MOUNTS = shouldMountLocalComputer({ requested: "local", hostPlatform: process.platform, providerSupportsLocal: true });

const fakeHostSource = `import { createInterface } from 'node:readline';
const rl = createInterface({ input: process.stdin });
for await (const line of rl) {
  const rpc = JSON.parse(line);
  if (rpc.id === undefined) continue;
  let result;
  if (rpc.method === 'initialize') result = { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'midturn-fake-host', version: '1' } };
  else if (rpc.method === 'tools/list') result = { tools: [{ name: 'fixture_ping', description: 'No computer action', inputSchema: { type: 'object', properties: {} } }] };
  else if (rpc.method === 'tools/call') result = { content: [{ type: 'text', text: 'midturn-pong' }] };
  else result = { isError: true, content: [{ type: 'text', text: 'unsupported fixture request' }] };
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result }) + String.fromCharCode(10));
}`;

const instrumentation = `
const fs = await import('node:fs');
const path = await import('node:path');
const { registerHooks } = await import('node:module');
process.env.MURAGE_USER_DATA = process.env.MURAGE_DATA_DIR;
const dataDir = fs.realpathSync(process.env.MURAGE_DATA_DIR);

${fakeHostDescriptorSource({ driverSource: fakeHostSource, driverEnv: { CUA_DRIVER_RS_TELEMETRY_ENABLED: "'0'", CUA_DRIVER_RS_UPDATE_CHECK: "'false'" } })}

const mode = path.join(dataDir, 'engine-mode');
fs.writeFileSync(mode, 'ok\\n');
const binary = path.join(dataDir, 'fake-agent-browser');
fs.writeFileSync(binary, [
  '#!/bin/sh',
  'if [ "$1" != "--version" ]; then exit 1; fi',
  'read current < ' + JSON.stringify(mode),
  'if [ "$current" = "hang" ]; then exec /bin/sleep 30; fi',
  'echo "agent-browser ${AGENT_BROWSER_VERSION}"',
  '',
].join('\\n'), { mode: 0o755 });
process.env.MURAGE_AGENT_BROWSER_PATH = binary;
process.env.FAKE_CLAUDE_DUMP_EACH_TURN = '1'; process.env.FAKE_CLAUDE_PERM_TOOL = 'mcp__computer__fixture_ping'; process.env.FAKE_CLAUDE_PERM_INPUT = '{}'; process.env.FAKE_CLAUDE_PERM_DISPATCH = '1'; process.env.FAKE_CLAUDE_MCP_LIST_LOG = path.join(dataDir, 'mcp-list.log');
registerHooks({ load(url, context, nextLoad) {
  if (url.endsWith('/browser-native-relay.ts')) return { format: 'module', shortCircuit: true, source: \`
    export function createNativeBrowser() { return {
      request: async (method) => method === 'tools/list' ? { tools: [] } : { content: [{ type: 'text', text: 'Fixture page' }] },
      protected: async () => false, resetStream() {}, input() {}, command: async () => '',
      connect: async () => 'fixture-stream', close: async () => {},
    }; }
  \` };
  if (url.endsWith('/browser-engine.ts')) {
    const source = fs.readFileSync(new URL(url), 'utf8');
    const anchors = [/AGENT_BROWSER_VERIFY_TIMEOUT_MS = [0-9_]+/, 'export function agentBrowserIntegration('];
    for (const anchor of anchors) if (!(typeof anchor === 'string' ? source.includes(anchor) : anchor.test(source))) throw new Error('Browser engine fixture anchor changed: ' + anchor);
    const patched = source.replace(anchors[0], 'AGENT_BROWSER_VERIFY_TIMEOUT_MS = 750')
      .replace(anchors[1], 'function unusedRealAgentBrowserIntegration(')
      + String.fromCharCode(10) + 'export function agentBrowserIntegration(input) { return { command: input.binaryPath, args: [], env: { HOME: input.dataDir, AGENT_BROWSER_SESSION: input.session, AGENT_BROWSER_SOCKET_DIR: input.dataDir } }; }';
    return { format: 'module-typescript', shortCircuit: true, source: patched };
  }
  return nextLoad(url, context);
} });
`;

let fixture: VerificationServer;
let headers: Record<string, string> = {};
let model: string;

const api = async (method: string, path: string, body?: unknown) => {
  if (method === "PATCH" && path.startsWith("/api/bots/") && body && typeof body === "object" && ("useMyChrome" in body || "browserTransport" in body))
    body = await confirmedBrowserFields(fixture.info.url, headers, path, body as Record<string, unknown>);
  const response = await fetch(fixture.info.url + path, { method, headers: { ...headers, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: response.status, body: (await response.json().catch(() => null)) as any };
};
const setEngine = (mode: "hang" | "ok") => {
  writeFileSync(join(fixture.info.dataDir, "engine-mode"), `${mode}\n`);
  appendFileSync(join(fixture.info.dataDir, "fake-agent-browser"), `# ${mode} ${Date.now()}\n`);
};
const dump = () => { try { return withTurnSecrets(JSON.parse(readFileSync(fixture.fixtureDumpPath, "utf8"))); } catch { return null; } };
const taskOf = async (bot: any) =>
  (await api("GET", "/api/bots?messages=0")).body.bots.find((b: any) => b.id === bot.id).tasks.find((t: any) => t.threadId === bot.threadId);
const routeLineOf = async (bot: any) => (await taskOf(bot))?.routeLine;
const consentCards = async (threadId: string) =>
  ((await api("GET", `/api/threads/${threadId}/messages?limit=200`)).body.messages as any[]).filter((message) => message.card?.tool === "local_computer_consent");
const createBot = async (name: string, patch: Record<string, unknown>) => {
  const created = await api("POST", "/api/bots", { name, modelSelection: { instanceId: "verification", model } });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  const bot = created.body.bot;
  const patched = await api("PATCH", `/api/bots/${bot.id}`, { composio: false, ...patch });
  expect(patched.status, JSON.stringify(patched.body)).toBe(200);
  return bot;
};
/** Start a held turn; return the servers the engine was handed. */
const startTurn = async (bot: any, label: string) => {
  rmSync(fixture.fixtureDumpPath, { force: true });
  expect((await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: `__fixture_hold_authority__ ${label}` })).status).toBe(202);
  await expect.poll(() => JSON.stringify(dump()?.prompt ?? ""), { timeout: 20_000 }).toContain(label);
  return dump()?.mcpConfig?.mcpServers ?? {};
};
const stopTurn = async (bot: any) => {
  await api("POST", `/api/bots/${bot.id}/interrupt`, { threadId: bot.threadId }).catch(() => undefined);
  await expect.poll(async () => (await taskOf(bot))?.busy, { timeout: 15_000 }).toBe(false);
};
/** The computer RPC exactly as the bot's own proxy issues it. */
const hostRpc = async (servers: any, method: "tools/call" | "tools/list" = "tools/call") => {
  const response = await fetch(`${fixture.info.url}/api/internal/host-computer`, { method: "POST",
    headers: { authorization: `Bearer ${servers.computer.env.MURAGE_CONTROL_TOKEN}`, "content-type": "application/json" },
    body: JSON.stringify(method === "tools/call" ? { method, params: { name: "fixture_ping", arguments: {} } } : { method }) });
  return { status: response.status, body: await response.json().catch(() => null) as any };
};
const midturnLine = { state: "screen", rung: 3, code: "midturn_screen", text: "" };
/** setup shared by the browser-mounted rows: both mounts really happened and no line was written at admission. */
const mountedTurn = async (bot: any, label: string) => {
  const servers = await startTurn(bot, label);
  expect({ computer: servers.computer !== undefined, browser: servers.browser !== undefined }, "setup: this computer and the browser mounted").toEqual({ computer: true, browser: true });
  return servers;
};

beforeAll(async () => {
  if (!LOCAL_MOUNTS) return;
  fixture = await launchVerificationServer({}, undefined, { instrumentationSource: instrumentation, portRange: { from: 18_499, span: 100 } });
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await api("GET", "/api/desktop-secret")).body.secret };
  model = (await api("GET", "/api/instances")).body.instances.find((engine: any) => engine.instanceId === "verification").models.options[0].id;
}, 90_000);
afterAll(async () => { await fixture?.close(); });

it.runIf(LOCAL_MOUNTS)("MT1 the first allowed computer call of a browser-mounted turn writes the mid-turn screen line, once", async () => {
  setEngine("ok");
  const bot = await createBot("Midturn first call", { computer: "local" });
  try {
    const servers = await mountedTurn(bot, "midturn-mt1");
    expect(await routeLineOf(bot), "setup: no line before the call").toBeUndefined();
    expect(JSON.stringify((await hostRpc(servers)).body), "setup: the call reached the driver").toContain("midturn-pong");
    expect(await routeLineOf(bot), "MT1 no mid-turn screen line").toEqual(midturnLine);
    expect(JSON.stringify((await hostRpc(servers)).body)).toContain("midturn-pong");
    expect(await routeLineOf(bot), "MT1 a second call changed the line").toEqual(midturnLine);
  } finally { await stopTurn(bot); }
}, 60_000);

it.runIf(LOCAL_MOUNTS)("MT2 listing the computer's tools writes no line", async () => {
  setEngine("ok");
  const bot = await createBot("Midturn list only", { computer: "local" });
  try {
    const servers = await mountedTurn(bot, "midturn-mt2");
    expect((await hostRpc(servers, "tools/list")).status, "setup: the listing was answered").toBe(200);
    expect(await routeLineOf(bot), "MT2 a tools/list wrote a line").toBeUndefined();
  } finally { await stopTurn(bot); }
}, 60_000);

// The owner's Don't allow on the one-time card (an Auto bot never asked): the call is refused, nothing moved to the screen.
it.runIf(LOCAL_MOUNTS)("MT3 a refused computer call writes no line", async () => {
  setEngine("ok");
  const bot = await createBot("Midturn refused", { computer: null });
  try {
    const servers = await mountedTurn(bot, "midturn-mt3");
    const pending = hostRpc(servers);
    await expect.poll(async () => (await consentCards(bot.threadId)).length, { timeout: 10_000, message: "setup: the one-time card was raised" }).toBe(1);
    const [card] = await consentCards(bot.threadId);
    expect((await api("POST", `/api/bots/${bot.id}/respond`, { threadId: bot.threadId, requestHandle: card.card.requestHandle, action: "deny" })).status).toBe(200);
    expect((await pending).body?.isError, "setup: the call was refused").toBe(true);
    expect(await routeLineOf(bot), "MT3 a refused call wrote a line").toBeUndefined();
  } finally { await stopTurn(bot); }
}, 60_000);

it.runIf(LOCAL_MOUNTS)("MT4 the owner's browser Off caps the mid-turn line", async () => {
  setEngine("ok");
  const bot = await createBot("Midturn off", { computer: "local" });
  expect((await api("PATCH", `/api/bots/${bot.id}`, { chrome: "off" })).status).toBe(200);
  try {
    const servers = await mountedTurn(bot, "midturn-mt4");
    expect(JSON.stringify((await hostRpc(servers)).body), "setup: the call reached the driver").toContain("midturn-pong");
    expect(await routeLineOf(bot), "MT4 Off did not cap the mid-turn line").toBeUndefined();
  } finally { await stopTurn(bot); }
}, 60_000);

// Rung 3 at admission (no browser mounted): the admission line and its code stay exactly as written (W-R1).
it.runIf(LOCAL_MOUNTS)("MT5 a call after the admission handover keeps the admission line and code", async () => {
  setEngine("hang");
  const bot = await createBot("Midturn admission", { computer: "local" });
  try {
    const servers = await startTurn(bot, "midturn-mt5");
    expect({ computer: servers.computer !== undefined, browser: servers.browser !== undefined }, "setup: this computer mounted, the browser did not").toEqual({ computer: true, browser: false });
    const admission = await routeLineOf(bot);
    expect(admission, "setup: the admission line").toEqual(expect.objectContaining({ state: "screen", rung: 3, text: handoverStatusLine("unavailable") }));
    expect(JSON.stringify((await hostRpc(servers)).body), "setup: the call reached the driver").toContain("midturn-pong");
    expect(await routeLineOf(bot), "MT5 the call replaced the admission line").toEqual(admission);
  } finally { await stopTurn(bot); }
}, 60_000);

// A stepped-down turn (the owner's Chrome never set up, the bot's own browser mounted) already shows its line; empty text never replaces it.
it.runIf(LOCAL_MOUNTS)("MT6 a line already shown is kept", async () => {
  setEngine("ok");
  const bot = await createBot("Midturn shown", { computer: null, hostComputerConsent: "allowed" });
  expect((await api("PATCH", `/api/bots/${bot.id}`, { useMyChrome: true, browserTransport: "extension" })).status).toBe(200);
  try {
    const servers = await mountedTurn(bot, "midturn-mt6");
    const shown = await routeLineOf(bot);
    expect(shown?.text, "setup: the stepped-down line is shown").toBeTruthy();
    expect(shown?.state, "setup: not a screen line").not.toBe("screen");
    expect(JSON.stringify((await hostRpc(servers)).body), "setup: the call reached the driver").toContain("midturn-pong");
    expect(await routeLineOf(bot), "MT6 the mid-turn line replaced a shown line").toEqual(shown);
  } finally { await stopTurn(bot); }
}, 60_000);

it.runIf(LOCAL_MOUNTS)("MT7 the next turn starts with no mid-turn line", async () => {
  setEngine("ok");
  const bot = await createBot("Midturn next turn", { computer: "local" });
  try {
    const servers = await mountedTurn(bot, "midturn-mt7a");
    expect(JSON.stringify((await hostRpc(servers)).body)).toContain("midturn-pong");
    expect(await routeLineOf(bot), "setup: the first turn wrote the line").toEqual(midturnLine);
  } finally { await stopTurn(bot); }
  try {
    expect((await api("PATCH", `/api/bots/${bot.id}`, { browser: false })).status, "setup: no browser mint next turn (it writes its own line), so only the request clear acts").toBe(200); await startTurn(bot, "midturn-mt7b");
    expect(await routeLineOf(bot), "MT7 the next turn kept the last turn's line").toBeUndefined();
  } finally { await stopTurn(bot); }
}, 90_000);

// MT1-AUTO (arb-rung3a B3 as ruled): a browser-mounted Auto turn whose engine (the fake CLI, on a __fixture_permission_tool__ message)
// dispatches one computer call through its real spawned proxy to the host route. No limits with Allow stored, so no card holds the call.
it.runIf(LOCAL_MOUNTS)("MT1-AUTO a browser-mounted Auto turn's engine calls this computer through its proxy: the mid-turn screen line", async () => {
  setEngine("ok");
  const bot = await createBot("Midturn auto engine", { computer: null });
  expect((await api("PATCH", `/api/bots/${bot.id}/tasks/${bot.threadId}`, { noLimits: true, acknowledgeNoLimits: true, acknowledgeLocalAuto: true })).status).toBe(200);
  expect((await api("PATCH", `/api/bots/${bot.id}`, { hostComputerConsent: "allowed" })).status).toBe(200);
  rmSync(fixture.fixtureDumpPath, { force: true });
  expect((await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "__fixture_permission_tool__ midturn-auto" })).status).toBe(202);
  const said = async () => ((await api("GET", `/api/threads/${bot.threadId}/messages?limit=200`)).body.messages as any[]).map((m) => String(m.text ?? "")).join("\n");
  try {
    await expect.poll(() => JSON.stringify(dump()?.prompt ?? ""), { timeout: 20_000, message: "setup: the turn started" }).toContain("midturn-auto");
    const servers = dump()?.mcpConfig?.mcpServers ?? {};
    expect({ computer: servers.computer !== undefined, browser: servers.browser !== undefined }, "setup: Auto mounted this computer and the browser").toEqual({ computer: true, browser: true });
    await expect.poll(async () => (await said()).match(/permission: [a-z ]+/)?.[0], { timeout: 20_000, message: "setup: the engine's computer call ran" }).toBe("permission: allowed");
    expect(await routeLineOf(bot), "MT1-AUTO no mid-turn screen line").toEqual(midturnLine);
  } finally { await stopTurn(bot); }
}, 60_000);

// MT8: the browserMounted term on its own: a turn on this computer with no browser and no admission handover (no line yet) moves nothing.
it.runIf(LOCAL_MOUNTS)("MT8 a call on a turn with no browser mounted and no admission line writes no line", async () => {
  setEngine("ok");
  const bot = await createBot("Midturn no browser", { computer: "local", browser: false });
  try {
    const servers = await startTurn(bot, "midturn-mt8");
    expect({ computer: servers.computer !== undefined, browser: servers.browser !== undefined }, "setup: this computer mounted, no browser").toEqual({ computer: true, browser: false });
    expect(await routeLineOf(bot), "setup: no admission line").toBeUndefined();
    expect(JSON.stringify((await hostRpc(servers)).body), "setup: the call reached the driver").toContain("midturn-pong");
    expect(await routeLineOf(bot), "MT8 a turn with no browser got the mid-turn line").toBeUndefined();
  } finally { await stopTurn(bot); }
}, 60_000);

// MT2-MT7 through the engine (ASTRA :15837): the same rows, but the computer RPC is issued by the fake CLI through the real spawned
// computer proxy (as MT1-AUTO), never by the test. A __fixture_permission_tool__ message makes the engine ask about one
// mcp__computer__fixture_ping call and, when allowed, run it on its mounted computer server; a held turn only connects (initialize +
// tools/list through the proxy, logged by the engine to mcp-list.log).
const said = async (bot: any) => ((await api("GET", `/api/threads/${bot.threadId}/messages?limit=200`)).body.messages as any[]).map((m) => String(m.text ?? "")).join("\n");
const listLog = () => join(fixture.info.dataDir, "mcp-list.log");
const computerListed = () => { try { return readFileSync(listLog(), "utf8").split("\n").filter((line) => line.includes('"name":"computer"')).length; } catch { return 0; } };
/** Start a turn whose engine asks about one computer call and runs it through its proxy; return the servers it was handed. */
const engineTurn = async (bot: any, label: string) => {
  rmSync(fixture.fixtureDumpPath, { force: true });
  expect((await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: `__fixture_permission_tool__ ${label}` })).status).toBe(202);
  await expect.poll(() => JSON.stringify(dump()?.prompt ?? ""), { timeout: 20_000, message: "setup: the turn started" }).toContain(label);
  return dump()?.mcpConfig?.mcpServers ?? {};
};
const engineVerdict = async (bot: any) => {
  await expect.poll(async () => (await said(bot)).match(/permission: [a-z ]+/)?.[0], { timeout: 20_000, message: "setup: the engine's computer call ran" }).toBe("permission: allowed");
};
const noLimits = async (bot: any) => {
  expect((await api("PATCH", `/api/bots/${bot.id}/tasks/${bot.threadId}`, { noLimits: true, acknowledgeNoLimits: true, acknowledgeLocalAuto: true })).status).toBe(200);
};

it.runIf(LOCAL_MOUNTS)("MT2-AUTO a browser-mounted Auto turn's engine only lists tools through its proxy: no line", async () => {
  setEngine("ok");
  const bot = await createBot("Midturn proxy list", { computer: null, hostComputerConsent: "allowed" });
  rmSync(listLog(), { force: true });
  try {
    await mountedTurn(bot, "midturn-mt2p");
    await expect.poll(computerListed, { timeout: 20_000, message: "setup: the engine listed the computer's tools through its proxy" }).toBeGreaterThan(0);
    expect(await routeLineOf(bot), "MT2-AUTO a tools/list wrote a line").toBeUndefined();
  } finally { await stopTurn(bot); }
}, 60_000);

it.runIf(LOCAL_MOUNTS)("MT3-AUTO an Auto turn (no No limits): the engine's computer call the owner refused on the one-time card writes no line", async () => {
  setEngine("ok");
  const bot = await createBot("Midturn proxy refused", { computer: null });
  try {
    const servers = await engineTurn(bot, "midturn-mt3p");
    expect({ computer: servers.computer !== undefined, browser: servers.browser !== undefined }, "setup: Auto mounted this computer and the browser").toEqual({ computer: true, browser: true });
    await expect.poll(async () => (await consentCards(bot.threadId)).length, { timeout: 20_000, message: "setup: the one-time card was raised" }).toBe(1);
    const [card] = await consentCards(bot.threadId);
    expect((await api("POST", `/api/bots/${bot.id}/respond`, { threadId: bot.threadId, requestHandle: card.card.requestHandle, action: "deny" })).status).toBe(200);
    await engineVerdict(bot);
    expect(await routeLineOf(bot), "MT3-AUTO a refused call wrote a line").toBeUndefined();
  } finally { await stopTurn(bot); }
}, 60_000);

it.runIf(LOCAL_MOUNTS)("MT4-PROXY the owner's browser Off caps the line for the engine's computer call", async () => {
  setEngine("ok");
  const bot = await createBot("Midturn proxy off", { computer: "local" });
  expect((await api("PATCH", `/api/bots/${bot.id}`, { chrome: "off" })).status).toBe(200);
  await noLimits(bot);
  try {
    const servers = await engineTurn(bot, "midturn-mt4p");
    expect({ computer: servers.computer !== undefined, browser: servers.browser !== undefined }, "setup: this computer and the browser mounted").toEqual({ computer: true, browser: true });
    await engineVerdict(bot);
    expect(await routeLineOf(bot), "MT4-PROXY Off did not cap the mid-turn line").toBeUndefined();
  } finally { await stopTurn(bot); }
}, 60_000);

it.runIf(LOCAL_MOUNTS)("MT5-PROXY the engine's computer call after the admission handover keeps the admission line and code", async () => {
  setEngine("hang");
  const bot = await createBot("Midturn proxy admission", { computer: "local" });
  await noLimits(bot);
  try {
    const servers = await engineTurn(bot, "midturn-mt5p");
    expect({ computer: servers.computer !== undefined, browser: servers.browser !== undefined }, "setup: this computer mounted, the browser did not").toEqual({ computer: true, browser: false });
    const admission = await routeLineOf(bot);
    expect(admission, "setup: the admission line").toEqual(expect.objectContaining({ state: "screen", rung: 3, text: handoverStatusLine("unavailable") }));
    await engineVerdict(bot);
    expect(await routeLineOf(bot), "MT5-PROXY the call replaced the admission line").toEqual(admission);
  } finally { await stopTurn(bot); }
}, 60_000);

it.runIf(LOCAL_MOUNTS)("MT6-PROXY a line already shown is kept when the engine calls this computer", async () => {
  setEngine("ok");
  const bot = await createBot("Midturn proxy shown", { computer: null, hostComputerConsent: "allowed" });
  expect((await api("PATCH", `/api/bots/${bot.id}`, { useMyChrome: true, browserTransport: "extension" })).status).toBe(200);
  await noLimits(bot);
  try {
    const servers = await engineTurn(bot, "midturn-mt6p");
    expect({ computer: servers.computer !== undefined, browser: servers.browser !== undefined }, "setup: this computer and the browser mounted").toEqual({ computer: true, browser: true });
    const shown = await routeLineOf(bot);
    expect(shown?.text, "setup: the stepped-down line is shown").toBeTruthy();
    expect(shown?.state, "setup: not a screen line").not.toBe("screen");
    await engineVerdict(bot);
    expect(await routeLineOf(bot), "MT6-PROXY the mid-turn line replaced a shown line").toEqual(shown);
  } finally { await stopTurn(bot); }
}, 60_000);

it.runIf(LOCAL_MOUNTS)("MT7-PROXY the engine's call writes the line and the next turn starts with none", async () => {
  setEngine("ok");
  const bot = await createBot("Midturn proxy next turn", { computer: "local" });
  await noLimits(bot);
  try {
    const servers = await engineTurn(bot, "midturn-mt7pa");
    expect({ computer: servers.computer !== undefined, browser: servers.browser !== undefined }, "setup: this computer and the browser mounted").toEqual({ computer: true, browser: true });
    await engineVerdict(bot);
    expect(await routeLineOf(bot), "MT7-PROXY the engine's call wrote no mid-turn line").toEqual(midturnLine);
  } finally { await stopTurn(bot); }
  try {
    expect((await api("PATCH", `/api/bots/${bot.id}`, { browser: false })).status, "setup: no browser mint next turn (it writes its own line), so only the request clear acts").toBe(200); await startTurn(bot, "midturn-mt7pb");
    expect(await routeLineOf(bot), "MT7-PROXY the next turn kept the last turn's line").toBeUndefined();
  } finally { await stopTurn(bot); }
}, 90_000);
