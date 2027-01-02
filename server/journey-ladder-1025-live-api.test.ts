// SPDX-License-Identifier: AGPL-3.0-or-later
// F32 browser ladder (1.0.25, DESIGN-JOURNEY-1024 sections 2 and 3), the rows that need a LIVE turn or an in-flight bind: a real
// browser command on the turn's own mount (POST /api/internal/unified-browser with the turn's credential), the owner's Off
// against a turn already on the legacy direct attach, and Off written while an admission or a bind is still in flight.
// Real server over HTTP with the isolated fake Claude CLI. Declared fakes, none of them the thing under test: the agent-browser
// binary and its native relay, the extension broker, the "this computer" host descriptor, the owner's Chrome for the direct
// attach (a fixed endpoint, its readiness answer and a proxy that records start and close), and one named wait point per
// in-flight row (before the direct readiness answer; between the extension service start and the binding's registration).
// Owners: ladder + witnesses = q1025-browserladder; the stored grant = q1024-journeybuild; rulings = MAIN.
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { fakeBrowserEngineProgram, FAKE_ENGINE_CHECK_MS } from "./testing/fake-browser-engine.ts";
import { USER_CHROME_ALLOW_REASON } from "../shared/browser-unavailable.ts";
import { confirmedBrowserFields } from "./testing/browser-choice.ts";
import { fakeHostDescriptorSource } from "./testing/fake-host-descriptor.ts";
import { withTurnSecrets } from "./testing/fixture-dump.ts";
import { turnSecret } from "./turn-credential.ts";

const COMPANION_TOKEN = "c".repeat(64);

const fakeHostSource = `import { createInterface } from 'node:readline';
const rl = createInterface({ input: process.stdin });
for await (const line of rl) {
  const rpc = JSON.parse(line);
  if (rpc.id === undefined) continue;
  let result;
  if (rpc.method === 'initialize') result = { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'ladder-fake-host', version: '1' } };
  else if (rpc.method === 'tools/list') result = { tools: [{ name: 'fixture_ping', description: 'No computer action', inputSchema: { type: 'object', properties: {} } }] };
  else result = { isError: true, content: [{ type: 'text', text: 'unsupported fixture request' }] };
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result }) + String.fromCharCode(10));
}`;

const instrumentation = `
const fs = await import('node:fs');
const path = await import('node:path');
const { registerHooks } = await import('node:module');
process.env.MURAGE_USER_DATA = process.env.MURAGE_DATA_DIR;
process.env.MURAGE_COMPANION_TOKEN = ${JSON.stringify(COMPANION_TOKEN)};
const dataDir = fs.realpathSync(process.env.MURAGE_DATA_DIR);

${fakeHostDescriptorSource({ driverSource: fakeHostSource, driverEnv: { FIXTURE_HOST_SECRET: "'synthetic-host-only'" } })}

const mode = path.join(dataDir, 'engine-mode');
fs.writeFileSync(mode, 'ok\\n');
globalThis.__ladderExtensionMode = path.join(dataDir, 'extension-mode');
fs.writeFileSync(globalThis.__ladderExtensionMode, 'none\\n');
const binary = path.join(dataDir, 'fake-agent-browser');
fs.writeFileSync(binary, ${fakeBrowserEngineProgram("mode")}, { mode: 0o755 });
process.env.MURAGE_AGENT_BROWSER_PATH = binary;
process.env.FAKE_CLAUDE_DUMP_EACH_TURN = '1';
// One named gate for the in-flight rows: the point named in the gate file announces itself and waits for the test's release;
// 'uncoded:<point>' fails there with a plain, uncoded error instead.
globalThis.__ladderGate = async (point) => {
  const file = path.join(dataDir, 'gate');
  let mode = '';
  try { mode = fs.readFileSync(file, 'utf8').trim(); } catch {}
  if (mode === 'uncoded:' + point) throw new Error('fixture uncoded failure');
  if (mode !== point) return;
  fs.writeFileSync(file + '.started', '1');
  while (!fs.existsSync(file + '.release')) await new Promise(r => setTimeout(r, 25));
};
globalThis.__ladderProxyLog = path.join(dataDir, 'proxy-log');
fs.writeFileSync(globalThis.__ladderProxyLog, '');
globalThis.__ladderSlowCall = path.join(dataDir, 'slow-call');
registerHooks({ load(url, context, nextLoad) {
  // The owner's Chrome for the legacy direct attach: a fixed endpoint, a readiness answer and a proxy that only records its start and close.
  if (url.endsWith('/user-chrome.ts')) {
    let source = fs.readFileSync(new URL(url), 'utf8');
    const swaps = [
      ['export async function userChromeListening(dataDir: string = userChromeDataDir(), timeoutMs = 1000): Promise<"listening" | "off"> {', ' return "listening";'],
      ['export function readUserChromeEndpoint(dataDir: string = userChromeDataDir()): string | null {', ' return "ws://127.0.0.1:9222/devtools/browser/fixture";'],
    ];
    for (const [anchor, body] of swaps) { if (!source.includes(anchor)) throw new Error('Direct fixture anchor changed: ' + anchor); source = source.replace(anchor, anchor + body); }
    return { format: 'module-typescript', shortCircuit: true, source };
  }
  if (url.endsWith('/browser-direct-readiness.ts')) return { format: 'module', shortCircuit: true, source: \`
    export function directConnectionState(proxy, endpoint) { return proxy?.chromeEndpoint === endpoint ? proxy.state : 'absent'; }
    export async function observeDirectReadiness() { await globalThis.__ladderGate('readiness'); return 'ready'; }
  \` };
  if (url.endsWith('/user-chrome-proxy.ts')) return { format: 'module', shortCircuit: true, source: \`
    import { appendFileSync } from 'node:fs';
    export class UserChromeProxy { static async start(endpoint) {
      appendFileSync(globalThis.__ladderProxyLog, 'start\\\\n');
      return { chromeEndpoint: endpoint, state: 'allowed', engineUrl: endpoint, guardUrl: endpoint, botScope: () => new Set(),
        async close() { if (this.state !== 'closed') { this.state = 'closed'; appendFileSync(globalThis.__ladderProxyLog, 'close\\\\n'); } } };
    } }
  \` };
  if (url.endsWith('/browser-extension-integration.ts')) {
    // The gate sits between the service start and the registration of the binding, in the turn's bind and in the external client's.
    let source = fs.readFileSync(new URL(url), 'utf8');
    for (const [method, point] of [['async bind(bot: BotRecord, threadId: string', 'bind'], ['async externalBind(identity: {', 'external-bind']]) {
      const at = source.indexOf(method), line = 'const service = await this.start();', next = source.indexOf(line, at);
      if (at < 0 || next < 0 || next - at > 400) throw new Error('Bind fixture anchor changed: ' + method);
      source = source.slice(0, next) + line + " await globalThis.__ladderGate('" + point + "');" + source.slice(next + line.length);
    }
    return { format: 'module-typescript', shortCircuit: true, source };
  }
  if (url.endsWith('/browser-extension-registration.mjs')) return { format: 'module', shortCircuit: true, source: "export async function connectOwnerBrowser(input){if(!input.ownerConfirmed)throw Error('consent');return {status:'installed',connected:false}};export async function removeOwnerBrowser(){return {status:'removed'}}" };
  if (url.endsWith('/browser-extension-broker.ts')) return { format: 'module', shortCircuit: true, source: \`
    import { readFileSync } from 'node:fs';
    export async function startBrowserExtensionBroker() {
      const bindings = new Map();
      const paired = () => readFileSync(globalThis.__ladderExtensionMode, 'utf8').trim() !== 'none';
      return { configPath: '/fixture-only/no-native-registration',
        profiles: () => paired() ? [{ version: 1, type: 'hello', profileId: 'fixture_profile', browser: 'chromium', extensionVersion: '1', capabilities: ['scoped_cdp', 'durable_stop', 'explicit_share', 'manual_pause', 'unexpected_input_pause', 'engine_cdp_v1', 'ordered_requests_v1'] }] : [],
        close: async () => {},
        request: async (profile, command) => {
          let b = bindings.get(command.bindingId);
          // 'gated': a bind waits, after announcing itself, until the test releases it (an Off written while a bind is in flight).
          if (command.operation === 'bind' && readFileSync(globalThis.__ladderExtensionMode, 'utf8').trim() === 'gated') {
            const { writeFileSync, existsSync } = await import('node:fs');
            writeFileSync(globalThis.__ladderExtensionMode + '.bind-started', '1');
            while (!existsSync(globalThis.__ladderExtensionMode + '.bind-release')) await new Promise(r => setTimeout(r, 25));
          }
          if (!b && (command.operation === 'stop' || command.operation === 'pause')) { b = { generation: 1, state: 'active', tabs: [] }; bindings.set(command.bindingId, b); }
          if (command.operation === 'bind' && !b) { b = { generation: 1, state: 'active', tabs: [{ tabId: bindings.size + 1, navigationEpoch: 1, origin: 'null', url: 'about:blank' }] }; bindings.set(command.bindingId, b); }
          if (command.operation === 'stop' || command.operation === 'pause') { b.generation++; b.state = command.operation === 'stop' ? 'stopped' : 'paused'; }
          return { version: 1, type: 'response', id: command.id, bindingId: command.bindingId, generation: command.generation, result: b };
        } };
    }
  \` };
  if (url.endsWith('/browser-native-relay.ts')) return { format: 'module', shortCircuit: true, source: \`
    // The stand-in keeps the real relay's one contract with the server (NativeBrowserOptions.permit): a call made while the grant it was
    // handed reads false, or with a per-call grant (the calling step's own authorization) that reads false, is recorded as refused and
    // not served. The real relay's own send point is witnessed in journey-ladder-1025-relay.test.ts.
    // It also keeps the real relay's close (browser-native-relay.ts close: retired, then every send fails 'active'): a call after close is recorded as closed and not served.
    // slow-call.gone: the bot's tab is found closed once the held call answers; like the real relay's replacement tab (tabGone), the new
    // tab is asked for only while both grants still read true, else it is recorded as refused (relay.test.ts R9 witnesses the real one).
    export function createNativeBrowser(spec, options) { let closed = false; return {
      pages: async () => { await globalThis.__ladderGate('pages'); return [{ id: 'fixture-tab' }]; }, request: async (method, params, call) => { if (closed) { (await import('node:fs')).appendFileSync(globalThis.__ladderSlowCall + '.calls', 'closed:' + String(params?.name ?? method) + ' '); throw Object.assign(new Error('Browser session is closing'), { status: 409, code: 'browser_closing' }); } if ((options?.permit && !options.permit()) || (call?.permit && !call.permit())) { (await import('node:fs')).appendFileSync(globalThis.__ladderSlowCall + '.calls', 'refused:' + String(params?.name ?? method) + ' '); throw Object.assign(new Error('This turn can no longer use the browser.'), { status: 409, code: 'browser_not_authorized' }); } (await import('node:fs')).appendFileSync(globalThis.__ladderSlowCall + '.calls', String(params?.name ?? method) + ' '); if (method === 'tools/list') return { tools: [{ name: 'agent_browser_snapshot', inputSchema: { type: 'object', properties: {} } }] }; if ((await import('node:fs')).existsSync(globalThis.__ladderSlowCall)) await new Promise(r => setTimeout(r, 3600)); if ((await import('node:fs')).existsSync(globalThis.__ladderSlowCall + '.gone')) { await globalThis.__ladderGate('tab-gone'); (await import('node:fs')).appendFileSync(globalThis.__ladderSlowCall + '.calls', ((options?.permit && !options.permit()) || (call?.permit && !call.permit()) ? 'refused:' : '') + 'tab-replacement '); return { isError: true, content: [{ type: 'text', text: 'The bot tab was closed.' }] }; } if ((await import('node:fs')).existsSync(globalThis.__ladderSlowCall + '.fail')) throw new Error('fixture page failure'); return { content: [{ type: 'text', text: 'Fixture page' }] }; },
      protected: async () => (await import('node:fs')).existsSync(globalThis.__ladderSlowCall + '.protect'), resetStream() {}, input() {}, command: async () => '',
      connect: async () => 'fixture-stream', close: async () => { closed = true; },
    }; }
  \` };
  if (url.endsWith('/browser-engine.ts')) {
    const source = fs.readFileSync(new URL(url), 'utf8');
    // Each anchor is checked on its own, so a moved anchor fails here instead of a silent 20 s check or a refused launch.
    const anchors = [/AGENT_BROWSER_VERIFY_TIMEOUT_MS = [0-9_]+/, 'export function agentBrowserIntegration('];
    for (const anchor of anchors) if (!(typeof anchor === 'string' ? source.includes(anchor) : anchor.test(source))) throw new Error('Browser engine fixture anchor changed: ' + anchor);
    const patched = source.replace(anchors[0], 'AGENT_BROWSER_VERIFY_TIMEOUT_MS = ${FAKE_ENGINE_CHECK_MS}')
      // Container hosts refuse real engine launches; the native relay above is fake, so mount a stub spec instead (it keeps the one
      // field that marks the owner's Chrome, the DevTools address, as the real spec does).
      .replace(anchors[1], 'function unusedRealAgentBrowserIntegration(')
      + String.fromCharCode(10) + 'export function agentBrowserIntegration(input) { return { command: input.binaryPath, args: [], env: { HOME: input.dataDir, AGENT_BROWSER_SESSION: input.session, AGENT_BROWSER_SOCKET_DIR: input.dataDir, ...(input.attachCdpUrl ? { AGENT_BROWSER_CDP: input.attachCdpUrl } : {}) } }; }';
    return { format: 'module-typescript', shortCircuit: true, source: patched };
  }
  return nextLoad(url, context);
} });
`;

let fixture: VerificationServer;
let headers: Record<string, string> = {};
let model: string;

const api = async (method: string, path: string, body?: unknown, as: Record<string, string> = headers) => {
  if (method === "PATCH" && path.startsWith("/api/bots/") && body && typeof body === "object" && ("useMyChrome" in body || "browserTransport" in body))
    body = await confirmedBrowserFields(fixture.info.url, headers, path, body as Record<string, unknown>);
  const response = await fetch(fixture.info.url + path, { method, headers: { ...as, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: response.status, body: (await response.json()) as any };
};
const data = (name: string) => join(fixture.info.dataDir, name);
const setExtension = (mode: "paired" | "none") => writeFileSync(data("extension-mode"), `${mode}\n`);
/** Arm one wait point (or an uncoded failure at it); `release` lets the waiting call go on. */
const gate = {
  arm: (point: string) => { rmSync(data("gate.started"), { force: true }); rmSync(data("gate.release"), { force: true }); writeFileSync(data("gate"), `${point}\n`); },
  reached: (timeout = 20_000) => expect.poll(() => existsSync(data("gate.started")), { timeout }).toBe(true),
  release: () => { writeFileSync(data("gate.release"), "1"); },
  clear: () => { rmSync(data("gate"), { force: true }); },
};
/** What the fixture's stand-in for the owner's Chrome saw since the last reset: one "start" per connection opened, one "close" per connection closed. */
const proxyLog = () => readFileSync(data("proxy-log"), "utf8").split("\n").filter(Boolean);
const resetProxyLog = () => writeFileSync(data("proxy-log"), "");
const dump = () => {
  try { return withTurnSecrets(JSON.parse(readFileSync(fixture.fixtureDumpPath, "utf8"))); } catch { return null; }
};
const liveBot = async (id: string) => (await api("GET", "/api/bots?messages=0")).body.bots.find((b: any) => b.id === id);
const createBot = async (name: string) => {
  const created = await api("POST", "/api/bots", { name, modelSelection: { instanceId: "verification", model } });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  expect((await api("PATCH", `/api/bots/${created.body.bot.id}`, { composio: false })).status).toBe(200);
  return created.body.bot;
};
const selectExtension = async (bot: any, profileId?: string) => {
  const selected = await api("PATCH", `/api/bots/${bot.id}`, { useMyChrome: true, browserTransport: "extension", ...(profileId ? { browserExtensionProfileId: profileId } : {}) });
  expect(selected.status, JSON.stringify(selected.body)).toBe(200);
};
const selectDirect = async (bot: any) => {
  const selected = await api("PATCH", `/api/bots/${bot.id}`, { useMyChrome: true });
  expect(selected.status, JSON.stringify(selected.body)).toBe(200);
};
/** Only one bot may hold the owner's Chrome on the direct attach: each direct row hands it back for the next one. */
const leaveDirect = async (bot: any) => { await api("PATCH", `/api/bots/${bot.id}`, { useMyChrome: false }); };
type Turn = { system: string; servers: Record<string, any> };
const captured = (): Turn => ({ system: String(dump()?.systemPrompt ?? ""), servers: (dump()?.mcpConfig?.mcpServers ?? {}) as Record<string, any> });
const busy = async (bot: any) => (await liveBot(bot.id)).tasks.find((t: any) => t.threadId === bot.threadId)?.busy;
/** Send one owner message; resolves when the engine has been given the turn (it may still be running). */
const send = async (bot: any, text: string) => {
  rmSync(fixture.fixtureDumpPath, { force: true });
  expect((await api("POST", `/api/bots/${bot.id}/messages`, { text, threadId: bot.threadId })).status).toBe(202);
};
const started = (text: string) => expect.poll(() => JSON.stringify(dump()?.prompt ?? "").includes(text), { timeout: 30_000 }).toBe(true);
const settled = (bot: any) => expect.poll(() => busy(bot), { timeout: 20_000 }).toBe(false);
const runTurn = async (bot: any, text: string) => { await send(bot, text); await started(text); await settled(bot); return captured(); };
/** A turn the fake engine keeps open, so its browser mount can be driven while it is live. */
const holdTurn = async (bot: any, label: string) => { const text = `__fixture_hold_authority__ ${label}`; await send(bot, text); await started(label); return captured(); };
const interrupt = (bot: any) => api("POST", `/api/bots/${bot.id}/interrupt`, { threadId: bot.threadId });
/** One browser command of the live turn, sent the way its mounted proxy sends it. */
const browserRpc = async (servers: Record<string, any>, method: string, params?: object) => {
  const response = await fetch(fixture.info.url + "/api/internal/unified-browser", { method: "POST",
    headers: { authorization: `Bearer ${turnSecret("MURAGE_CONTROL_TOKEN", servers.browser.env)}`, "content-type": "application/json" },
    body: JSON.stringify({ method, params }) });
  return { status: response.status, text: await response.text() };
};
const command = (servers: Record<string, any>) => browserRpc(servers, "tools/call", { name: "agent_browser_snapshot", arguments: {} });
const botBindings = async (bot: any) => ((await api("GET", `/api/bots/${bot.id}/browser-extension`)).body.bindings as any[]).filter((b) => b.botId === bot.id);
const liveBindings = async (bot: any) => (await botBindings(bot)).filter((b) => b.state === "active");
const allowNotes = async (threadId: string) =>
  ((await api("GET", `/api/threads/${threadId}/messages?limit=200`)).body.messages as any[]).filter((m) => m.kind === "activity" && String(m.tool?.name ?? "").includes(USER_CHROME_ALLOW_REASON));

beforeAll(async () => {
  fixture = await launchVerificationServer({}, undefined, { instrumentationSource: instrumentation, portRange: { from: 18_741, span: 1 } });
  const proof = await api("GET", "/api/desktop-secret");
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.body.secret };
  model = (await api("GET", "/api/instances")).body.instances.find((engine: any) => engine.instanceId === "verification").models.options[0].id;
  expect((await api("PATCH", "/api/config", { features: { browser: true } })).status).toBe(200);
}, 60_000);

afterAll(async () => {
  await fixture?.close();
});

// MAIN-RULING 2026-12-16T06:28:43Z :32647 (Sean 12-09) replaces the step-down: a not-connected owner's-browser turn keeps its own tools and is
// never served by the bot's own browser; its command says the owner's browser is not connected, and Off cuts the turn off like any owner's-browser turn.
it("V1 a not-connected owner's-browser turn is never served by the bot's own browser, and an Off cuts it off", async () => {
  setExtension("none"); gate.clear();
  const bot = await createBot("Ladder live stepdown fixture");
  await selectExtension(bot);
  const turn = await holdTurn(bot, "v1-stepdown look at the shop page");
  try {
    expect(turn.servers.browser?.env?.MURAGE_BROWSER_TRANSPORT, "V1 the turn stepped down from the owner's browser").toBe("extension");
    const first = await command(turn.servers);
    expect(first.text, "V1 the bot's own browser served the command").not.toContain("Fixture page");
    expect(first, "V1 not connected").toMatchObject({ status: 409, text: expect.stringContaining("The owner's browser is not connected right now.") });
    expect(await allowNotes(bot.threadId), "the extension turn was treated as the direct Chrome attach").toEqual([]);
    expect((await api("PATCH", `/api/bots/${bot.id}`, { chrome: "off" })).status).toBe(200);
    expect((await command(turn.servers)).status, "Off left the owner's-browser turn on").toBe(403);
  } finally { await interrupt(bot); }
}, 120_000);

it("V2 Off cuts off a turn that is already on the owner's Chrome through the legacy direct attach: its next command is refused", async () => {
  setExtension("none"); gate.clear();
  const bot = await createBot("Ladder live direct fixture");
  await selectDirect(bot);
  const turn = await holdTurn(bot, "v2-direct read my inbox");
  try {
    // Control: the turn is on the owner's Chrome and a command is served there.
    expect(turn.servers.browser, "no browser route was mounted").toBeDefined();
    expect(turn.system).not.toContain("This turn's browser: builtin");
    expect(await command(turn.servers)).toMatchObject({ status: 200, text: expect.stringContaining("Fixture page") });
    const off = await api("PATCH", `/api/bots/${bot.id}`, { chrome: "off" });
    expect(await command(turn.servers), "a command reached the owner's Chrome after Off").toEqual({ status: 403, text: JSON.stringify({ error: "browser turn is no longer authorized" }) });
    expect(off.status, JSON.stringify(off.body)).toBe(200);
  } finally { await interrupt(bot); await settled(bot); await leaveDirect(bot); }
}, 120_000);

it("V3 Off at the write lets go of the legacy direct attach in the same request: the connection to the owner's Chrome is closed", async () => {
  setExtension("none"); gate.clear();
  const bot = await createBot("Ladder direct release fixture");
  await selectDirect(bot);
  resetProxyLog();
  try {
    const turn = await holdTurn(bot, "v3 read my orders page");
    expect(turn.servers.browser, "no browser route was mounted").toBeDefined();
    expect(await command(turn.servers)).toMatchObject({ status: 200, text: expect.stringContaining("Fixture page") });
    await interrupt(bot); await settled(bot);
    // Control: the turn attached to the owner's Chrome, and that one connection is still open after the turn.
    expect(proxyLog()).toEqual(["start"]);
    await api("PATCH", `/api/bots/${bot.id}`, { chrome: "off" });
    expect(proxyLog(), "the connection to the owner's Chrome stayed open after Off").toEqual(["start", "close"]);
  } finally { if (await busy(bot)) { await interrupt(bot); await settled(bot); } await leaveDirect(bot); }
}, 120_000);

it("V4 Off during the first direct browser command prevents the attach and the next turn uses the bot's browser", async () => {
  setExtension("none"); gate.clear();
  const bot = await createBot("Ladder direct race fixture");
  await selectDirect(bot);
  resetProxyLog();
  try {
    const turn = await holdTurn(bot, "v4 read my account page");
    gate.arm("readiness");
    const step = command(turn.servers);
    let answer: Awaited<typeof step>;
    try {
      await gate.reached();
      expect((await api("PATCH", `/api/bots/${bot.id}`, { chrome: "off" })).status).toBe(200);
    } finally { gate.release(); answer = await step; }
    expect(answer).toMatchObject({ status: 409, text: expect.stringContaining("browser_not_authorized") });
    expect(proxyLog(), "the browser command attached to Chrome after Off").toEqual([]);
    await interrupt(bot); await settled(bot); gate.clear();
    const next = await holdTurn(bot, "v4 read again with the grant Off");
    expect(next.system).toContain("This turn's browser: builtin");
    expect(await command(next.servers)).toMatchObject({ status: 200, text: expect.stringContaining("Fixture page") });
  } finally {
    gate.release(); gate.clear();
    if (await busy(bot)) { await interrupt(bot); await settled(bot); }
    await leaveDirect(bot);
  }
}, 120_000);

it("V5 the Browser panel does not attach to the owner's Chrome for a bot under Off either", async () => {
  setExtension("none"); gate.clear();
  const bot = await createBot("Ladder direct panel fixture");
  await selectDirect(bot);
  await api("PATCH", `/api/bots/${bot.id}`, { chrome: "off" });
  resetProxyLog();
  await api("GET", `/api/bots/${bot.id}/browser`);
  const underOff = proxyLog();
  // Control: the same request with the grant no longer Off does attach (one connection opened), so the row above is the Off.
  await api("PATCH", `/api/bots/${bot.id}`, { chrome: "on" });
  resetProxyLog();
  await api("GET", `/api/bots/${bot.id}/browser`);
  const afterOn = proxyLog();
  await leaveDirect(bot);
  expect(underOff, "the panel attached to the owner's Chrome under Off").toEqual([]);
  expect(afterOn).toEqual(["start"]);
}, 120_000);

it("V6 Off written before the turn's binding exists (the write's sweep finds nothing to stop) still wins once the bind completes", async () => {
  setExtension("paired"); gate.clear();
  const bot = await createBot("Ladder prebind race fixture");
  expect((await api("POST", `/api/bots/${bot.id}/browser-extension`, { action: "connect" })).status).toBe(200);
  await selectExtension(bot, "fixture_profile");
  gate.arm("bind");
  const text = "v6 read my account page while the browser service is still starting";
  await send(bot, text);
  let duringWrite: any[] = [];
  try {
    await gate.reached();
    await api("PATCH", `/api/bots/${bot.id}`, { chrome: "off" });
    duringWrite = await botBindings(bot);
  } finally { gate.release(); }
  await started(text); await settled(bot); gate.clear();
  const turn = captured();
  // Setup proof: no binding existed when Off was written, so nothing but the admission's own re-check can have stopped it.
  expect(duringWrite).toEqual([]);
  expect(await liveBindings(bot), "the turn's binding in the owner's browser stayed live under Off").toHaveLength(0);
  expect(turn.servers.browser?.env?.MURAGE_BROWSER_TRANSPORT).toBeUndefined();
  expect(turn.servers.browser, "no browser route was mounted").toBeDefined();
}, 120_000);

it("V7 Off written while the external browser client's bind is in flight: the client is refused and nothing stays bound", async () => {
  setExtension("paired"); gate.clear();
  const any = (await api("GET", "/api/bots?messages=0")).body.bots[0];
  expect((await api("POST", `/api/bots/${any.id}/browser-extension`, { action: "connect" })).status).toBe(200);
  expect((await api("POST", "/api/browser-extension/clients", { action: "enabled", enabled: true })).status).toBe(200);
  const preview = await api("POST", "/api/browser-extension/clients", { action: "preview", label: "Ladder external race fixture", profileId: "fixture_profile" });
  const paired = await api("POST", "/api/browser-extension/clients", { action: "pair", label: "Ladder external race fixture", profileId: "fixture_profile", disclosureKey: preview.body.disclosure?.disclosureKey });
  expect(paired.status, JSON.stringify(paired.body)).toBe(201);
  const saved = JSON.parse(readFileSync(paired.body.config.mcpServers["murage-browser"].env.MURAGE_BROWSER_MCP_CONFIG, "utf8"));
  const client = { authorization: `Bearer ${saved.token}`, "x-murage-browser-client": saved.clientId };
  const clientBot = { id: paired.body.botId };
  gate.arm("external-bind");
  const call = api("POST", "/api/browser-extension/mcp", { method: "tools/list" }, client);
  let duringWrite: any[] = [];
  try {
    await gate.reached();
    await api("PATCH", `/api/bots/${clientBot.id}`, { chrome: "off" });
    duringWrite = await botBindings(clientBot);
  } finally { gate.release(); }
  const answer = await call; gate.clear();
  expect(duringWrite).toEqual([]);
  expect(await liveBindings(clientBot), "the client's binding in the owner's browser stayed live under Off").toHaveLength(0);
  expect(answer).toEqual({ status: 403, body: { error: "Browser client access was revoked." } });
}, 120_000);

it("V8 only a coded refusal of the owner's browser steps down: an uncoded failure of the bind leaves the turn where it was (no other route)", async () => {
  setExtension("paired"); gate.clear();
  const bot = await createBot("Ladder uncoded fixture");
  expect((await api("POST", `/api/bots/${bot.id}/browser-extension`, { action: "connect" })).status).toBe(200);
  await selectExtension(bot, "fixture_profile");
  writeFileSync(data("gate"), "uncoded:bind\n");
  let turn: Turn;
  try { turn = await runTurn(bot, "v8 open my dashboard in my browser"); } finally { gate.clear(); }
  expect(turn.servers.browser, "an uncoded failure moved the turn to another browser").toBeUndefined();
  // Control: the same bot, with the failure gone, is served by the owner's browser, so the row above was the failure and nothing else.
  expect((await runTurn(bot, "v8 open the dashboard again")).servers.browser?.env?.MURAGE_BROWSER_TRANSPORT).toBe("extension");
}, 120_000);

it("V9 Off written while the owner holds their Chrome: the write still answers, and the attach is let go of when the hold ends", async () => {
  setExtension("none"); gate.clear();
  const bot = await createBot("Ladder direct held fixture");
  await selectDirect(bot);
  resetProxyLog();
  const panel = await api("GET", `/api/bots/${bot.id}/browser`);
  const held = await api("POST", `/api/bots/${bot.id}/browser`, { action: "take", expectedKey: panel.body.sessionKey, expectedRevision: panel.body.selectionRevision });
  const off = await api("PATCH", `/api/bots/${bot.id}`, { chrome: "off" });
  const duringHold = proxyLog();
  const back = await api("POST", `/api/bots/${bot.id}/browser`, { action: "release", expectedKey: panel.body.sessionKey, expectedRevision: panel.body.selectionRevision, control: held.body.control });
  let afterHold: string[] = [];
  for (let i = 0; i < 60 && afterHold.length < 2; i++) { await new Promise((r) => setTimeout(r, 100)); afterHold = proxyLog(); }
  await leaveDirect(bot);
  // Setup proof: the owner really held the browser, so the write could not close the connection there and then.
  expect(held.status, JSON.stringify(held.body)).toBe(200);
  expect(duringHold).toEqual(["start"]);
  expect(back.status, JSON.stringify(back.body)).toBe(200);
  expect(off.status, JSON.stringify(off.body)).toBe(200);
  expect(afterHold, "the connection to the owner's Chrome stayed open after the hold ended under Off").toEqual(["start", "close"]);
}, 120_000);

it("V10 Off refuses the external browser client before anything is bound: no binding of any state is made in the owner's browser", async () => {
  setExtension("paired"); gate.clear();
  const preview = await api("POST", "/api/browser-extension/clients", { action: "preview", label: "Ladder external off fixture", profileId: "fixture_profile" });
  const paired = await api("POST", "/api/browser-extension/clients", { action: "pair", label: "Ladder external off fixture", profileId: "fixture_profile", disclosureKey: preview.body.disclosure?.disclosureKey });
  expect(paired.status, JSON.stringify(paired.body)).toBe(201);
  const saved = JSON.parse(readFileSync(paired.body.config.mcpServers["murage-browser"].env.MURAGE_BROWSER_MCP_CONFIG, "utf8"));
  const client = { authorization: `Bearer ${saved.token}`, "x-murage-browser-client": saved.clientId };
  const clientBot = { id: paired.body.botId };
  await api("PATCH", `/api/bots/${clientBot.id}`, { chrome: "off" });
  const answer = await api("POST", "/api/browser-extension/mcp", { method: "tools/list" }, client);
  expect(await botBindings(clientBot), "the refused client still reached the owner's browser").toEqual([]);
  expect(answer).toEqual({ status: 403, body: { error: "Browser client access was revoked." } });
}, 120_000);

it("V11 Off caps the owner's browser at admission: the turn never binds there at all (not bound and then stopped)", async () => {
  setExtension("paired"); gate.clear();
  const bot = await createBot("Ladder off nobind fixture");
  expect((await api("POST", `/api/bots/${bot.id}/browser-extension`, { action: "connect" })).status).toBe(200);
  await selectExtension(bot, "fixture_profile");
  await api("PATCH", `/api/bots/${bot.id}`, { chrome: "off" });
  const turn = await runTurn(bot, "v11 read my orders page");
  expect(await botBindings(bot), "the turn reached the owner's browser under Off").toEqual([]);
  expect(turn.servers.browser, "no browser route was mounted").toBeDefined();
  expect(turn.servers.browser.env?.MURAGE_BROWSER_TRANSPORT).toBeUndefined();
}, 120_000);

// MAIN-RULING :32647: there is no stepped-down turn any more. A not-connected owner's-browser turn's failed command is answered in the
// extension's own words, never with the direct attach's Allow or remote-debugging wording, and never served by the bot's own browser.
it("V12 a failed command on a not-connected owner's-browser turn is answered in the extension's words, never the direct attach's", async () => {
  setExtension("none"); gate.clear();
  const bot = await createBot("Ladder live failure fixture");
  await selectExtension(bot);
  const turn = await holdTurn(bot, "v12-stepdown look at the shop page");
  try {
    writeFileSync(data("slow-call.fail"), "1");
    const failed = await command(turn.servers);
    rmSync(data("slow-call.fail"), { force: true });
    expect(failed.status).not.toBe(200);
    expect(failed.text, "the extension turn was answered for as the direct Chrome attach").not.toContain("browser_user_chrome");
    expect(failed.text).toContain("browser_extension_host_offline");
  } finally { rmSync(data("slow-call.fail"), { force: true }); await interrupt(bot); }
}, 120_000);

// V13 (MAIN q1026-ladderoff): the direct admission no longer moves the bot off a protected page. B13 (ad86bd7d53, port of
// q1026-browserfix f60b5edc9d): opening that tab at admission reaches the owner's Chrome, and its Allow, on a turn that may never
// browse; the turn's first browser step moves it instead (browser-control.ts dispatch -> freshTab). One row per way the owner takes
// their Chrome away while that step waits on the tab list (the gate at the relay's pages()), before its new tab is sent.
const pairedPhone = { "x-murage-companion": "1", "x-murage-companion-token": COMPANION_TOKEN };
// A mode change made while the bot is busy is queued (browser-mode-transition.ts applyBrowserChoice, pendingBrowserChoice) and applied
// once the turn is idle, so during the step the stored mode is still My Chrome. Its row proves that, then that once the change is applied
// the attach is let go and nothing more is opened in or attached to the owner's Chrome.
type Withdraw = { label: string; withdraw: (bot: any) => Promise<unknown>; offStored: boolean; nextBuiltin: boolean; queued?: true };
const withdrawals: Withdraw[] = [
  { label: "Off from the desktop", withdraw: (bot) => api("PATCH", `/api/bots/${bot.id}`, { chrome: "off" }), offStored: true, nextBuiltin: true },
  { label: "Off from the paired phone", withdraw: (bot) => api("POST", `/api/bots/${bot.id}/browser-off`, {}, pairedPhone), offStored: true, nextBuiltin: true },
  { label: "Stop instead of Off", withdraw: interrupt, offStored: false, nextBuiltin: false },
  { label: "the mode changed from My Chrome to the bot's own browser", withdraw: (bot) => api("PATCH", `/api/bots/${bot.id}`, { useMyChrome: false }), offStored: false, nextBuiltin: true, queued: true },
];
for (const row of withdrawals) it(`V13 ${row.label} while the turn's first browser step is moving the bot off a protected page: ${row.queued ? "the change waits for the turn, then the attach is let go and nothing more reaches the owner's Chrome" : "no new tab is opened in the owner's Chrome"}`, async () => {
  setExtension("none"); gate.clear();
  const bot = await createBot(`Ladder direct protected fixture ${withdrawals.indexOf(row)}`);
  await selectDirect(bot);
  const stop = row.withdraw === interrupt;
  let reached = true, calls = "", stepStatus: number | "disconnected" = 0, next: Turn = { system: "", servers: {} }, bound = false, withdrawn: any = undefined, storedDuringStep: unknown, applied = false, afterApply: string[] = [], callsToApply = "", callsAfterApply = "";
  try {
    const first = await holdTurn(bot, "v13-direct open my account page");
    // The page becomes the owner's (protected) under the bot's step; the next turn's first step must move the bot to a tab of its own.
    writeFileSync(data("slow-call.protect"), "1");
    await command(first.servers);
    await interrupt(bot); await settled(bot);
    const second = await holdTurn(bot, "v13-direct carry on in my browser");
    bound = second.servers.browser !== undefined;
    if (stop) expect((await browserRpc(second.servers, "murage/floor-lift")).status).toBe(200);
    gate.arm("pages");
    const call = command(second.servers).then(reply => ({ reply }), (error: unknown) => ({ error }));
    try {
      await gate.reached();
      writeFileSync(data("slow-call.calls"), "");
      const taken = row.withdraw(bot);
      void taken.catch(() => undefined);
      if (stop) {
        // The floor probe has no browser side effects and reads this turn's capability immediately.
        await expect.poll(async () => [401, 403, 409].includes((await browserRpc(second.servers, "murage/floor-lift")).status), { timeout: 20_000 }).toBe(true);
      } else {
        await new Promise((r) => setTimeout(r, 700));
        storedDuringStep = (await liveBot(bot.id))?.useMyChrome;
      }
      gate.release();
      withdrawn = await taken;
    } catch { reached = false; } finally { gate.release(); }
    const result = await call;
    if ("error" in result) {
      if (!stop || (result.error as { cause?: { code?: string } })?.cause?.code !== "UND_ERR_SOCKET") throw result.error;
      stepStatus = "disconnected";
    } else stepStatus = result.reply.status;
    calls = readFileSync(data("slow-call.calls"), "utf8");
    // From the step's end: the turn goes idle, which applies a queued mode change.
    if (row.queued) { resetProxyLog(); writeFileSync(data("slow-call.calls"), ""); }
    await interrupt(bot); await settled(bot); gate.clear();
    if (row.queued) {
      for (let i = 0; i < 200 && !applied; i++) { await new Promise((r) => setTimeout(r, 100)); const now = await liveBot(bot.id); applied = now?.useMyChrome !== true && now?.browserMode === "builtin"; }
      callsToApply = readFileSync(data("slow-call.calls"), "utf8");
      await api("GET", `/api/bots/${bot.id}/browser`);
    }
    if (row.nextBuiltin) next = await runTurn(bot, "v13 read the page again");
    if (row.queued) { afterApply = proxyLog(); callsAfterApply = readFileSync(data("slow-call.calls"), "utf8"); }
  } finally { gate.clear(); rmSync(data("slow-call.protect"), { force: true }); await interrupt(bot); await leaveDirect(bot); }
  expect(bound, "setup: the second turn was not mounted on the owner's Chrome").toBe(true);
  expect(reached, "setup: the turn's first step never reached the protected-page move").toBe(true);
  expect([200, 202], `setup: the owner's change was not accepted: ${JSON.stringify(withdrawn)}`).toContain(withdrawn?.status);
  if (row.queued) {
    expect(storedDuringStep, "setup: the mode change was not queued behind the busy turn (the stored mode was not still My Chrome during the step)").toBe(true);
    expect(applied, "setup: the queued mode change was never applied once the turn was idle").toBe(true);
    expect(afterApply, "the attach to the owner's Chrome was not let go when the queued mode change applied, or a new one was made").toEqual(["close"]);
    expect(callsToApply.split(" "), "something was sent to the owner's Chrome between the step's end and the mode change applying").toEqual([""]);
    // The next turn runs in the bot's own browser (its calls share this log): no new tab, and no send tried on the let-go attach.
    expect(callsAfterApply.split(" ").filter((c) => c === "agent_browser_tab_new" || c.startsWith("closed:")), "the owner's Chrome was reached after the mode change applied").toEqual([]);
  } else {
    if (row.offStored) expect(calls.split(" "), "the relay attached to the owner's Chrome was not handed a grant that reads Off at its send").toContain("refused:agent_browser_tab_new");
    expect(calls.split(" "), `a new tab was opened in the owner's Chrome after ${row.label}`).not.toContain("agent_browser_tab_new");
    expect(stepStatus, "the step was answered as served after the owner took their Chrome away").not.toBe(200);
  }
  if (row.nextBuiltin) {
    expect(next.servers.browser, "no browser route was mounted").toBeDefined();
    expect(next.system).toContain("This turn's browser: builtin");
  }
}, 120_000);

// V15 (LEDGER-1027, MAIN-RULING q1026-ladderoff r2): the owner's Stop lands after the bot's own step was sent to their Chrome, and the
// bot's tab is then found closed. The relay replaces a closed tab by itself; the step hands it its own authorization so that, after
// Stop, no replacement tab is opened. The control row (no Stop) proves the same step does ask for one.
for (const stop of [true, false]) it(`V15 ${stop ? "Stop" : "control, no Stop"} while the bot's step on the owner's Chrome is out and its tab is then found closed: ${stop ? "no replacement tab is opened" : "the replacement tab is asked for"}`, async () => {
  setExtension("none"); gate.clear();
  const bot = await createBot(`Ladder direct tab gone fixture ${stop ? "stop" : "control"}`);
  await selectDirect(bot);
  let calls = "", bound = false;
  try {
    const turn = await holdTurn(bot, `v15-direct ${stop ? "stop" : "control"} look at my page`);
    bound = turn.servers.browser !== undefined;
    if (stop) expect((await browserRpc(turn.servers, "murage/floor-lift")).status).toBe(200);
    writeFileSync(data("slow-call.calls"), "");
    writeFileSync(data("slow-call.gone"), "1");
    gate.arm("tab-gone");
    const call = command(turn.servers).then(reply => ({ reply }), (error: unknown) => ({ error }));
    let stopping: ReturnType<typeof interrupt> | undefined;
    try {
      await gate.reached(5000);
      if (stop) {
        stopping = interrupt(bot);
        void stopping.catch(() => undefined);
        await expect.poll(async () => [401, 403, 409].includes((await browserRpc(turn.servers, "murage/floor-lift")).status), { timeout: 5000 }).toBe(true);
      }
    } finally { gate.release(); }
    if (stopping) expect((await stopping).status).toBe(200);
    const result = await call;
    if ("error" in result) {
      // Stop ends the stopped turn's own call (http-request-completion.ts); the server behind it must still be the same live process.
      if (!stop || (result.error as { cause?: { code?: string } })?.cause?.code !== "UND_ERR_SOCKET") throw result.error;
      expect({ exit: fixture.child.exitCode, signal: fixture.child.signalCode, pid: (await api("GET", "/api/health")).body.pid }).toEqual({ exit: null, signal: null, pid: fixture.info.pid });
    }
    await expect.poll(() => readFileSync(data("slow-call.calls"), "utf8").split(" "), { timeout: 5000 })
      .toContain(stop ? "refused:tab-replacement" : "tab-replacement");
    calls = readFileSync(data("slow-call.calls"), "utf8");
  } finally { gate.clear(); rmSync(data("slow-call.gone"), { force: true }); await interrupt(bot); await settled(bot); await leaveDirect(bot); }
  expect(bound, "setup: the turn was not mounted on the owner's Chrome").toBe(true);
  expect(calls.split(" "), "setup: the bot's step never reached the relay attached to the owner's Chrome").toContain("agent_browser_snapshot");
  if (stop) expect(calls.split(" "), "a replacement tab was opened in the owner's Chrome after Stop").not.toContain("tab-replacement");
  else expect(calls.split(" "), "control: the closed tab was not replaced while the step was still live").toContain("tab-replacement");
}, 120_000);

it("V14 under Off a bot selected on the legacy direct attach drives its own browser: that browser's relay is handed no grant to refuse with", async () => {
  setExtension("none"); gate.clear();
  const bot = await createBot("Ladder direct fallback fixture");
  await selectDirect(bot);
  expect((await api("PATCH", `/api/bots/${bot.id}`, { chrome: "off" })).status).toBe(200);
  const turn = await holdTurn(bot, "v14-direct read the news");
  try {
    expect(turn.servers.browser, "no browser route was mounted").toBeDefined();
    // The fallback is served: the owner's Off refuses the owner's Chrome only, never the bot's own browser.
    expect(await command(turn.servers), "the bot's own browser was refused under the owner's Off").toMatchObject({ status: 200, text: expect.stringContaining("Fixture page") });
    expect(turn.system).toContain("This turn's browser: builtin");
  } finally { await interrupt(bot); await settled(bot); await leaveDirect(bot); }
}, 120_000);

it("V16 Off then On after an Off that landed before the turn's binding existed: the admission's own Stop was Off's too, so the next turn gets a fresh binding", async () => {
  setExtension("paired"); gate.clear();
  const bot = await createBot("Ladder prebind on fixture");
  expect((await api("POST", `/api/bots/${bot.id}/browser-extension`, { action: "connect" })).status).toBe(200);
  await selectExtension(bot, "fixture_profile");
  gate.arm("bind");
  const text = "v16 read my account page while the browser service is still starting";
  await send(bot, text);
  let duringWrite: any[] = [];
  try {
    await gate.reached();
    await api("PATCH", `/api/bots/${bot.id}`, { chrome: "off" });
    duringWrite = await botBindings(bot);
  } finally { gate.release(); }
  await started(text); await settled(bot); gate.clear();
  // Setup proof: the write's sweep saw no binding. ASTRA 6d9c9765eb High (n4:12590): the bind re-reads its caller after saving and is never
  // sent once Off is stored, so there is no binding at all here (it used to be sent to Chrome and then stopped by the admission's re-check).
  expect(duringWrite).toEqual([]);
  expect((await botBindings(bot)).map((b) => b.state)).toEqual([]);
  expect((await api("PATCH", `/api/bots/${bot.id}`, { chrome: "on" })).status).toBe(200);
  const next = await runTurn(bot, "v16 read the account page again");
  expect(next.servers.browser?.env?.MURAGE_BROWSER_TRANSPORT, "the turn after On did not get the owner's browser").toBe("extension");
  expect((await botBindings(bot)).map((b) => b.state).sort()).toEqual(["active"]);
  expect(next.system, "a blocked extension page asks for its own browser control").toContain("do that step in the browser (Pause in Murage for Chrome first)");
  expect(next.system).not.toContain("Switching to the computer:");
}, 120_000);
