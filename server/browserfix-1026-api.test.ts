// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 1.0.26 browserfix (owner report 12-09), on a real server over HTTP with the fake Claude CLI.
// BF-A (spec witness a): the bot's mode is "My Chrome" (direct) and the owner's Chrome is connected. Asked to "use my browser",
//   the turn has the browser on that Chrome, and the screen helper (cua-driver, here a fake host driver) is never reached for a
//   web page: its own web tools are not listed, a call to one is refused before the driver, 0 driver calls. The turn's prompt
//   says the agent_browser tools ARE the owner's Chrome. Entry points: POST /api/bots/:id/messages, then
//   POST /api/internal/host-computer as the turn's host proxy calls it (server/index.ts route "/api/internal/host-computer").
// BF-E (spec witness e): the owner picks "My Chrome with the extension" and goes back to the bot's own browser while no extension
//   was ever paired. "The old browser connection is still closing" (bot.browserRelease) must not stay: the PATCH clears it.
//   The extension broker fails to start for real (its socket path is over the platform limit), as it can on a Mac.
//   Entry point: PATCH /api/bots/:id (server/index.ts browserChoice).
// Declared fakes, none the thing under test: the agent-browser binary and its native relay, Chrome's Allow observation
// (browser-direct-readiness), the owner's Chrome (a CDP WebSocket answering on the browser path), the host driver.
// Owners: fix + witnesses = q1026-browserfix; rulings = MAIN.
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { WebSocketServer } from "ws";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { confirmedBrowserFields } from "./testing/browser-choice.ts";
import { fakeHostDescriptorSource } from "./testing/fake-host-descriptor.ts";
import { withTurnSecrets } from "./testing/fixture-dump.ts";
import { spawnBoundProxy } from "./testing/bound-proxy-fixture.ts";
import { USER_CHROME_ALLOW_REASON } from "../shared/browser-unavailable.ts";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
// The chat row is client code (JSX), outside the server's type program: loaded at run time by path.
const CHAT_ROW = "../src/components/BrowserUnavailableRow.tsx";
const drawNote = async (props: { reason: string; botId: string; botName: string }): Promise<string> =>
  renderToStaticMarkup(createElement((await import(/* @vite-ignore */ CHAT_ROW)).BrowserUnavailableRow, props));
import { browserUnavailableReason } from "../shared/browser-unavailable.ts";
import { BROWSER_ENGINE_COPY } from "./browser-engine-error.ts";

// BF-C draws the transcript's note with the chat's own row. The chat store is the app's, outside this server: the row reads
// the bot from it (the server's own answer for that bot, set below), and nothing is sent from the drawing.
const chat = vi.hoisted(() => ({ bots: [] as unknown[] }));
vi.mock("../src/state/store", () => ({ api: async () => ({}), useStore: () => ({ state: { bots: chat.bots, config: { browserProfiles: [] } }, dispatch: () => undefined }) }));

/** The host driver: cua-driver's web tool and a screen tool; every call it receives is logged. */
const fakeHostSource = `import { createInterface } from 'node:readline';
import { appendFileSync } from 'node:fs';
const log = process.env.FIXTURE_HOST_LOG;
const rl = createInterface({ input: process.stdin });
for await (const line of rl) {
  const rpc = JSON.parse(line);
  if (rpc.id === undefined) continue;
  let result;
  if (rpc.method === 'initialize') result = { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'browserfix-fake-host', version: '1' } };
  else if (rpc.method === 'tools/list') result = { tools: ['browser_prepare', 'browser_navigate', 'get_browser_state', 'page', 'install_extension', 'get_guide', 'get_config', 'set_config', 'check_for_update', 'click'].map(name => ({ name, inputSchema: { type: 'object', properties: {} } })) };
  else if (rpc.method === 'tools/call') { appendFileSync(log, rpc.params.name + String.fromCharCode(10)); result = { content: [{ type: 'text', text: 'host-did-' + rpc.params.name }] }; }
  else result = { isError: true, content: [{ type: 'text', text: 'unsupported fixture request' }] };
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result }) + String.fromCharCode(10));
}`;

const instrumentation = `
const fs = await import('node:fs');
const path = await import('node:path');
const { registerHooks } = await import('node:module');
process.env.MURAGE_USER_DATA = process.env.MURAGE_DATA_DIR;
const dataDir = fs.realpathSync(process.env.MURAGE_DATA_DIR);
const browserBinary = path.join(dataDir, 'fake-agent-browser');
// H02: with <data>/real-relay the server keeps the real native relay, and the engine binary fails every command as a Chrome
// that cannot launch does (a reason on stderr, exit 1).
const realRelay = fs.existsSync(path.join(dataDir, 'real-relay'));
// BF-P1 (B08): <data>/engine-panel, when present, is the engine binary itself (an agent-browser 0.45 model written by the test).
const panelEngine = path.join(dataDir, 'engine-panel');
fs.writeFileSync(browserBinary, fs.existsSync(panelEngine) ? fs.readFileSync(panelEngine, 'utf8') : realRelay ? '#!/bin/sh\\necho "Chrome failed to launch: fixture" >&2\\nexit 1\\n' : '#!/bin/sh\\nexit 0\\n', { mode: 0o755 });
process.env.MURAGE_AGENT_BROWSER_PATH = browserBinary;
// Murage for Chrome's build metadata lives here, so a test can say whether this copy has it (1.0.15 route table).
process.env.MURAGE_BROWSER_EXTENSION_RESOURCES_PATH = path.join(dataDir, 'extension-resources');
const sessionLog = path.join(dataDir, 'browser-sessions.json');
const record = \`function record(kind, session, extra) {
  const fs = require('node:fs');
  let log = [];
  try { log = JSON.parse(fs.readFileSync(\${JSON.stringify(sessionLog)}, 'utf8')); } catch {}
  log.push({ kind, session, ...(extra ?? {}) });
  fs.writeFileSync(\${JSON.stringify(sessionLog + '.next')}, JSON.stringify(log));
  fs.renameSync(\${JSON.stringify(sessionLog + '.next')}, \${JSON.stringify(sessionLog)});
}\`;
registerHooks({ load(url, context, nextLoad) {
  // This native-session fixture represents Chrome already open and approved.
  // Process/Allow observation is tested independently by browser-direct-readiness
  // and browser-direct-owner-api; there is no real Chrome in this container.
  if (url.endsWith('/browser-direct-readiness.ts')) return {format:'module',shortCircuit:true,source:
    // B13: a 'direct-readiness' file names Chrome's observed state instead (allow_not_given = open, debugging on, Allow not given yet).
    "import {readUserChromeEndpoint} from './user-chrome.ts'; import {existsSync,readFileSync} from 'node:fs'; const named=()=>{const f=process.env.MURAGE_DATA_DIR+'/direct-readiness';return existsSync(f)?readFileSync(f,'utf8'):undefined;}; export async function observeDirectReadiness(){return named()??(readUserChromeEndpoint()?'ready':'chrome_closed');} export function directConnectionState(proxy,endpoint){return proxy&&proxy.chromeEndpoint===endpoint?(named()?'idle':'allowed'):'absent';}"};
  if (url.endsWith('/browser-native-relay.ts') && !realRelay) return { format: 'module', shortCircuit: true, source: \`
    import { createRequire } from 'node:module';
    const require = createRequire(import.meta.url);
    \${record}
    export function createNativeBrowser(spec) {
      const session = spec.env.AGENT_BROWSER_SESSION;
      const pick = ['AGENT_BROWSER_CDP', 'AGENT_BROWSER_PIN_TAB', 'AGENT_BROWSER_RESTORE', 'AGENT_BROWSER_RESTORE_SAVE'];
      record('create', session, { env: Object.fromEntries(pick.filter(k => spec.env[k] !== undefined).map(k => [k, spec.env[k]])) });
      // The browser's tabs (B13-P): one owner tab; Murage's own new tab adds the bot's.
      const tabs = ['owner-tab'];
      let stepSocket;
      return {
        request: async (method, call) => {
          record('request', session, { method });
          if (method === 'tools/call' && call?.name === 'agent_browser_tab_new') tabs.push('bot-tab');
          // The owner's Chrome refusing, or waiting on its Allow (native-mode.json).
          let mode = {};
          try { mode = JSON.parse(require('node:fs').readFileSync(\${JSON.stringify(path.join(dataDir, 'native-mode.json'))}, 'utf8')); } catch {}
          // B11c: with a 'step-cdp' file, a step opens the CDP address again when its connection is gone (Chrome dropped it), as the
          // real engine does for its next command; the real proxy then opens a new connection to Chrome, which asks Allow again.
          const cdpNow = spec.env.AGENT_BROWSER_CDP;
          if (method === 'tools/call' && cdpNow && mode.dialAfterMs && !(stepSocket && stepSocket.readyState === 1)) await new Promise(r => setTimeout(r, mode.dialAfterMs));
          if (method === 'tools/call' && cdpNow && require('node:fs').existsSync(\${JSON.stringify(path.join(dataDir, 'step-cdp'))}) && !(stepSocket && stepSocket.readyState === 1)) await new Promise((resolve) => {
            const WebSocket = require('ws'); const socket = new WebSocket(cdpNow); stepSocket = socket;
            socket.once('close', () => record('cdp-close', session)); socket.once('open', () => { record('cdp-open', session); resolve(undefined); }); socket.once('error', () => resolve(undefined)); setTimeout(resolve, mode.delayMs ?? 5000);
          });
          if (method === 'tools/call' && mode.delayMs) await new Promise(r => setTimeout(r, mode.delayMs));
          if (method === 'tools/call' && mode.fail) throw new Error('Browser command failed or exceeded its bound');
          return method === 'tools/list'
            ? { tools: [{ name: 'agent_browser_snapshot', inputSchema: { type: 'object', properties: {} } }] }
            : { content: [{ type: 'text', text: 'fixture page' }] };
        },
        protected: async () => false,
        // Listing the tabs is a CDP call on the owner's Chrome, so it too is a contact (and an Allow prompt) there.
        pages: async () => { record('pages', session); return tabs.map(id => ({ id, url: 'about:blank' })); },
        resetStream() {}, input() {},
        command: async () => '',
        connect: async () => {
          // The live view's connect: on the owner's Chrome it is what attaches the engine (and Chrome asks for Allow).
          record('connect', session);
          // BF-S (ASTRA :23824): with a 'connect-cdp' file, the engine opens the CDP address Murage handed it, as the real engine does,
          // so the real proxy (user-chrome-proxy.ts ensureAllowed) has to open its connection to Chrome: the one that shows Allow.
          const cdp = spec.env.AGENT_BROWSER_CDP;
          if (cdp && require('node:fs').existsSync(\${JSON.stringify(path.join(dataDir, 'connect-cdp'))})) await new Promise((resolve) => {
            const WebSocket = require('ws'); const socket = new WebSocket(cdp); const done = (kind) => { record(kind, session); resolve(undefined); };
            socket.once('open', () => done('cdp-open')); socket.once('error', () => done('cdp-error')); setTimeout(() => done('cdp-timeout'), 10000);
          });
          let mode = {};
          try { mode = JSON.parse(require('node:fs').readFileSync(\${JSON.stringify(path.join(dataDir, 'native-mode.json'))}, 'utf8')); } catch {}
          if (mode.fail) throw new Error('Browser stream unavailable');
          return 'fixture-stream-' + session;
        },
        close: async () => { record('close', session); },
      };
    }
  \` };
  if (url.endsWith('/browser-engine.ts')) {
    let source = fs.readFileSync(new URL(url), 'utf8');
    // The native relay is synthetic, so host sandbox qualification is outside this fixture.
    const hostStart = source.indexOf('export function browserHostRequiresSandboxBypass(');
    const hostEnd = source.indexOf('export const engineNeedsOwnDialogAnswers', hostStart);
    if (hostStart < 0 || hostEnd < 0) throw new Error('Browser host fixture anchor changed');
    source = source.slice(0, hostStart) + 'export function browserHostRequiresSandboxBypass() { return false; }' + String.fromCharCode(10) + source.slice(hostEnd);
    const start = source.indexOf('export async function verifyAgentBrowserBinary(');
    const end = source.indexOf('export async function ensureChrome(', start);
    if (start < 0 || end < 0) throw new Error('Browser version fixture anchor changed');
    return { format: 'module-typescript', shortCircuit: true, source: source.slice(0, start)
      + 'export async function verifyAgentBrowserBinary() {}' + String.fromCharCode(10)
      + source.slice(end) };
  }
  return nextLoad(url, context);
} });
// B13-P: a browser state the test leaves for the next start is restored as Murage saved it (browser-control.json).
const seed = path.join(dataDir, 'seed-browser-control.json');
if (fs.existsSync(seed)) {
  const stateFile = path.join(dataDir, 'browser-control.json');
  const saved = fs.existsSync(stateFile) ? JSON.parse(fs.readFileSync(stateFile, 'utf8')) : [];
  const added = JSON.parse(fs.readFileSync(seed, 'utf8'));
  fs.writeFileSync(stateFile, JSON.stringify([...saved.filter(([key]) => !added.some(([k]) => k === key)), ...added]), { mode: 0o600 });
  fs.rmSync(seed);
}
// B05/B16: Google Chrome itself is the one fake here (the container has none). <data>/chrome-installed = Chrome is on this
// computer; each launch of it is logged to <data>/chrome-opens.log and nothing runs. The route and the opener are the real ones.
{
  const fsCjs = fs.default, cp = (await import('node:child_process')).default, { EventEmitter } = await import('node:events');
  const chromeBins = ['/usr/bin/google-chrome-stable', '/usr/bin/google-chrome'];
  const realExists = fsCjs.existsSync, realSpawn = cp.spawn;
  fsCjs.existsSync = (p) => chromeBins.includes(String(p)) ? realExists(path.join(dataDir, 'chrome-installed')) : realExists(p);
  // A Mac (<data>/chrome-darwin): only the opener sees darwin, and macOS \`open\` is faked as it behaves: it starts, then exits 0
  // when Google Chrome is installed and 1 ("Unable to find application named 'Google Chrome'") when it is not.
  const realPlatform = process.platform;
  Object.defineProperty(process, 'platform', { configurable: true, get: () => realExists(path.join(dataDir, 'chrome-darwin')) && String(new Error().stack).includes('browser-open-chrome') ? 'darwin' : realPlatform });
  cp.spawn = (command, args, options) => {
    const macOpen = command === '/usr/bin/open' && realExists(path.join(dataDir, 'chrome-darwin'));
    if (!chromeBins.includes(command) && !macOpen) return realSpawn(command, args, options);
    fsCjs.appendFileSync(path.join(dataDir, 'chrome-opens.log'), JSON.stringify([command, ...(args ?? [])]) + String.fromCharCode(10));
    const child = new EventEmitter(); child.unref = () => undefined;
    setImmediate(() => { child.emit('spawn'); if (macOpen) setTimeout(() => child.emit('exit', realExists(path.join(dataDir, 'chrome-installed')) ? 0 : 1, null), 50); });
    return child;
  };
  (await import('node:module')).syncBuiltinESMExports();
  // This build's own store listing (browser-extension-listing.ts): a release build whose store item the helper allows.
  fsCjs.mkdirSync(path.join(dataDir, 'extension-resources', 'browser-extension'), { recursive: true });
  fsCjs.writeFileSync(path.join(dataDir, 'extension-resources', 'browser-extension', 'build.json'), JSON.stringify({ mode: 'release', productionIds: ['abcdefghijklmnopabcdefghijklmnop'], chromeWebStoreId: 'abcdefghijklmnopabcdefghijklmnop' }));
}
const file = path.join(process.env.MURAGE_DATA_DIR, 'config.json');
const cfg = JSON.parse(fs.readFileSync(file, 'utf8'));
cfg.instances.second = { ...cfg.instances.verification, displayName: 'Second isolated engine', environment: { FAKE_CLAUDE_DUMP: path.join(process.env.MURAGE_DATA_DIR, 'second-dump.json') } };
cfg.instances.routineBrowser = { ...cfg.instances.verification, displayName: 'Routine browser fixture', environment: { FAKE_CUSTOM_TOOL_SERVER: 'browser' } };
fs.writeFileSync(file, JSON.stringify(cfg));
process.env.FAKE_CLAUDE_DUMP_EACH_TURN = '1';
${fakeHostDescriptorSource({ driverSource: fakeHostSource, driverEnv: { FIXTURE_HOST_LOG: "path.join(dataDir, 'host-calls.log')", CUA_DRIVER_RS_TELEMETRY_ENABLED: "'0'", CUA_DRIVER_RS_UPDATE_CHECK: "'false'" } })}
// BF-E: the extension broker's socket lands over the 100-byte limit, so starting it fails (socket_path_too_long).
process.env.MURAGE_BROWSER_EXTENSION_RUNTIME_ROOT = path.join(dataDir, 'r'.repeat(120));
fs.mkdirSync(process.env.MURAGE_BROWSER_EXTENSION_RUNTIME_ROOT, { recursive: true, mode: 0o700 });
process.env.FAKE_CLAUDE_DUMP_EACH_TURN = '1';
`;

let fixture: VerificationServer;
let model: string;
let headers: Record<string, string> = {};
const api = async (method: string, path: string, body?: unknown) => {
  if (method === "PATCH" && body && typeof body === "object" && ["useMyChrome", "browserTransport"].some((k) => k in (body as object)))
    body = await confirmedBrowserFields(fixture.info.url, headers, path, body as Record<string, unknown>);
  const response = await fetch(fixture.info.url + path, { method, headers: { ...headers, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: response.status, body: await response.json() as any };
};
const dump = () => { try { return withTurnSecrets(JSON.parse(readFileSync(fixture.fixtureDumpPath, "utf8"))); } catch { return null; } };
const state = async (id: string) => (await api("GET", "/api/bots?messages=0")).body.bots.find((bot: any) => bot.id === id);
const hostCalls = () => { const file = join(fixture.info.dataDir, "host-calls.log"); return existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean) : []; };
const makeBot = async (name: string, patch: Record<string, unknown> = {}, instanceId = "verification") => {
  const created = await api("POST", "/api/bots", { name, modelSelection: { instanceId, model } });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  const bot = created.body.bot;
  for (const step of [{ composio: false, computer: "local" }, patch]) {
    const configured = await api("PATCH", `/api/bots/${bot.id}`, step);
    expect(configured.status, JSON.stringify(configured.body)).toBe(200);
  }
  return bot;
};
const hostRpc = async (token: string, body: unknown) => {
  const response = await fetch(`${fixture.info.url}/api/internal/host-computer`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(body) });
  return { status: response.status, body: await response.json() as any };
};
const chromeDir = () => {
  const home = fixture.info.dataDir;
  if (process.platform === "darwin") return join(home, "Library", "Application Support", "Google", "Chrome");
  if (process.platform === "win32") return join(home, "AppData", "Local", "Google", "Chrome", "User Data");
  return join(home, ".config", "google-chrome");
};

beforeAll(async () => {
  fixture = await launchVerificationServer({}, undefined, { instrumentationSource: instrumentation, portRange: { from: 18_799, span: 200 } });
  const proof = await api("GET", "/api/desktop-secret");
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.body.secret };
  model = (await api("GET", "/api/instances")).body.instances.find((instance: any) => instance.instanceId === "verification").models.options[0].id;
  expect((await api("PATCH", "/api/config", { features: { browser: true } })).status).toBe(200);
}, 60_000);
afterAll(async () => { await fixture?.close(); });

// One row per site that mounts the screen helper (SITES.md I1): the owner's "This computer" (index.ts explicit mount) and Auto
// (index.ts host fallback). Both reach the one host-computer route.
it.each([
  { site: "this computer", computer: "local" },
  { site: "auto", computer: null },
  // My Chrome selected but not connected: the browser remains mounted, and the helper's web tools
  // still stay away; the turn is told never to give the owner command lines or config.
  { site: "not connected", computer: "local", connected: false },
])("BF-A ($site) 'use my browser' with My Chrome connected: the browser is the owner's Chrome, 0 screen-helper calls for a web page", async ({ site, computer, connected = true }) => {
  // The owner's Chrome with remote debugging on and Allow given: a CDP WebSocket on the browser path.
  const chrome = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await new Promise<void>((resolve) => chrome.once("listening", () => resolve()));
  chrome.on("connection", (socket) => socket.on("message", (raw) => { const message = JSON.parse(String(raw)); socket.send(JSON.stringify({ id: message.id, result: { product: "Chrome/fixture" } })); }));
  mkdirSync(chromeDir(), { recursive: true });
  if (connected) writeFileSync(join(chromeDir(), "DevToolsActivePort"), `${(chrome.address() as { port: number }).port}\n/devtools/browser/0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0\n`);
  const bot = await makeBot(`Browserfix direct fixture ${site}`, { computer, useMyChrome: true });
  const before = hostCalls().length;
  try {
    expect((await state(bot.id)).useMyChrome).toBe(true);
    rmSync(fixture.fixtureDumpPath, { force: true });
    expect((await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: `__fixture_hold_authority__ use my browser bfa ${site}` })).status).toBe(202);
    await expect.poll(() => JSON.stringify(dump()?.prompt ?? ""), { timeout: 20_000 }).toContain(`use my browser bfa ${site}`);
    const turn = dump();
    const servers = turn?.mcpConfig?.mcpServers ?? {};
    // Controls: the browser is mounted on the owner's Chrome, and the screen is mounted too (a fallback for non-web steps).
    expect(servers.browser, "no browser mounted").toBeDefined();
    expect(servers.computer, "this computer did not mount").toBeDefined();
    // The prompt names the mounted browser as the owner's Chrome, so "my browser" means these tools.
    expect.soft(String(turn.systemPrompt)).toContain("The agent_browser tools drive the owner's own Chrome");
    const token = servers.computer.env.MURAGE_CONTROL_TOKEN;
    const listed = await hostRpc(token, { method: "tools/list" });
    expect(listed.status).toBe(200);
    const names = (listed.body.tools as { name: string }[]).map((tool) => tool.name);
    expect(names).toContain("click");
    expect.soft(names.filter((name) => /^browser_|^get_browser_state$/u.test(name))).toEqual([]);
    const web = await hostRpc(token, { method: "tools/call", params: { name: "browser_prepare", arguments: {} } });
    expect(web.status).toBe(200);
    expect.soft(web.body.isError).toBe(true);
    // Refused by the browser rule itself (not by some other gate such as the consent wait).
    expect.soft(JSON.stringify(web.body)).toContain("do web pages with the agent_browser tools");
    expect.soft(hostCalls().slice(before), "the web request made zero cua-driver calls").toEqual([]);
    // Not a skip-all: a screen step outside the browser still reaches the driver ("This computer" is never asked; Auto's
    // first screen step raises the one-time consent card, so there the listing above is the control).
    // BF-C (spec witness c): not connected -> the chat shows exactly ONE card, its one action is Connect, and no
    // debugging-page link, command line, config or flag text. The card is the transcript's own note, drawn by the chat row.
    if (!connected) {
      expect(await notesOf(bot.threadId)).toEqual([]);
      expect((await directSnapshot(servers)).status).toBe(409);
      const notes = ((await api("GET", `/api/threads/${bot.threadId}/messages?limit=200`)).body.messages as any[])
        .map((message) => browserUnavailableReason(message?.tool?.name)).filter((reason): reason is string => !!reason);
      expect.soft(notes.length, JSON.stringify(notes)).toBe(1);
      chat.bots = [await state(bot.id)];
      const markup = (await Promise.all(notes.map((reason) => drawNote({ reason, botId: bot.id, botName: bot.name })))).join("");
      expect.soft((markup.match(/<button/gu) ?? []).length, markup).toBe(1);
      expect.soft(markup, markup).toMatch(/<button[^>]*>Connect<\/button>/u);
      expect.soft(markup, markup).not.toMatch(/chrome:\/\/|--[a-z]|mcp|config|cua-driver|<details/iu);
    }
    if (computer === "local") {
      expect((await hostRpc(token, { method: "tools/call", params: { name: "click", arguments: {} } })).body.isError).not.toBe(true);
      expect(hostCalls().slice(before)).toEqual(["click"]);
    }
  } finally {
    await api("POST", `/api/bots/${bot.id}/interrupt`, { threadId: bot.threadId }).catch(() => undefined);
    await expect.poll(async () => (await state(bot.id))?.busy === true, { timeout: 15_000 }).toBe(false);
    // One bot holds the owner's Chrome at a time: the next row's bot takes it.
    expect((await api("PATCH", `/api/bots/${bot.id}`, { useMyChrome: false })).status).toBe(200);
    rmSync(join(chromeDir(), "DevToolsActivePort"), { force: true });
    await new Promise<void>((resolve) => chrome.close(() => resolve()));
  }
}, 90_000);

// B11e (F-H3) + B11g (F-H2 rest), SITES.md: the one route that reaches the screen helper (/api/internal/host-computer). Its own
// web-page tools and its guide/config/update tools are never offered to a turn: with a browser the turn uses it, with no browser
// mount (the bot's browser off) there is no web browsing through the screen. Screen steps outside a browser still reach the helper.
const HELPER_WEB = ["browser_prepare", "browser_navigate", "get_browser_state", "page", "install_extension", "get_guide", "get_config", "set_config", "check_for_update"];
it.each([
  { row: "B11e no browser mount (the bot's browser off)", patch: { browser: false }, browser: false },
  { row: "B11g My Chrome selected (a browser serves the turn)", patch: { useMyChrome: true }, browser: true },
])("B11 $row: the screen helper's web, guide, config and update tools are neither listed nor run", async ({ row, patch, browser }) => {
  const bot = await makeBot(`Browserfix helper tools ${row.slice(0, 4)}`, patch);
  const before = hostCalls().length;
  try {
    rmSync(fixture.fixtureDumpPath, { force: true });
    expect((await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: `__fixture_hold_authority__ helper tools ${row.slice(0, 4)}` })).status).toBe(202);
    await expect.poll(() => JSON.stringify(dump()?.prompt ?? ""), { timeout: 20_000 }).toContain(`helper tools ${row.slice(0, 4)}`);
    const servers = dump()?.mcpConfig?.mcpServers ?? {};
    // My Chrome keeps its tools while disconnected. Browser Off leaves them unmounted.
    expect(!!servers.browser, JSON.stringify(Object.keys(servers))).toBe(browser);
    expect(servers.computer, "this computer did not mount").toBeDefined();
    const token = servers.computer.env.MURAGE_CONTROL_TOKEN;
    const names = ((await hostRpc(token, { method: "tools/list" })).body.tools as { name: string }[]).map((tool) => tool.name);
    expect(names).toContain("click");
    expect(names.filter((name) => HELPER_WEB.includes(name))).toEqual([]);
    for (const name of ["browser_navigate", "get_guide"]) {
      const call = await hostRpc(token, { method: "tools/call", params: { name, arguments: {} } });
      expect(call.body.isError, `${name}: ${JSON.stringify(call.body)}`).toBe(true);
    }
    expect(hostCalls().slice(before)).toEqual([]);
    // Not a skip-all: a screen step outside a browser still reaches the helper.
    expect((await hostRpc(token, { method: "tools/call", params: { name: "click", arguments: {} } })).body.isError).not.toBe(true);
    expect(hostCalls().slice(before)).toEqual(["click"]);
  } finally {
    await api("POST", `/api/bots/${bot.id}/interrupt`, { threadId: bot.threadId }).catch(() => undefined);
    await expect.poll(async () => (await state(bot.id))?.busy === true, { timeout: 15_000 }).toBe(false);
    if (browser) expect((await api("PATCH", `/api/bots/${bot.id}`, { useMyChrome: false })).status).toBe(200);
  }
}, 90_000);

it("BF-E leaving 'My Chrome with the extension' with no extension ever paired leaves no 'still closing' behind", async () => {
  const bot = await makeBot("Browserfix release fixture", { computer: "off" });
  const toExtension = await api("PATCH", `/api/bots/${bot.id}`, { useMyChrome: true, browserTransport: "extension" });
  expect(toExtension.status, JSON.stringify(toExtension.body)).toBe(200);
  expect((await state(bot.id)).browserTransport).toBe("extension");
  const back = await api("PATCH", `/api/bots/${bot.id}`, { useMyChrome: false });
  expect(back.status, JSON.stringify(back.body)).toBe(200);
  expect((await state(bot.id)).useMyChrome).not.toBe(true);
  // The marker the panel draws as "The old browser connection is still closing. Try again".
  expect((await state(bot.id)).browserRelease).toBeUndefined();
}, 60_000);

// B13 (MAIN-NOTE :19580, Sean 12-09 19:10, ledger B13): My Chrome direct, Chrome open with remote debugging on, its Allow not given
// yet. A plain chat turn that never browses must not attach to the owner's Chrome (attaching is what makes Chrome ask for Allow)
// and must leave no "Chrome is waiting for your permission" card. The turn still has its browser, and its first browser step is
// the one that reaches the owner's Chrome (the native relay attaches there, browser-native-relay.ts attach()).
// Entry points: POST /api/bots/:id/messages (turn admission), POST /api/internal/unified-browser (the turn's browser proxy).
it("B13 a plain turn on My Chrome before Allow attaches nothing and leaves no card; the first browser step goes to the owner's Chrome", async () => {
  const chrome = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await new Promise<void>((resolve) => chrome.once("listening", () => resolve()));
  mkdirSync(chromeDir(), { recursive: true });
  writeFileSync(join(chromeDir(), "DevToolsActivePort"), `${(chrome.address() as { port: number }).port}\n/devtools/browser/1a2b3c4d-5e6f-4708-9a1b-2c3d4e5f6a7b\n`);
  writeFileSync(join(fixture.info.dataDir, "direct-readiness"), "allow_not_given");
  const sessions = (): { kind: string; session?: string; method?: string }[] => { try { return JSON.parse(readFileSync(join(fixture.info.dataDir, "browser-sessions.json"), "utf8")); } catch { return []; } };
  const bot = await makeBot("Browserfix lazy attach", { computer: "off", useMyChrome: true });
  try {
    const before = sessions().length;
    rmSync(fixture.fixtureDumpPath, { force: true });
    expect((await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "__fixture_hold_authority__ tell me a joke b13" })).status).toBe(202);
    await expect.poll(() => JSON.stringify(dump()?.prompt ?? ""), { timeout: 20_000 }).toContain("tell me a joke b13");
    const servers = dump()?.mcpConfig?.mcpServers ?? {};
    // No card: the turn never asked Chrome for anything (soft, so a run that fails here still checks the attach below).
    expect.soft(await notesOf(bot.threadId), "a plain turn left a browser card").toEqual([]);
    // Nothing attached the owner's Chrome at turn start (the live-view connect is the attach).
    expect(sessions().slice(before).filter((row) => row.kind === "connect"), "the owner's Chrome was attached at turn start").toEqual([]);
    // Not a skip-all: the turn has its browser on the owner's Chrome, so a browsing turn can use it.
    expect(servers.browser, "no browser mounted for a My Chrome turn").toBeDefined();
    const step = await fetch(`${fixture.info.url}/api/internal/unified-browser`, { method: "POST", headers: { authorization: `Bearer ${servers.browser.env.MURAGE_CONTROL_TOKEN}`, "content-type": "application/json" }, body: JSON.stringify({ method: "tools/call", params: { name: "agent_browser_snapshot", arguments: {} } }) });
    expect(step.status, await step.clone().text()).toBe(200);
    // The first browser step is what reaches the owner's Chrome (its own session, never the bot's own browser).
    expect(sessions().slice(before).filter((row) => row.kind === "request" && row.method === "tools/call").map((row) => String(row.session).startsWith("murage-uc-")), JSON.stringify(sessions().slice(before))).toEqual([true]);
    await endTurn(bot);
    const warm = sessions().length;
    await heldTurn(bot, "Tell me another joke without this browser");
    await new Promise(resolve => setTimeout(resolve, 6500)); // The screen poller's first tick is at six seconds.
    expect(sessions().slice(warm).filter(row => row.kind === "request" && row.method === "tools/call"), "an idle turn's preview never drives the previous Chrome binding").toEqual([]);
  } finally {
    await api("POST", `/api/bots/${bot.id}/interrupt`, { threadId: bot.threadId }).catch(() => undefined);
    await expect.poll(async () => (await state(bot.id))?.busy === true, { timeout: 15_000 }).toBe(false);
    expect((await api("PATCH", `/api/bots/${bot.id}`, { useMyChrome: false })).status).toBe(200);
    rmSync(join(fixture.info.dataDir, "direct-readiness"), { force: true });
    rmSync(join(chromeDir(), "DevToolsActivePort"), { force: true });
    await new Promise<void>((resolve) => chrome.close(() => resolve()));
  }
}, 90_000);

// B05 (design 3.4 steps 1-3, MAIN-RULING :19877 (2)) and B16 (MAIN-RULING :20087): one fixed-page opener, POST
// /api/bots/:id/browser-choice/open-chrome (server/index.ts open-chrome). Connect opens Chrome; with Chrome's remote-debugging switch
// off it opens that switch's page in Chrome. Install opens this build's store listing in Chrome itself, never the OS default browser.
// Chrome not installed = one plain line, nothing opened. GET on the same route is Chrome's observed state, so the card's steps tick.
// Fakes: the Chrome binary (instrumentation above) and Chrome's observed state (direct-readiness). Nothing comes from the request but
// the word "store".
const STORE = "https://chromewebstore.google.com/detail/abcdefghijklmnopabcdefghijklmnop";
it.each([
  { site: "Connect, debugging switch off", readiness: "debugging_off", body: {}, opens: [["chrome://inspect/#remote-debugging"]], page: "debugging" },
  { site: "Connect, switch on, Allow not given", readiness: "allow_not_given", body: {}, opens: [[]], page: undefined },
  { site: "Connect, a page named by the request is never opened", readiness: "allow_not_given", body: { page: "https://example.invalid/x" }, opens: [[]], page: undefined },
  { site: "Install", readiness: "ready", body: { page: "store" }, opens: [[STORE]], page: "store" },
  { site: "Install, Chrome not installed", readiness: "ready", body: { page: "store" }, opens: [], page: undefined, missing: true },
  // ASTRA r9 precheck H2: on a Mac the opener is \`open -a "Google Chrome"\`, which starts even when Chrome is missing and then exits 1.
  { site: "Mac, Install", readiness: "ready", body: { page: "store" }, opens: [["-a", "Google Chrome", STORE]], page: "store", mac: true },
  { site: "Mac, Install, Chrome not installed", readiness: "ready", body: { page: "store" }, opens: [["-a", "Google Chrome", STORE]], page: undefined, missing: true, mac: true },
  { site: "Mac, Connect, debugging switch off, Chrome not installed", readiness: "debugging_off", body: {}, opens: [["-a", "Google Chrome", "chrome://inspect/#remote-debugging"]], page: undefined, missing: true, mac: true },
])("BF-O ($site): the opener opens only its fixed page, in Chrome itself", async ({ site, readiness, body, opens, page, missing = false, mac = false }) => {
  const bot = await makeBot(`Browserfix opener ${site}`, { computer: "off", useMyChrome: true });
  const log = join(fixture.info.dataDir, "chrome-opens.log"), installed = join(fixture.info.dataDir, "chrome-installed");
  const launched = () => existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line).slice(1)) : [];
  rmSync(log, { force: true });
  if (!missing) writeFileSync(installed, "");
  if (mac) writeFileSync(join(fixture.info.dataDir, "chrome-darwin"), "");
  writeFileSync(join(fixture.info.dataDir, "direct-readiness"), readiness);
  try {
    const opened = await api("POST", `/api/bots/${bot.id}/browser-choice/open-chrome`, body);
    expect(launched(), "what Chrome was asked to open").toEqual(opens);
    if (missing) expect(opened, "Chrome missing: one plain line").toEqual({ status: 409, body: { error: "Open Google Chrome on this computer, then try again." } });
    else expect(opened, "the open's answer").toEqual({ status: 200, body: { opened: true, ...(page ? { page } : {}) } });
    // The card's steps tick from the same observation (debugging_off = step 1 not done; allow_not_given = step 1 done; ready = both).
    // myChrome: the bot attaches to the owner's Chrome, so the card may ask for the page (ConnectChromeSteps); off My Chrome it may not.
    expect(await api("GET", `/api/bots/${bot.id}/browser-choice/open-chrome`), "Chrome's observed state for the card").toEqual({ status: 200, body: { readiness, myChrome: true } });
    expect((await api("PATCH", `/api/bots/${bot.id}`, { useMyChrome: false })).status).toBe(200);
    expect((await api("GET", `/api/bots/${bot.id}/browser-choice/open-chrome`)).body, "off My Chrome: no ask").toEqual({ readiness, myChrome: false });
  } finally {
    rmSync(join(fixture.info.dataDir, "direct-readiness"), { force: true });
    rmSync(installed, { force: true });
    rmSync(join(fixture.info.dataDir, "chrome-darwin"), { force: true });
    expect((await api("PATCH", `/api/bots/${bot.id}`, { useMyChrome: false })).status).toBe(200);
  }
}, 60_000);

// ASTRA :20519 (on 569161f3d2), both Highs. The Connect card (ConnectChromeSteps) reads myChrome on the opener route, then asks the
// page route with want=chrome-direct, as the card sends it. (a) still on My Chrome: that ask is the attach that reaches the owner's Chrome
// (so Chrome shows Allow): a connect on a murage-uc- session, never the bot's own browser. (b) the owner moved the bot to its own browser
// between the two requests: the ask starts nothing (409 direct_reserved), so Connect can never start the wrong browser.
// Entry points: GET /api/bots/:id/browser-choice/open-chrome, PATCH /api/bots/:id, GET /api/bots/:id/browser (server/index.ts).
it.each([
  { row: "a: still on My Chrome, the ask attaches the owner's Chrome", moved: false },
  { row: "b: moved to its own browser after the check, the ask starts nothing", moved: true },
])("BF-S ($row)", async ({ moved }) => {
  const chrome = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await new Promise<void>((resolve) => chrome.once("listening", () => resolve()));
  mkdirSync(chromeDir(), { recursive: true });
  writeFileSync(join(chromeDir(), "DevToolsActivePort"), `${(chrome.address() as { port: number }).port}\n/devtools/browser/1a2b3c4d-5e6f-4708-9a1b-2c3d4e5f6a7b\n`);
  writeFileSync(join(fixture.info.dataDir, "direct-readiness"), "allow_not_given");
  writeFileSync(join(fixture.info.dataDir, "connect-cdp"), "");
  let chromeContacts = 0;
  chrome.on("connection", () => { chromeContacts += 1; });
  const sessions = (): { kind: string; session?: string }[] => { try { return JSON.parse(readFileSync(join(fixture.info.dataDir, "browser-sessions.json"), "utf8")); } catch { return []; } };
  const bot = await makeBot(`Browserfix connect ask ${moved ? "moved" : "kept"}`, { computer: "off", useMyChrome: true });
  try {
    const before = sessions().length;
    expect((await api("GET", `/api/bots/${bot.id}/browser-choice/open-chrome`)).body, "the card's check").toEqual({ readiness: "allow_not_given", myChrome: true });
    if (moved) expect((await api("PATCH", `/api/bots/${bot.id}`, { useMyChrome: false })).status).toBe(200);
    const asked = await api("GET", `/api/bots/${bot.id}/browser?want=chrome-direct`);
    // Only starts count (connect/create): a late close or cdp-error record of an earlier socket is not a start (r18 flake, full2.log).
    const started = sessions().slice(before).filter((row) => row.kind === "connect" || row.kind === "create").map((row) => `${row.kind}:${String(row.session ?? "").startsWith("murage-uc-") ? "owner-chrome" : "own"}`);
    if (moved) {
      expect(started, "BF-S b: the Connect ask started a browser after the bot left My Chrome").toEqual([]);
      expect(asked.status, JSON.stringify(asked.body)).toBe(409);
    } else {
      expect(started.filter((row) => row.endsWith(":own")), "BF-S a: the Connect ask started the bot's own browser").toEqual([]);
      expect(started, "BF-S a: the Connect ask did not attach the owner's Chrome").toContain("connect:owner-chrome");
      // The real proxy reached Chrome itself: that connection is what makes Chrome show Allow.
      await expect.poll(() => chromeContacts, { timeout: 10_000, message: "BF-S a: Chrome got no connection, so it never asks for Allow" }).toBeGreaterThan(0);
    }
    if (moved) expect(chromeContacts, "BF-S b: Chrome was contacted after the bot left My Chrome").toBe(0);
  } finally {
    expect((await api("PATCH", `/api/bots/${bot.id}`, { useMyChrome: false })).status).toBe(200);
    rmSync(join(fixture.info.dataDir, "direct-readiness"), { force: true });
    rmSync(join(fixture.info.dataDir, "connect-cdp"), { force: true });
    rmSync(join(chromeDir(), "DevToolsActivePort"), { force: true });
    await new Promise<void>((resolve) => chrome.close(() => resolve()));
  }
}, 60_000);

// ASTRA :24010 (on 62a57df376): the card's Try again, driven on the booted server as the card sends it. Chrome refused the first attach,
// so the card's GET ask answers a problem and the card POSTs action retry with that status's fields, want=chrome-direct.
// (a) still on My Chrome: the retry attaches the owner's Chrome again, never the bot's own browser. (b) the owner moved the bot to its own browser
// between the ask and the retry: the retry starts nothing (409 direct_reserved; on base the revision fence already refused these stale
// fields, so b pins the answer). (c) the retry carries the bot's own browser's current fields (the ask answered after the move, its own
// browser failed): base retried the bot's own browser from the Connect card; the retry must start nothing (409 direct_reserved).
// Entry point: POST /api/bots/:id/browser (server/index.ts), after GET open-chrome and GET /api/bots/:id/browser.
it.each([
  { row: "a: still on My Chrome, Try again attaches the owner's Chrome again", moved: false, current: false },
  { row: "b: moved to its own browser before Try again, it starts nothing", moved: true, current: false },
  { row: "c: moved, Try again with the own browser's current fields starts nothing", moved: true, current: true },
])("BF-S retry ($row)", async ({ moved, current }) => {
  const chrome = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await new Promise<void>((resolve) => chrome.once("listening", () => resolve()));
  mkdirSync(chromeDir(), { recursive: true });
  writeFileSync(join(chromeDir(), "DevToolsActivePort"), `${(chrome.address() as { port: number }).port}\n/devtools/browser/1a2b3c4d-5e6f-4708-9a1b-2c3d4e5f6a7b\n`);
  writeFileSync(join(fixture.info.dataDir, "direct-readiness"), "allow_not_given");
  writeFileSync(join(fixture.info.dataDir, "connect-cdp"), "");
  writeFileSync(join(fixture.info.dataDir, "native-mode.json"), JSON.stringify({ fail: true }));
  let chromeContacts = 0;
  chrome.on("connection", () => { chromeContacts += 1; });
  const sessions = (): { kind: string; session?: string }[] => JSON.parse(readFileSync(join(fixture.info.dataDir, "browser-sessions.json"), "utf8"));
  const bot = await makeBot(`Browserfix try again ${current ? "current" : moved ? "moved" : "kept"}`, { computer: "off", useMyChrome: true });
  try {
    expect((await api("GET", `/api/bots/${bot.id}/browser-choice/open-chrome`)).body, "the card's check").toEqual({ readiness: "allow_not_given", myChrome: true });
    // The first ask's attach fails; the server then waits for the owner's Try again, and the card's next Connect reads that problem.
    let asked = await api("GET", `/api/bots/${bot.id}/browser?want=chrome-direct`);
    await expect.poll(async () => {
      asked = await api("GET", `/api/bots/${bot.id}/browser?want=chrome-direct`);
      return { status: asked.status, connected: asked.body.connected, problem: typeof asked.body.problem };
    }, { timeout: 15_000, message: "the failed attach never answered a problem the card sends Try again for" }).toEqual({ status: 200, connected: false, problem: "string" });
    if (current) {
      // Moved, and the bot's own browser fails too: its status (the Browser panel's read) carries a problem and the current fields.
      expect((await api("PATCH", `/api/bots/${bot.id}`, { useMyChrome: false })).status).toBe(200);
      await expect.poll(async () => {
        asked = await api("GET", `/api/bots/${bot.id}/browser`);
        return { status: asked.status, connected: asked.body.connected, problem: typeof asked.body.problem, own: !String(asked.body.sessionKey).startsWith("murage-uc-") };
      }, { timeout: 15_000, message: "the own browser's failed start never answered a problem" }).toEqual({ status: 200, connected: false, problem: "string", own: true });
    }
    rmSync(join(fixture.info.dataDir, "native-mode.json"), { force: true });
    if (moved && !current) expect((await api("PATCH", `/api/bots/${bot.id}`, { useMyChrome: false })).status).toBe(200);
    const before = sessions().length, contactsBefore = chromeContacts;
    const retried = await api("POST", `/api/bots/${bot.id}/browser?want=chrome-direct`, { action: "retry", expectedRevision: asked.body.selectionRevision, expectedKey: asked.body.sessionKey });
    // Only starts count (connect/create): a late close or cdp-error record of an earlier socket is not a start (r18 flake, full2.log).
    const started = sessions().slice(before).filter((row) => row.kind === "connect" || row.kind === "create").map((row) => `${row.kind}:${String(row.session ?? "").startsWith("murage-uc-") ? "owner-chrome" : "own"}`);
    if (moved) {
      expect({ status: retried.status, code: retried.body.code }, JSON.stringify(retried.body)).toEqual({ status: 409, code: "direct_reserved" });
      expect(started, `BF-S retry ${current ? "c" : "b"}: Try again started a browser after the bot left My Chrome`).toEqual([]);
      expect(chromeContacts - contactsBefore, `BF-S retry ${current ? "c" : "b"}: Chrome was contacted after the bot left My Chrome`).toBe(0);
    } else {
      expect(retried.status, JSON.stringify(retried.body)).toBe(200);
      expect(started.filter((row) => row.endsWith(":own")), "BF-S retry a: Try again started the bot's own browser").toEqual([]);
      expect(started, "BF-S retry a: Try again did not attach the owner's Chrome").toContain("connect:owner-chrome");
      // Chrome itself did not refuse here (only the engine's attach failed), so the proxy's Chrome connection is still the one serving it.
      expect(chromeContacts, "BF-S retry a: the re-attach never went through the proxy's connection to the owner's Chrome").toBeGreaterThan(0);
    }
  } finally {
    expect((await api("PATCH", `/api/bots/${bot.id}`, { useMyChrome: false })).status).toBe(200);
    for (const name of ["direct-readiness", "connect-cdp", "native-mode.json"]) rmSync(join(fixture.info.dataDir, name), { force: true });
    rmSync(join(chromeDir(), "DevToolsActivePort"), { force: true });
    await new Promise<void>((resolve) => chrome.close(() => resolve()));
  }
}, 60_000);
// B11c (A-H5/F-H6, design F4): Chrome asks Allow again for every new connection. Chrome allowed Murage's connection and the bot's
// first step ran; then (dropped) Chrome dropped that connection, as on sleep/wake, or (restarted) Chrome restarted on a new endpoint
// and the bot's next turn binds a new proxy. Either way the next step opens a new connection through the real proxy
// (user-chrome-proxy.ts ensureAllowed), so Chrome is showing Allow while the step waits: the owner must get the "Chrome is waiting
// for your permission" line, as on the first connect. Base remembered the first Allow per bot for ever (index.ts userChromeConnected),
// so the second wait was silent: no line, the bot just sat there.
// Entry points: POST /api/bots/:id/messages (a held turn), POST /api/internal/unified-browser as the turn's browser proxy calls it.
it.each([
  { trigger: "dropped" as const, row: "Chrome drops its allowed connection mid-turn" },
  { trigger: "restarted" as const, row: "Chrome restarts on a new endpoint before the next turn" },
  // ASTRA precheck 26795c9f4f High: the next step opens its new connection only after the 3 s line is due.
  { trigger: "late" as const, row: "Chrome drops its connection and the next step re-dials after the line is due" },
])("B11c ($trigger): after $row, the next step that waits on Chrome's new Allow tells the owner", async ({ trigger }) => {
  let allow = true, chromeContacts = 0;
  const asked: (() => void)[] = [];
  const startChrome = async () => {
    const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await new Promise<void>((resolve) => server.once("listening", () => resolve()));
    server.on("connection", (socket) => {
      chromeContacts += 1;
      // Chrome answers Murage's check only once the owner clicked Allow on this connection.
      socket.on("message", (raw) => {
        const message = JSON.parse(String(raw)), answer = () => socket.send(JSON.stringify({ id: message.id, result: { product: "Chrome/fixture" } }));
        if (message.id !== undefined) { if (allow) answer(); else asked.push(answer); }
      });
    });
    return server;
  };
  const announce = (server: WebSocketServer, id: string) => writeFileSync(join(chromeDir(), "DevToolsActivePort"), `${(server.address() as { port: number }).port}\n/devtools/browser/${id}\n`);
  let chrome = await startChrome();
  mkdirSync(chromeDir(), { recursive: true });
  announce(chrome, "1a2b3c4d-5e6f-4708-9a1b-2c3d4e5f6a7b");
  writeFileSync(join(fixture.info.dataDir, "step-cdp"), "");
  const allowNotes = async (threadId: string) => ((await api("GET", `/api/threads/${threadId}/messages?limit=200`)).body.messages as any[])
    .filter((m) => m.kind === "activity" && String(m.tool?.name ?? "").includes(USER_CHROME_ALLOW_REASON));
  const sessions = (): { kind: string }[] => { try { return JSON.parse(readFileSync(join(fixture.info.dataDir, "browser-sessions.json"), "utf8")); } catch { return []; } };
  const step = (servers: any) => fetch(`${fixture.info.url}/api/internal/unified-browser`, { method: "POST", headers: { authorization: `Bearer ${servers.browser.env.MURAGE_CONTROL_TOKEN}`, "content-type": "application/json" }, body: JSON.stringify({ method: "tools/call", params: { name: "agent_browser_snapshot", arguments: {} } }) });
  const bot = await makeBot(`Browserfix re-allow ${trigger}`, { computer: "off", useMyChrome: true });
  try {
    let servers = await heldTurn(bot, `read my inbox b11c ${trigger}`);
    expect(servers.browser, "no browser mounted for a My Chrome turn").toBeDefined();
    const first = await step(servers);
    expect(first.status, await first.clone().text()).toBe(200);
    expect(chromeContacts, "the first step never reached the owner's Chrome through the proxy").toBe(1);
    expect(await allowNotes(bot.threadId), "Chrome allowed at once: no waiting line").toEqual([]);
    // Chrome will ask Allow again for the next connection.
    allow = false;
    for (const socket of chrome.clients) socket.terminate();
    // The proxy closes the engine's connection with Chrome's; the engine's next command finds it gone.
    await expect.poll(() => sessions().some((row) => row.kind === "cdp-close"), { timeout: 10_000, message: "the proxy kept the engine's connection after Chrome dropped" }).toBe(true);
    if (trigger === "restarted") {
      await endTurn(bot);
      await new Promise<void>((resolve) => chrome.close(() => resolve()));
      chrome = await startChrome();
      announce(chrome, "2b3c4d5e-6f70-4819-8a2b-3c4d5e6f7a8b");
      servers = await heldTurn(bot, "read my inbox again b11c restarted");
    }
    writeFileSync(join(fixture.info.dataDir, "native-mode.json"), JSON.stringify({ delayMs: 6000, ...(trigger === "late" ? { dialAfterMs: 4000 } : {}) }));
    const second = step(servers);
    await expect.poll(() => chromeContacts, { timeout: 10_000, message: "the next step never opened a new connection to Chrome" }).toBe(2);
    await expect.poll(async () => (await allowNotes(bot.threadId)).length, { timeout: 10_000, message: "B11c: Chrome is asking Allow again and the owner was not told" }).toBe(1);
    // The owner clicks Allow: the step goes on, the line is cleared, and a later slow step on this allowed connection asks nothing.
    allow = true;
    for (const answer of asked.splice(0)) answer();
    expect((await second).status).toBe(200);
    await expect.poll(async () => (await allowNotes(bot.threadId)).length, { timeout: 10_000, message: "the waiting line stayed after Allow" }).toBe(0);
    const third = step(servers);
    await new Promise((resolve) => setTimeout(resolve, 4500));
    expect(await allowNotes(bot.threadId), "B11c: a slow step on the connection the owner just allowed said Chrome is waiting").toEqual([]);
    expect((await third).status).toBe(200);
  } finally {
    await endTurn(bot);
    expect((await api("PATCH", `/api/bots/${bot.id}`, { useMyChrome: false })).status).toBe(200);
    for (const name of ["step-cdp", "native-mode.json"]) rmSync(join(fixture.info.dataDir, name), { force: true });
    rmSync(join(chromeDir(), "DevToolsActivePort"), { force: true });
    await new Promise<void>((resolve) => chrome.close(() => resolve()));
  }
}, 120_000);

// BF-F (spec witness f): each bot keeps its own mode across an app restart, and the first turn after it follows that mode.
// A pin, not a fix: dev/1026 already persists the choice in the bot record (store.ts), so the mode half is green on base too.
// The direct bot's not-connected turn after the restart leaves exactly one card with one action, no chooser, no details. Entry points: PATCH /api/bots/:id, the app restart, POST /api/bots/:id/messages, GET .../messages.
const notesOf = async (threadId: string) => ((await api("GET", `/api/threads/${threadId}/messages?limit=200`)).body.messages as any[])
  .map((message) => browserUnavailableReason(message?.tool?.name)).filter((reason): reason is string => !!reason);
const codeOf = (reason: string) => /^browser-cause:([a-z_]+):/u.exec(reason)?.[1] ?? reason;
const directSnapshot = (servers: Record<string, any>) => fetch(`${fixture.info.url}/api/internal/unified-browser`, {
  method: "POST", headers: { authorization: `Bearer ${servers.browser.env.MURAGE_CONTROL_TOKEN}`, "content-type": "application/json" },
  body: JSON.stringify({ method: "tools/call", params: { name: "agent_browser_snapshot", arguments: {} } }),
});

it("browsermode direct idle: a completed turn that never browses leaves no Connect card", async () => {
  const bot = await makeBot("Direct idle fixture", { computer: "off", useMyChrome: true });
  try {
    expect((await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "Say hello without browsing" })).status).toBe(202);
    await expect.poll(() => JSON.stringify(dump()?.prompt ?? ""), { timeout: 20_000 }).toContain("Say hello without browsing");
    await expect.poll(async () => (await state(bot.id))?.busy === true, { timeout: 20_000 }).toBe(false);
    expect(await notesOf(bot.threadId), "idle turn Connect cards").toEqual([]);
  } finally { expect((await api("PATCH", `/api/bots/${bot.id}`, { useMyChrome: false })).status).toBe(200); }
}, 60_000);

it("browsermode routine: a scheduled browse reports that Chrome is not connected and needs no button press", async () => {
  const bot = await makeBot("Unattended browser fixture", { computer: "off", useMyChrome: true }, "routineBrowser");
  try {
    const made = await api("POST", "/api/routines", { name: "Browser check fixture", prompt: "Check the dashboard", botId: bot.id, enabled: false,
      runOn: "ember", schedule: { type: "once", at: Date.now() + 60_000 } });
    expect(made.status).toBe(201);
    const routineId = made.body.routine.id;
    expect((await api("PATCH", `/api/routines/${routineId}`, { enabled: true, schedule: { type: "once", at: Date.now() - 1_000 } })).status).toBe(200);
    const readRun = async () => ((await api("GET", "/api/routines")).body.runs as any[]).find(run => run.routineId === routineId);
    await expect.poll(async () => (await readRun())?.status, { timeout: 40_000 }).toBe("completed");
    const run = await readRun();
    expect(run.triggerSource).toBe("schedule");
    const messages = ((await api("GET", `/api/threads/${run.threadId}/messages?limit=200`)).body.messages as any[]);
    expect(messages.filter(message => message.role === "bot" && message.kind === "text").map(message => message.text).join("\n"),
      "the routine report names the browser refusal").toContain("The owner's browser is not connected right now.");
    expect(await notesOf(run.threadId), "the unattended run never offers an interactive card").toEqual([]);
  } finally {
    await expect.poll(async () => (await state(bot.id))?.busy === true, { timeout: 15_000 }).toBe(false);
    expect((await api("PATCH", `/api/bots/${bot.id}`, { useMyChrome: false })).status).toBe(200);
  }
}, 90_000);

it.each(["owner", "room", "owner with screen"])("browsermode direct %s: the first browse offers Connect; the next browse reaches Chrome", async (surface) => {
  const withScreen = surface === "owner with screen";
  const bot = await makeBot(`Direct ${surface} fixture`, { computer: withScreen ? "local" : "off", useMyChrome: true });
  const room = surface === "room" ? (await api("POST", "/api/groups", { name: "Direct room fixture", memberIds: [bot.id] })).body.group : undefined;
  const threadId = room?.threadId ?? bot.threadId;
  const route = room ? `/api/groups/${room.id}` : `/api/bots/${bot.id}`;
  const label = `Read the fixture dashboard in the ${surface}`;
  const chrome = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await new Promise<void>(resolve => chrome.once("listening", resolve));
  let contacts = 0;
  chrome.on("connection", socket => {
    contacts++;
    socket.on("message", raw => socket.send(JSON.stringify({ id: JSON.parse(String(raw)).id, result: { product: "Chrome/fixture" } })));
  });
  const portFile = join(chromeDir(), "DevToolsActivePort");
  let proxy: Awaited<ReturnType<typeof spawnBoundProxy>> | undefined;
  try {
    if (room) expect((await api("PATCH", `${route}/setup`, { action: "skip" })).status).toBe(200);
    expect((await api("POST", `${route}/messages`, { threadId, text: `__fixture_hold_authority__ ${label}` })).status).toBe(202);
    await expect.poll(() => JSON.stringify(dump()?.prompt ?? ""), { timeout: 20_000 }).toContain(label);
    const mounted = dump()?.mcpConfig?.mcpServers?.browser;
    expect(mounted, "My Chrome keeps its browser mount while Chrome is closed").toBeDefined();
    expect(mounted.env.MURAGE_THREAD_ID).toBe(threadId);
    expect(dump()?.systemPrompt).toContain("The agent_browser tools drive the owner's own Chrome");
    proxy = await spawnBoundProxy("unifiedBrowser", mounted.command, mounted.args, {
      windowsHide: true, env: { ...process.env, ...mounted.env, MURAGE_DATA_DIR: fixture.info.dataDir }, stdio: ["pipe", "pipe", "pipe"],
    });
    proxy.stderr!.resume();
    const replies = new Map<number, any>();
    createInterface({ input: proxy.stdout! }).on("line", line => { const reply = JSON.parse(line); replies.set(reply.id, reply); });
    const send = async (id: number, method: string, params = {}) => {
      proxy!.stdin!.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
      await expect.poll(() => replies.has(id), { timeout: 15_000 }).toBe(true);
      return replies.get(id).result;
    };
    const listed = await send(1, "tools/list");
    expect(listed?.tools?.map((tool: { name: string }) => tool.name), "tools list before connecting").toContain("agent_browser_snapshot");
    expect(await notesOf(threadId), "tool discovery leaves no card").toEqual([]);
    expect(contacts, "tool discovery does not reach Chrome").toBe(0);
    const snapshot = { name: "agent_browser_snapshot", arguments: {} };
    for (const id of [2, 3]) expect((await send(id, "tools/call", snapshot))?.isError, "closed Chrome refuses the browse").toBe(true);
    const notes = await notesOf(threadId);
    expect(notes.map(codeOf), "two browser commands leave one Connect card").toEqual(["chrome_closed"]);
    chat.bots = [await state(bot.id)];
    const markup = await drawNote({ reason: notes[0], botId: bot.id, botName: bot.name });
    expect(markup).toMatch(/<button[^>]*>Connect<\/button>/u);
    expect(markup.match(/<button/gu)).toHaveLength(1);
    for (const name of ["chrome-installed", "chrome-darwin"]) writeFileSync(join(fixture.info.dataDir, name), "");
    expect((await api("POST", `/api/bots/${bot.id}/browser-choice/open-chrome`, {})).body).toMatchObject({ opened: true });
    mkdirSync(chromeDir(), { recursive: true });
    writeFileSync(portFile, `${(chrome.address() as { port: number }).port}\n/devtools/browser/1a2b3c4d-5e6f-4708-9a1b-2c3d4e5f6a7b\n`);
    writeFileSync(join(fixture.info.dataDir, "step-cdp"), "");
    writeFileSync(join(fixture.info.dataDir, "native-mode.json"), JSON.stringify({ delayMs: 4000 }));
    const before = hostCalls().length;
    expect(await send(4, "tools/call", snapshot)).toMatchObject({ content: [{ type: "text", text: "fixture page" }] });
    if (withScreen) {
      const computer = dump()?.mcpConfig?.mcpServers?.computer;
      expect(computer, "this computer did not mount").toBeDefined();
      const web = await hostRpc(computer.env.MURAGE_CONTROL_TOKEN, { method: "tools/call", params: { name: "browser_navigate", arguments: {} } });
      expect(web.body).toMatchObject({ isError: true, content: [{ type: "text", text: expect.stringContaining("do web pages with the agent_browser tools") }] });
      expect(hostCalls().slice(before), "the connected web step made zero cua-driver calls").toEqual([]);
    }
    expect(dump()?.systemPrompt, "blocked pages use browser takeover on owner and room turns").toContain("do that step in the browser (use Take control)");
    expect(contacts, "the admitted turn actually reached the owner's CDP socket").toBe(1);
    expect(await notesOf(threadId), "the slow step after Connect adds no second browser card").toEqual(notes);
  } finally {
    if (proxy && proxy.exitCode === null && proxy.signalCode === null) proxy.kill();
    if (room) {
      await api("POST", `${route}/interrupt`, {});
      await expect.poll(async () => (await state(bot.id))?.busy === true, { timeout: 15_000 }).toBe(false);
    } else await endTurn(bot);
    expect((await api("PATCH", `/api/bots/${bot.id}`, { useMyChrome: false })).status).toBe(200);
    rmSync(portFile, { force: true });
    for (const name of ["step-cdp", "native-mode.json", "chrome-installed", "chrome-darwin", "chrome-opens.log"]) rmSync(join(fixture.info.dataDir, name), { force: true });
    for (const socket of chrome.clients) socket.terminate();
    await new Promise<void>(resolve => chrome.close(() => resolve()));
  }
}, 90_000);

it("BF-F each bot's browser mode survives a restart of the app, and its next turn follows it (My Chrome: one card when not connected)", async () => {
  const own = await makeBot("Browserfix keep own", { computer: "off" });
  const direct = await makeBot("Browserfix keep direct", { computer: "off", useMyChrome: true });
  const extension = await makeBot("Browserfix keep extension", { computer: "off", useMyChrome: true, browserTransport: "extension" });
  const bots = [own, direct, extension];
  const modes = async () => Promise.all(bots.map(async (bot) => { const s = await state(bot.id); return [s.useMyChrome === true, s.browserTransport ?? "direct"]; }));
  const before = await modes();
  expect(before).toEqual([[false, "direct"], [true, "direct"], [true, "extension"]]);
  await fixture.restart();
  const proof = await api("GET", "/api/desktop-secret");
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.body.secret };
  expect(await modes()).toEqual(before);
  const turns: Record<string, { system: string; notes: string[] }> = {};
  for (const bot of bots) {
    if (bot === direct) {
      const servers = await heldTurn(bot, "open my orders page bff direct");
      try {
        expect(await notesOf(bot.threadId)).toEqual([]);
        expect((await directSnapshot(servers)).status).toBe(409);
        turns[bot.name] = { system: String(dump()?.systemPrompt ?? ""), notes: await notesOf(bot.threadId) };
      } finally { await endTurn(bot); }
      continue;
    }
    rmSync(fixture.fixtureDumpPath, { force: true });
    expect((await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: `open my orders page bff ${bot.name}` })).status).toBe(202);
    await expect.poll(() => JSON.stringify(dump()?.prompt ?? ""), { timeout: 20_000 }).toContain(`bff ${bot.name}`);
    await expect.poll(async () => (await state(bot.id))?.busy === true, { timeout: 20_000 }).toBe(false);
    turns[bot.name] = { system: String(dump()?.systemPrompt ?? ""), notes: await notesOf(bot.threadId) };
  }
  // The turn after the restart follows the kept mode: its own browser serves; My Chrome waits on Chrome; the extension on its setup.
  expect(turns[own.name].system).toContain("This turn's browser: builtin");
  expect(turns[own.name].notes).toEqual([]);
  expect(turns[direct.name].notes.map(codeOf), JSON.stringify(turns[direct.name].notes)).toEqual([expect.stringMatching(/^(chrome_closed|debugging_off|allow_not_given|chrome_status_unknown)$/u)]);
  // (Here the extension's broker cannot start, see BF-E, so its turn records not_ready; the unpaired card is BF-C3 in the ladder fixture.)
  expect(turns[extension.name].notes.map(codeOf), JSON.stringify(turns[extension.name].notes)).toEqual([expect.stringMatching(/^browser_extension_(setup_required|not_ready)$/u)]);
  for (const bot of [direct]) {
    chat.bots = [await state(bot.id)];
    const markup = await drawNote({ reason: turns[bot.name].notes[0], botId: bot.id, botName: bot.name });
    expect.soft((markup.match(/<button/gu) ?? []).length, `${bot.name}: ${markup}`).toBe(1);
    expect.soft(markup, markup).not.toMatch(/chrome:\/\/|--[a-z]|mcp|config|cua-driver|<details/iu);
  }
}, 120_000);

// B13-P (ASTRA r5 pass-1 High 1, ledger B13): the same plain turn, after a restart that restores the owner's Chrome session as
// protected (the owner had typed on that page). Turn admission used to move the bot to a fresh tab right away (freshTab lists the
// owner's tabs over CDP), so a turn that never browses still reached the owner's Chrome and Chrome asked for Allow. The move
// belongs to the first browser step (browser-control.ts dispatch, protected page -> freshTab), which is where Chrome is reached.
// Entry points: app restart, POST /api/bots/:id/messages (turn admission), POST /api/internal/unified-browser (first step).
it("B13-P a plain turn on My Chrome with a restored protected session contacts Chrome for nothing; its first browser step moves to a fresh tab", async () => {
  const chrome = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await new Promise<void>((resolve) => chrome.once("listening", () => resolve()));
  mkdirSync(chromeDir(), { recursive: true });
  writeFileSync(join(chromeDir(), "DevToolsActivePort"), `${(chrome.address() as { port: number }).port}\n/devtools/browser/2b3c4d5e-6f70-4819-8a2b-3c4d5e6f7a8b\n`);
  writeFileSync(join(fixture.info.dataDir, "direct-readiness"), "allow_not_given");
  const sessions = (): { kind: string; session?: string; method?: string }[] => { try { return JSON.parse(readFileSync(join(fixture.info.dataDir, "browser-sessions.json"), "utf8")); } catch { return []; } };
  // One bot holds the owner's Chrome at a time: an earlier test's bot (BF-F) is moved back to its own browser first.
  for (const other of (await api("GET", "/api/bots?messages=0")).body.bots.filter((b: any) => b.useMyChrome === true))
    expect((await api("PATCH", `/api/bots/${other.id}`, { useMyChrome: false })).status).toBe(200);
  const bot = await makeBot("Browserfix restored protected", { computer: "off", useMyChrome: true });
  const key = "murage-uc-" + createHash("sha256").update(JSON.stringify(["original-installation", ["user-chrome", bot.id]])).digest("hex").slice(0, 32);
  writeFileSync(join(fixture.info.dataDir, "seed-browser-control.json"), JSON.stringify([[key, { generation: 3, held: false, owner: null, protectedDocument: true, protectedReason: "owner-input" }]]));
  await fixture.restart();
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await api("GET", "/api/desktop-secret")).body.secret };
  // A contact: listing tabs, the live-view attach, or a step. Not the turn's own tool listing (the engine lists its tools without
  // reaching Chrome; the B13 row above counts the same way).
  const chromeContacts = (rows: { kind: string; session?: string; method?: string }[]) => rows.filter((row) => String(row.session).startsWith("murage-uc-") && (row.kind === "pages" || row.kind === "connect" || (row.kind === "request" && row.method === "tools/call"))).map((row) => row.kind);
  try {
    const before = sessions().length;
    rmSync(fixture.fixtureDumpPath, { force: true });
    expect((await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "__fixture_hold_authority__ tell me a joke b13p" })).status).toBe(202);
    await expect.poll(() => JSON.stringify(dump()?.prompt ?? ""), { timeout: 20_000 }).toContain("tell me a joke b13p");
    const servers = dump()?.mcpConfig?.mcpServers ?? {};
    // No card (soft, so a run that fails here still checks the contact below).
    expect.soft(await notesOf(bot.threadId), "a plain turn left a browser card").toEqual([]);
    // Turn admission reached the owner's Chrome for nothing: no tab listing, no command, no attach.
    expect(chromeContacts(sessions().slice(before)), JSON.stringify(sessions().slice(before))).toEqual([]);
    // Not a skip-all: the turn has its browser on the owner's Chrome.
    expect(servers.browser, "no browser mounted for a My Chrome turn").toBeDefined();
    const step = await fetch(`${fixture.info.url}/api/internal/unified-browser`, { method: "POST", headers: { authorization: `Bearer ${servers.browser.env.MURAGE_CONTROL_TOKEN}`, "content-type": "application/json" }, body: JSON.stringify({ method: "tools/call", params: { name: "agent_browser_snapshot", arguments: {} } }) });
    // The first browser step is where the protected page is left to the owner: the bot is told it has a new tab of its own,
    // and the tabs were listed and a new tab opened there.
    expect(await step.json(), "the first step did not move the bot to a fresh tab").toMatchObject({ code: "browser_fresh_tab" });
    expect(chromeContacts(sessions().slice(before)), JSON.stringify(sessions().slice(before))).toEqual(expect.arrayContaining(["pages", "request"]));
  } finally {
    await api("POST", `/api/bots/${bot.id}/interrupt`, { threadId: bot.threadId }).catch(() => undefined);
    await expect.poll(async () => (await state(bot.id))?.busy === true, { timeout: 15_000 }).toBe(false);
    expect((await api("PATCH", `/api/bots/${bot.id}`, { useMyChrome: false })).status).toBe(200);
    rmSync(join(fixture.info.dataDir, "direct-readiness"), { force: true });
    rmSync(join(chromeDir(), "DevToolsActivePort"), { force: true });
    await new Promise<void>((resolve) => chrome.close(() => resolve()));
  }
}, 120_000);

// B09 witness d (MAIN-RULING :19877 item 1: keep the once-per-bot card, no new card). Computer use is the fallback for non-web steps
// and asks once: with a browser mode selected, a bot left on Auto that was never asked gets exactly ONE card before its first screen
// step, a second step in the same wait does not add a card, and the answer survives an app restart (the next turn's step goes
// straight to the screen). A bot the owner set to "This computer", and a bot at No limits, get 0 cards (No limits stays wipe-only).
// The web-page half (0 screen calls serve a web page with a browser mode) is BF-A. Entry points: POST /api/bots/:id/messages,
// POST /api/internal/host-computer (the turn's host proxy), POST /api/threads/:id/respond, app restart.
const consentCards = async (threadId: string) => ((await api("GET", `/api/threads/${threadId}/messages?limit=200`)).body.messages as any[])
  .filter((message) => message.card?.tool === "local_computer_consent");
const heldTurn = async (bot: any, label: string) => {
  rmSync(fixture.fixtureDumpPath, { force: true });
  expect((await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: `__fixture_hold_authority__ ${label}` })).status).toBe(202);
  await expect.poll(() => JSON.stringify(dump()?.prompt ?? ""), { timeout: 20_000 }).toContain(label);
  return dump()?.mcpConfig?.mcpServers ?? {};
};
const endTurn = async (bot: any) => {
  await api("POST", `/api/bots/${bot.id}/interrupt`, { threadId: bot.threadId }).catch(() => undefined);
  await expect.poll(async () => (await state(bot.id))?.busy === true, { timeout: 15_000 }).toBe(false);
};
const screenStep = (token: string) => hostRpc(token, { method: "tools/call", params: { name: "click", arguments: {} } });
/** A screen step that either runs or is held at a card: resolves once the step answered or a card beyond `cards` is up, so a wrong card
 *  fails at the card-count assertion instead of a timeout. */
const settledStep = async (threadId: string, token: string, cards = 0) => {
  let answer: any;
  const step = screenStep(token).then((reply) => { answer = reply; }, () => { answer = null; });
  await expect.poll(async () => answer !== undefined || (await consentCards(threadId)).length > cards, { timeout: 15_000 }).toBe(true);
  void step;
  return () => answer;
};

it("B09-D2 an Auto bot with a browser mode is asked exactly once before its first screen step, and the answer survives a restart", async () => {
  const bot = await makeBot("Browserfix consent auto", { computer: null });
  const before = hostCalls().length;
  try {
    const s = await state(bot.id);
    expect(s.computer).toBeUndefined();
    expect(s.hostComputerConsent ?? "ask").toBe("ask");
    const servers = await heldTurn(bot, "b09 auto first");
    // Controls: a browser mode is selected (the browser serves web pages) and Auto hands this computer over for non-web steps.
    expect(servers.browser, "no browser mounted").toBeDefined();
    expect(servers.computer, "Auto did not mount this computer").toBeDefined();
    const token = servers.computer.env.MURAGE_CONTROL_TOKEN;
    const first = await settledStep(bot.threadId, token);
    // Exactly one card, raised BEFORE anything reached the screen; the step waits on the owner.
    expect((await consentCards(bot.threadId)).length, "B09-D2 one card before the first screen step").toBe(1);
    expect(first(), "B09-D2 the step did not wait for the owner").toBeUndefined();
    expect(hostCalls().slice(before), "B09-D2 the screen was reached before the owner answered").toEqual([]);
    const [card] = await consentCards(bot.threadId);
    const allow = await api("POST", `/api/threads/${bot.threadId}/respond`, { requestHandle: card.card.requestHandle, action: "allow" });
    expect(allow.status, JSON.stringify(allow.body)).toBe(200);
    await expect.poll(() => JSON.stringify(first()?.body ?? ""), { timeout: 10_000, message: "B09-D2 the allowed step did not run" }).toContain("host-did-click");
    // The next screen step of the same turn goes straight through: still one card.
    const next = await settledStep(bot.threadId, token, 1);
    expect((await consentCards(bot.threadId)).length, "B09-D2 asked twice in one turn").toBe(1);
    await expect.poll(() => JSON.stringify(next()?.body ?? ""), { timeout: 10_000 }).toContain("host-did-click");
    expect(hostCalls().slice(before)).toEqual(["click", "click"]);
  } finally { await endTurn(bot); }
  await fixture.restart();
  const proof = await api("GET", "/api/desktop-secret");
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.body.secret };
  expect.soft((await state(bot.id)).hostComputerConsent, "B09-D2 the answer was not kept across the restart").toBe("allowed");
  try {
    const servers = await heldTurn(bot, "b09 auto after restart");
    expect(servers.computer, "Auto did not mount this computer after the restart").toBeDefined();
    const step = await settledStep(bot.threadId, servers.computer.env.MURAGE_CONTROL_TOKEN, 1);
    expect((await consentCards(bot.threadId)).length, "B09-D2 asked again after the restart").toBe(1);
    await expect.poll(() => JSON.stringify(step()?.body ?? ""), { timeout: 10_000 }).toContain("host-did-click");
    expect(hostCalls().slice(before)).toEqual(["click", "click", "click"]);
  } finally { await endTurn(bot); }
}, 150_000);

// B11e term (1) (MAIN-RULING :23818 option A): an Auto bot whose browser is OFF keeps the screen for app and file steps, behind the
// same once-per-bot card: never asked = exactly ONE card before its first screen step and 0 screen calls before the Yes.
it("B11e-T1 an Auto bot with its browser off is asked exactly once before its first screen step; nothing reaches the screen before the Yes", async () => {
  const bot = await makeBot("Browserfix consent auto browser off", { computer: null, browser: false });
  const before = hostCalls().length;
  try {
    expect((await state(bot.id)).hostComputerConsent ?? "ask").toBe("ask");
    const servers = await heldTurn(bot, "b11e auto browser off");
    // Controls: no browser serves this turn, and Auto still hands this computer over for non-web steps (option A).
    expect(servers.browser, "a browser mounted for a bot with its browser off").toBeUndefined();
    expect(servers.computer, "Auto did not mount this computer with the browser off").toBeDefined();
    const first = await settledStep(bot.threadId, servers.computer.env.MURAGE_CONTROL_TOKEN);
    expect((await consentCards(bot.threadId)).length, "B11e-T1 one card before the first screen step").toBe(1);
    expect(hostCalls().slice(before), "B11e-T1 the screen was reached before the owner answered").toEqual([]);
    expect(first(), "B11e-T1 the step did not wait for the owner").toBeUndefined();
    const [card] = await consentCards(bot.threadId);
    expect((await api("POST", `/api/threads/${bot.threadId}/respond`, { requestHandle: card.card.requestHandle, action: "allow" })).status).toBe(200);
    await expect.poll(() => JSON.stringify(first()?.body ?? ""), { timeout: 10_000, message: "B11e-T1 the allowed step did not run" }).toContain("host-did-click");
    expect(hostCalls().slice(before)).toEqual(["click"]);
  } finally { await endTurn(bot); }
}, 90_000);

it.each([
  { site: "this computer", patch: { computer: "local" }, task: undefined },
  { site: "no limits", patch: { computer: null }, task: { noLimits: true, acknowledgeNoLimits: true, acknowledgeLocalAuto: true } },
])("B09-D3 ($site) a screen step raises 0 consent cards", async ({ site, patch, task }) => {
  const bot = await makeBot(`Browserfix consent ${site}`, patch);
  if (task) expect((await api("PATCH", `/api/bots/${bot.id}/tasks/${bot.threadId}`, task)).status).toBe(200);
  const before = hostCalls().length;
  try {
    const servers = await heldTurn(bot, `b09 zero cards ${site}`);
    expect(servers.browser, "no browser mounted").toBeDefined();
    // FABLE :23832 H1: No limits IS the consent to use this computer on Windows and Linux as on macOS (MAIN-RULING n4:17581, which
    // replaced n4:13486 B), so a never-asked bot at No limits gets this computer, its step runs, and no card is drawn on any OS.
    expect(servers.computer, `B09-D3 ${site}: this computer did not mount`).toBeDefined();
    const step = await settledStep(bot.threadId, servers.computer.env.MURAGE_CONTROL_TOKEN);
    expect((await consentCards(bot.threadId)).length, `B09-D3 ${site} raised a consent card`).toBe(0);
    expect(JSON.stringify(step()?.body)).toContain("host-did-click");
    expect(hostCalls().slice(before)).toEqual(["click"]);
    // No limits answers without storing an owner's answer: once No limits is off, this bot is still asked (self-review M1).
    if (site === "no limits") expect((await state(bot.id)).hostComputerConsent ?? "ask", "B09-D3 No limits stored an answer for the owner").toBe("ask");
  } finally { await endTurn(bot); }
}, 90_000);

// B09-D4 (Astra precheck r7 High: a mounted No limits screen step). Under MAIN-RULING n4:17581 (FABLE :23832 H1) No limits is the
// consent: its screen step runs with 0 cards, and after "Ask again" mid-turn the next step still runs with 0 cards (No limits answers
// cards by itself, wipe-only). A stored Declined stays the one refusal (n4:13841 M2): the step after it is refused, still 0 cards.
it("B09-D4 No limits: a screen step, the step after Ask again, and the step after Declined raise 0 consent cards; only Declined refuses", async () => {
  const bot = await makeBot("Browserfix consent no limits allowed", { computer: null });
  expect((await api("PATCH", `/api/bots/${bot.id}/tasks/${bot.threadId}`, { noLimits: true, acknowledgeNoLimits: true, acknowledgeLocalAuto: true })).status).toBe(200);
  expect((await api("PATCH", `/api/bots/${bot.id}`, { hostComputerConsent: "allowed" })).status).toBe(200);
  const before = hostCalls().length;
  try {
    const servers = await heldTurn(bot, "b09 no limits allowed");
    expect(servers.computer, "No limits did not mount this computer").toBeDefined();
    const token = servers.computer.env.MURAGE_CONTROL_TOKEN;
    const ran = await settledStep(bot.threadId, token);
    expect((await consentCards(bot.threadId)).length, "B09-D4 No limits raised a card on a screen step").toBe(0);
    await expect.poll(() => JSON.stringify(ran()?.body ?? ""), { timeout: 10_000 }).toContain("host-did-click");
    // What the Computer panel's Ask again sends.
    expect((await api("PATCH", `/api/bots/${bot.id}`, { hostComputerConsent: "ask" })).status).toBe(200);
    const again = await settledStep(bot.threadId, token);
    expect((await consentCards(bot.threadId)).length, "B09-D4 No limits raised a card after Ask again").toBe(0);
    await expect.poll(() => JSON.stringify(again()?.body ?? ""), { timeout: 10_000, message: "B09-D4 the step after Ask again did not run" }).toContain("host-did-click");
    expect((await api("PATCH", `/api/bots/${bot.id}`, { hostComputerConsent: "declined" })).status).toBe(200);
    const refused = await settledStep(bot.threadId, token);
    expect((await consentCards(bot.threadId)).length, "B09-D4 No limits raised a card after Declined").toBe(0);
    await expect.poll(() => refused()?.body?.isError, { timeout: 10_000 }).toBe(true);
    expect(hostCalls().slice(before), "B09-D4 the screen was reached after Declined").toEqual(["click", "click"]);
  } finally { await endTurn(bot); }
}, 90_000);

// H02 (ledger H02, Sean 12-05): a browser whose launch fails was answered "not running right now ... your next call starts it
// again" (browser_not_running), hiding the real cause; the bot retried and the panel said "not running". The launch failure is now
// said as that: the step's refusal is browser_not_started and the panel shows "could not start". Real path: the real native relay
// spawning the engine binary (only the binary is a fixture: it fails as a Chrome that cannot launch). Entry points: app restart,
// POST /api/bots/:id/messages, POST /api/internal/unified-browser (the step), GET /api/bots/:id/browser (the panel).
it("H02 a browser launch that fails is said as 'could not start' to the bot and the panel, never 'not running'", async () => {
  writeFileSync(join(fixture.info.dataDir, "real-relay"), "1");
  await fixture.restart();
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await api("GET", "/api/desktop-secret")).body.secret };
  const bot = await makeBot("Browserfix launch fails", { computer: "off" });
  try {
    rmSync(fixture.fixtureDumpPath, { force: true });
    expect((await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "__fixture_hold_authority__ open the news h02" })).status).toBe(202);
    await expect.poll(() => JSON.stringify(dump()?.prompt ?? ""), { timeout: 20_000 }).toContain("open the news h02");
    const servers = dump()?.mcpConfig?.mcpServers ?? {};
    expect(servers.browser, "no browser mounted for the bot's own browser").toBeDefined();
    const route = (body: unknown) => fetch(`${fixture.info.url}/api/internal/unified-browser`, { method: "POST", headers: { authorization: `Bearer ${servers.browser.env.MURAGE_CONTROL_TOKEN}`, "content-type": "application/json" }, body: JSON.stringify(body) });
    // The turn's own tool listing (the engine's first start) says the same (server/index.ts tools/list answer).
    const listed = await (await route({ method: "tools/list" })).json() as { code?: string };
    expect.soft(listed.code, JSON.stringify(listed)).toBe("browser_not_started");
    const step = await fetch(`${fixture.info.url}/api/internal/unified-browser`, { method: "POST", headers: { authorization: `Bearer ${servers.browser.env.MURAGE_CONTROL_TOKEN}`, "content-type": "application/json" }, body: JSON.stringify({ method: "tools/call", params: { name: "agent_browser_snapshot", arguments: {} } }) });
    const reply = await step.json() as { code?: string; error?: string };
    // The bot is told the launch failed, not that its next call starts the browser.
    expect.soft(reply.code, JSON.stringify(reply)).toBe("browser_not_started");
    // The owner's Browser panel says the same cause, also after its own background reconnect (one poll starts it, it fails to
    // launch the same way, and the panel polls again after RECONNECT_AFTER_MS).
    expect.soft((await api("GET", `/api/bots/${bot.id}/browser`)).body.problem).toBe(BROWSER_ENGINE_COPY.start);
    await new Promise((resolve) => setTimeout(resolve, 3_500));
    await api("GET", `/api/bots/${bot.id}/browser`);
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    const panel = await api("GET", `/api/bots/${bot.id}/browser`);
    expect.soft(panel.body.problem, JSON.stringify(panel.body)).toBe(BROWSER_ENGINE_COPY.start);
    // What the owner reads: the panel draws status.problem as its alert (UnifiedBrowserPanel.tsx:205 -> BrowserPanelAlerts).
    const alert = renderToStaticMarkup(createElement((await import(/* @vite-ignore */ "../src/components/UnifiedBrowserPanel.tsx" as string)).BrowserPanelAlerts, { refusal: "", problem: panel.body.problem ?? "" }));
    expect.soft(alert, alert).toContain("browser could not start");
    // ...and not the "Not running" word with its Restart notice next to it (they are drawn from notRunning, UnifiedBrowserPanel.tsx:196/:198).
    expect(panel.body.notRunning, JSON.stringify(panel.body)).not.toBe(true);
  } finally {
    await api("POST", `/api/bots/${bot.id}/interrupt`, { threadId: bot.threadId }).catch(() => undefined);
    rmSync(join(fixture.info.dataDir, "real-relay"), { force: true });
  }
}, 120_000);

// BF-P1 (B08, Astra eeb5463907 High: the r3 witness browserfix-1026-panel-frame.test.ts called browserOwnerSessionRequest with a
// stubbed bind). The same blank-panel cause through the production route on a booted server: the bot's own browser, nothing has
// started Chrome yet, and the owner opens the Browser panel. The panel polls GET /api/bots/:id/browser, then
// GET /api/bots/:id/browser/frame?generation=N (server/index.ts route /browser(/frame)?, UnifiedBrowserPanel.tsx:145), through the
// real bind, controller and native relay. Declared fake: the engine binary, modelled on agent-browser 0.45 ("stream" and
// "get cdp-url" answer without starting Chrome, every other command starts it) and its screencast, which sends frames only
// once Chrome runs.
it.skipIf(process.platform === "win32")("BF-P1 the owner's Browser panel on a bot browser nothing has started gets a page frame over HTTP, not 'Waiting for the page' forever", async () => {
  const dataDir = fixture.info.dataDir, launched = join(dataDir, "engine-launched"), verbs = join(dataDir, "engine-verbs.log");
  const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await new Promise<void>((resolve) => wss.once("listening", () => resolve()));
  let seq = 0;
  const tick = setInterval(() => {
    if (!existsSync(launched)) return;
    for (const client of wss.clients) client.send(JSON.stringify({ type: "frame", seq: ++seq, data: "iVBORw0KGgo=", metadata: { deviceWidth: 1280, deviceHeight: 800 } }));
  }, 25);
  const port = (wss.address() as { port: number }).port;
  writeFileSync(join(dataDir, "engine-panel"), `#!${process.execPath}
const fs = require("node:fs");
const args = process.argv.slice(2).filter((arg) => arg !== "--json"), verb = args.slice(0, 2).join(" ");
fs.appendFileSync(${JSON.stringify(verbs)}, verb + "\\n");
let reply;
if (args[0] === "close-owned") reply = { launchId: null, closed: true, path: "not_running", groupExhausted: true, treeExhausted: false, outsideSeen: 0, unconfirmed: null };
else {
  if (!(verb === "get cdp-url" || args[0] === "close" || args[0] === "stream")) fs.writeFileSync(${JSON.stringify(launched)}, "1");
  reply = { success: true, data: args[0] === "stream" ? { port: ${port} } : { url: "about:blank" }, error: null };
}
process.stdout.write(JSON.stringify(reply));
`);
  writeFileSync(join(dataDir, "real-relay"), "1");
  try {
    await fixture.restart();
    headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await api("GET", "/api/desktop-secret")).body.secret };
    const bot = await makeBot("Browserfix panel frame", { computer: "off" });
    expect(existsSync(launched), "Chrome already started before the panel opened").toBe(false);
    // The panel polls the status, then the frame, as UnifiedBrowserPanel does.
    let frame: any = null, status: any = {};
    for (let i = 0; i < 120 && !frame; i++) {
      status = (await api("GET", `/api/bots/${bot.id}/browser`)).body;
      if (status?.connected && Number.isSafeInteger(status.generation)) frame = (await api("GET", `/api/bots/${bot.id}/browser/frame?generation=${status.generation}`)).body;
      if (!frame) await new Promise((resolve) => setTimeout(resolve, 100));
    }
    expect(status?.connected, JSON.stringify(status)).toBe(true);
    expect(frame, "BF-P1 the panel never got a page frame (blank 'Waiting for the page')").toMatchObject({ width: 1280, height: 800 });
    // The cause, not just the symptom: a command that starts Chrome ran before the first "stream status".
    const log = readFileSync(verbs, "utf8").split("\n").filter(Boolean);
    const starting = log.findIndex((verb) => !["stream status", "get cdp-url"].includes(verb) && !verb.startsWith("close"));
    expect(starting, log.join(" | ")).toBeGreaterThanOrEqual(0);
    expect(starting, log.join(" | ")).toBeLessThan(log.indexOf("stream status"));
  } finally {
    clearInterval(tick);
    for (const client of wss.clients) client.terminate();
    await new Promise<void>((resolve) => wss.close(() => resolve()));
    for (const file of ["engine-panel", "real-relay", "engine-launched"]) rmSync(join(dataDir, file), { force: true });
  }
}, 120_000);
