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
import { viewOf } from "./testing/screen-view.ts";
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
import { readBrowserNote } from "../shared/browser-note.ts";
import { BROWSER_ENGINE_COPY } from "./browser-engine-error.ts";

// BF-C draws the transcript's note with the chat's own row. The chat store is the app's, outside this server: the row reads
// the bot from it (the server's own answer for that bot, set below), and nothing is sent from the drawing.
const chat = vi.hoisted(() => ({ bots: [] as unknown[] }));
vi.mock("../src/state/store", () => {
  const snapshot = () => ({ bots: chat.bots, config: { browserProfiles: [] } });
  return { api: async () => ({}), useStore: () => ({ state: snapshot(), dispatch: () => undefined }), useStoreSnapshot: () => snapshot };
});

/** The host driver: cua-driver's web tool and a screen tool; every call it receives is logged. */
const fakeHostSource = `import { createInterface } from 'node:readline';
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
const log = process.env.FIXTURE_HOST_LOG;
const rl = createInterface({ input: process.stdin });
for await (const line of rl) {
  const rpc = JSON.parse(line);
  if (rpc.id === undefined) continue;
  let result;
  if (rpc.method === 'initialize') result = { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'browserfix-fake-host', version: '1' } };
  else if (rpc.method === 'tools/list') result = { tools: ['browser_prepare', 'browser_navigate', 'get_browser_state', 'page', 'install_extension', 'get_guide', 'get_config', 'set_config', 'check_for_update', 'click', 'get_desktop_state', 'get_accessibility_tree', 'run_script', 'fixture_new_tool', 'list_windows', 'type_text'].map(name => ({ name, inputSchema: { type: 'object', properties: {} } })) };
  // B11a: list_windows answers the rows in windows.json next to the log (one Word window by default) and is logged apart,
  // so host-calls.log counts only the calls that act.
  else if (rpc.method === 'tools/call' && (rpc.params.name === 'list_windows' || rpc.params.name === 'list_apps')) {
    appendFileSync(log + '.reads', rpc.params.name + String.fromCharCode(10));
    const file = log.replace(/host-calls[.]log$/, 'windows.json');
    const text = existsSync(file) ? readFileSync(file, 'utf8') : JSON.stringify({ windows: [{ pid: 4242, window_id: 7, app_name: 'Microsoft Word', bundle_id: 'com.microsoft.Word' }] });
    // a file starting ERR: answers a driver error with the rest as its text (W5b); RAW: answers the rest as the whole result (W5c)
    result = text.startsWith('RAW:') ? JSON.parse(text.slice(4)) : text.startsWith('ERR:') ? { isError: true, content: [{ type: 'text', text: text.slice(4) }] } : { content: [{ type: 'text', text }] };
  }
  else if (rpc.method === 'tools/call') { appendFileSync(log, rpc.params.name + String.fromCharCode(10)); result = { content: [{ type: 'text', text: 'host-did-' + rpc.params.name }] }; }
  else result = { isError: true, content: [{ type: 'text', text: 'unsupported fixture request' }] };
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result }) + String.fromCharCode(10));
}`;

// BF-E: the extension broker's socket lands over the 100-byte limit, so starting it fails (socket_path_too_long).
// Windows has no such limit (a named pipe), so there the folder it needs is a file: starting it fails too.
const BROKEN_BROKER = `process.env.MURAGE_BROWSER_EXTENSION_RUNTIME_ROOT = path.join(dataDir, 'r'.repeat(120));
if (process.platform === 'win32') fs.writeFileSync(process.env.MURAGE_BROWSER_EXTENSION_RUNTIME_ROOT, '');
else fs.mkdirSync(process.env.MURAGE_BROWSER_EXTENSION_RUNTIME_ROOT, { recursive: true, mode: 0o700 });
`;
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
  // H02: the bundle and sandbox check is outside this fixture (Windows has no bundle here); <data>/sandbox-refuses makes it refuse.
  if (url.endsWith('/server/browser-sandbox.ts')) {
    const loaded = nextLoad(url, context), source = String(loaded.source), anchor = 'export async function ensureBrowserSandboxAccess(spec: AgentBrowserSpec): Promise<void> {';
    if (!source.includes(anchor)) throw new Error('Browser sandbox fixture anchor changed');
    return { ...loaded, source: source.replace(anchor, anchor + ' if (' + JSON.stringify(fs.existsSync(path.join(dataDir, 'sandbox-refuses'))) + ') throw new Error("Windows browser file access needs repair. Reinstall Murage or repair its bundled browser permissions."); if (process.platform === "win32") return;') };
  }
  // This native-session fixture represents Chrome already open and approved.
  // Process/Allow observation is tested independently by browser-direct-readiness
  // and browser-direct-owner-api; there is no real Chrome in this container.
  if (url.endsWith('/browser-direct-readiness.ts')) return {format:'module',shortCircuit:true,source:
    // B13: a 'direct-readiness' file names Chrome's observed state instead (allow_not_given = open, debugging on, Allow not given yet).
    "import {readUserChromeEndpoint} from './user-chrome.ts'; import {existsSync,readFileSync} from 'node:fs'; const named=()=>{const f=process.env.MURAGE_DATA_DIR+'/direct-readiness';return existsSync(f)?readFileSync(f,'utf8'):undefined;}; export async function observeDirectReadiness(){return named()??(readUserChromeEndpoint()?'ready':'chrome_closed');} export function directConnectionState(proxy,endpoint){return proxy&&proxy.chromeEndpoint===endpoint?(named()?(proxy.state==='failed'?'failed':'idle'):'allowed'):'absent';}"};
  if (url.endsWith('/browser-native-relay.ts') && !realRelay) return { format: 'module', shortCircuit: true, source: \`
    import { createRequire } from 'node:module';
    const require = createRequire(import.meta.url);
    import { BrowserEngineError } from './browser-engine-error.ts';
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
          if (method === 'tools/call' && mode.engineDown) throw new BrowserEngineError('failed');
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
  // Windows: any chrome.exe the opener looks for under the folders Windows names.
  const chromeExe = path.join('Google', 'Chrome', 'Application', 'chrome.exe');
  const isChrome = (p) => process.platform === 'win32' ? String(p).endsWith(path.sep + chromeExe) : ['/usr/bin/google-chrome-stable', '/usr/bin/google-chrome'].includes(String(p));
  const realExists = fsCjs.existsSync, realSpawn = cp.spawn;
  fsCjs.existsSync = (p) => isChrome(p) ? realExists(path.join(dataDir, 'chrome-installed')) : realExists(p);
  // A Mac (<data>/chrome-darwin): only the opener sees darwin, and macOS \`open\` is faked as it behaves: it starts, then exits 0
  // when Google Chrome is installed and 1 ("Unable to find application named 'Google Chrome'") when it is not.
  // On a real Mac the rows without <data>/chrome-darwin are the Linux rows, so there the opener sees linux and never starts the machine's Chrome.
  const realPlatform = process.platform;
  const openerPlatform = () => realExists(path.join(dataDir, 'chrome-darwin')) ? 'darwin' : realPlatform === 'darwin' ? 'linux' : realPlatform;
  Object.defineProperty(process, 'platform', { configurable: true, get: () => String(new Error().stack).includes('browser-open-chrome') ? openerPlatform() : realPlatform });
  cp.spawn = (command, args, options) => {
    const macOpen = command === '/usr/bin/open' && realExists(path.join(dataDir, 'chrome-darwin'));
    if (!isChrome(command) && !macOpen) return realSpawn(command, args, options);
    fsCjs.appendFileSync(path.join(dataDir, 'chrome-opens.log'), JSON.stringify([command, ...(args ?? [])]) + String.fromCharCode(10));
    const child = new EventEmitter(); child.unref = () => undefined;
    // <data>/chrome-open-ms: how long macOS \`open\` takes to end; "never" = it hangs until it is closed (logged to chrome-open-closed).
    const takes = macOpen && realExists(path.join(dataDir, 'chrome-open-ms')) ? fsCjs.readFileSync(path.join(dataDir, 'chrome-open-ms'), 'utf8') : '50';
    child.kill = () => { fsCjs.appendFileSync(path.join(dataDir, 'chrome-open-closed'), 'closed '); setImmediate(() => child.emit('exit', null, 'SIGTERM')); return true; };
    setImmediate(() => { child.emit('spawn'); if (macOpen && takes !== 'never') setTimeout(() => child.emit('exit', realExists(path.join(dataDir, 'chrome-installed')) ? 0 : 1, null), Number(takes)); });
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
// This fixture serves the 0.73.7 actions, including zoom, without an Electron parent to switch bundles.
${fakeHostDescriptorSource({ previousWindows: true, driverSource: fakeHostSource, driverEnv: { FIXTURE_HOST_LOG: "path.join(dataDir, 'host-calls.log')", CUA_DRIVER_RS_TELEMETRY_ENABLED: "'0'", CUA_DRIVER_RS_UPDATE_CHECK: "'false'" } })}
${BROKEN_BROKER}process.env.FAKE_CLAUDE_DUMP_EACH_TURN = '1';
`;
// B11a W8 extension mode (Astra r25 High): its own server, the same fixture with the extension connected instead of the BF-E broker.
// Declared fakes as in browser-extension-mcp-api.test.ts and cause22-route-body-1021.test.ts: the broker answers one connected
// profile, the native registration and the page engine are stubs. The rule under test (the host-computer route) is not faked.
const EXTENSION_INSTRUMENTATION = instrumentation.replace(BROKEN_BROKER, "") + `
globalThis.__murageFixtureBrowserEngine=()=>({async call(){throw Error('Unsupported declared fixture engine operation');},async resolveTarget(){throw Error('unused');},async resolveTab(){throw Error('unused');},event(){},async close(){}});
registerHooks({load(url,context,next){
 if(url.endsWith('/server/index.ts')){const result=next(url,context);const source=String(result.source),needle='new BrowserExtensionIntegration({';if(source.split(needle).length!==2)throw Error('Fixture integration anchor changed');return {...result,source:source.replace('checkerInstances: () => registry.instances()','checkerInstances: () => []').replace(needle,needle+'createEngine:globalThis.__murageFixtureBrowserEngine,')};}
 if(url.endsWith('/browser-extension-registration.mjs'))return {format:'module',shortCircuit:true,source:"export async function connectOwnerBrowser(input){if(!input.ownerConfirmed)throw Error('consent');return {status:'installed',connected:false}};export async function removeOwnerBrowser(){return {status:'removed'}}"};
 if(!url.endsWith('/browser-extension-broker.ts'))return next(url,context);
 return {format:'module',shortCircuit:true,source:"export async function startBrowserExtensionBroker(){const bindings=new Map();return {configPath:'/fixture-only/no-native-registration',profiles:()=>[{version:1,type:'hello',profileId:'fixture_profile',browser:'chromium',extensionVersion:'1',capabilities:['scoped_cdp','durable_stop','explicit_share','manual_pause','unexpected_input_pause','engine_cdp_v1','ordered_requests_v1']}],close:async()=>{},request:async(profile,command)=>{let b=bindings.get(command.bindingId);if(command.operation==='bind'&&!b){b={generation:1,state:'active',tabs:[{tabId:bindings.size+1,navigationEpoch:1,origin:'null',url:'about:blank'}]};bindings.set(command.bindingId,b)}if(b&&(command.operation==='stop'||command.operation==='pause')){b.generation++;b.state=command.operation==='stop'?'stopped':'paused'}return {version:1,type:'response',id:command.id,bindingId:command.bindingId,generation:command.generation,result:b??{}};}};}"};
}});
`;

const secondaryPorts = { from: process.platform === "win32" ? 19_100 : 46_710, span: 80 };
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
// B11a: a screen step outside the browser names its window (the fake driver's default read has this one Word window).
const WORD_WINDOW = { pid: 4242, window_id: 7 };
const hostCalls = () => { const file = join(fixture.info.dataDir, "host-calls.log"); return existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean) : []; };
const makeBot = async (name: string, patch: Record<string, unknown> = {}, instanceId = "verification") => {
  const created = await api("POST", "/api/bots", { name, modelSelection: { instanceId, model } });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  const bot = created.body.bot;
  for (const step of [{ composio: false, computer: "local", acknowledgeLocalAuto: true }, patch]) {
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
    // BF-C (spec witness c): not connected -> the chat shows exactly ONE card, its one action is Open Chrome, and no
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
      expect.soft(markup, markup).toMatch(/<button[^>]*>Open Chrome<\/button>/u);
      expect.soft(markup, markup).not.toMatch(/chrome:\/\/|--[a-z]|mcp|config|cua-driver|<details/iu);
    }
    if (computer === "local") {
      expect((await screenStep(token)).body.isError).not.toBe(true);
      expect(hostCalls().slice(before)).toEqual(screenActions);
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
    expect((await screenStep(token)).body.isError).not.toBe(true);
    expect(hostCalls().slice(before)).toEqual(screenActions);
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

it("BF-O with the extension chosen, Open Chrome shows the owner's normal Chrome, never its inspect page", async () => {
  const bot = await makeBot("Browserfix opener extension", { computer: "off", useMyChrome: true, browserTransport: "extension" }), at = (name: string) => join(fixture.info.dataDir, name);
  rmSync(at("chrome-opens.log"), { force: true }); writeFileSync(at("chrome-installed"), ""); writeFileSync(at("direct-readiness"), "debugging_off");
  try {
    expect(await api("POST", `/api/bots/${bot.id}/browser-choice/open-chrome`, {})).toEqual({ status: 200, body: { opened: true } });
    expect(readFileSync(at("chrome-opens.log"), "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line).slice(1))).toEqual([[]]);
  } finally { for (const name of ["direct-readiness", "chrome-installed"]) rmSync(at(name), { force: true }); }
}, 60_000);

// OPENWAIT (MAIN 2026-12-23T16:27Z (8)): the owner's Connect button waits for this route, so a Mac `open` that never ends must still be
// answered, with the same plain line as a failed one. The hung `open` is closed, a slow one is still waited for, and the next press works.
it("OPENWAIT a Mac `open` that hangs is answered with the plain line, and the next press opens Chrome", async () => {
  const bot = await makeBot("Browserfix opener hang", { computer: "off", useMyChrome: true });
  const data = (name: string) => join(fixture.info.dataDir, name);
  const press = () => Promise.race([
    api("POST", `/api/bots/${bot.id}/browser-choice/open-chrome`, { page: "store" }),
    new Promise<string>((resolve) => setTimeout(() => resolve("no answer in 20 s"), 20_000)),
  ]);
  rmSync(data("chrome-open-closed"), { force: true });
  for (const name of ["chrome-installed", "chrome-darwin"]) writeFileSync(data(name), "");
  try {
    writeFileSync(data("chrome-open-ms"), "never");
    expect(await press(), "a hung open").toEqual({ status: 409, body: { error: "Open Google Chrome on this computer, then try again." } });
    expect(existsSync(data("chrome-open-closed")) ? readFileSync(data("chrome-open-closed"), "utf8") : "left running", "the hung open").toBe("closed ");
    writeFileSync(data("chrome-open-ms"), "4000");
    expect(await press(), "a slow open").toEqual({ status: 200, body: { opened: true, page: "store" } });
    expect(readFileSync(data("chrome-open-closed"), "utf8"), "a slow open is not closed").toBe("closed ");
  } finally {
    for (const name of ["chrome-open-ms", "chrome-open-closed", "chrome-installed", "chrome-darwin"]) rmSync(data(name), { force: true });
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
  const sessions = (): { kind: string; session?: string }[] => { try { return JSON.parse(readFileSync(join(fixture.info.dataDir, "browser-sessions.json"), "utf8")); } catch { return []; } };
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
    const session = sessions().findLast(row => row.kind === "cdp-open")?.session;
    const closes = () => sessions().filter(row => row.session === session && row.kind === "cdp-close").length;
    const priorCloses = closes();
    allow = false;
    for (const socket of chrome.clients) socket.terminate();
    // Wait for this connection to close. Earlier cases also leave close receipts in the fixture.
    await expect.poll(closes, { timeout: 10_000, message: "the proxy kept the engine's connection after Chrome dropped" }).toBeGreaterThan(priorCloses);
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
  } finally {
    if ((await state(bot.id))?.busy) await endTurn(bot);
    expect((await api("PATCH", `/api/bots/${bot.id}`, { useMyChrome: false })).status).toBe(200);
  }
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
    expect(notes.map(codeOf), "two browser commands leave one card").toEqual(["chrome_closed"]);
    chat.bots = [await state(bot.id)];
    const markup = await drawNote({ reason: notes[0], botId: bot.id, botName: bot.name });
    expect(markup).toMatch(/<button[^>]*>Open Chrome<\/button>/u);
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
    expect(dump()?.systemPrompt, "blocked pages use browser takeover on owner and room turns").toContain("do that step in the browser (use Take over)");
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
  expect(turns[extension.name].notes.map(codeOf), JSON.stringify(turns[extension.name].notes)).toEqual([expect.stringMatching(process.platform === "win32"
    ? /^windows_browser_private_storage_unavailable$/u // there BF-E breaks the broker's private folder, and the turn names that
    : /^browser_extension_(setup_required|not_ready)$/u)]);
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
  const sessions = (): { kind: string; session?: string; method?: string }[] => { try { return JSON.parse(readFileSync(join(fixture.info.dataDir, "browser-sessions.json"), "utf8")); } catch { return []; } };
  // A contact: listing tabs, the live-view attach, or a step. Not the turn's own tool listing (the engine lists its tools without
  // reaching Chrome; the B13 row above counts the same way).
  const chromeContacts = (rows: { kind: string; session?: string; method?: string }[]) => rows.filter((row) => String(row.session).startsWith("murage-uc-") && (row.kind === "pages" || row.kind === "connect" || (row.kind === "request" && row.method === "tools/call"))).map((row) => row.kind);
  let bot: Awaited<ReturnType<typeof makeBot>> | undefined;
  try {
    mkdirSync(chromeDir(), { recursive: true });
    writeFileSync(join(chromeDir(), "DevToolsActivePort"), `${(chrome.address() as { port: number }).port}\n/devtools/browser/2b3c4d5e-6f70-4819-8a2b-3c4d5e6f7a8b\n`);
    writeFileSync(join(fixture.info.dataDir, "direct-readiness"), "allow_not_given");
    for (const other of (await api("GET", "/api/bots?messages=0")).body.bots.filter((b: any) => b.useMyChrome === true)) {
      await endTurn(other);
      expect((await api("PATCH", `/api/bots/${other.id}`, { useMyChrome: false })).status).toBe(200);
    }
    bot = await makeBot("Browserfix restored protected", { computer: "off", useMyChrome: true });
    const key = "murage-uc-" + createHash("sha256").update(JSON.stringify(["original-installation", ["user-chrome", bot.id]])).digest("hex").slice(0, 32);
    writeFileSync(join(fixture.info.dataDir, "seed-browser-control.json"), JSON.stringify([[key, { generation: 3, held: false, owner: null, protectedDocument: true, protectedReason: "owner-input" }]]));
    await fixture.restart();
    headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await api("GET", "/api/desktop-secret")).body.secret };
    const before = sessions().length;
    rmSync(fixture.fixtureDumpPath, { force: true });
    expect((await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "__fixture_hold_authority__ tell me a joke b13p" })).status).toBe(202);
    try {
      await expect.poll(() => JSON.stringify(dump()?.prompt ?? ""), { timeout: 20_000 }).toContain("tell me a joke b13p");
    } catch (error) {
      const state = await api("GET", `/api/threads/${bot.threadId}/messages?limit=20`).catch(() => undefined);
      console.info("restored Chrome fixture receipt", {
        frames: state?.body?.messages?.map((row: any) => ({ kind: row.kind, terminal: row.turnTerminal === true })),
        contacts: chromeContacts(sessions().slice(before)),
      });
      throw error;
    }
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
    try {
      if (bot) {
        await endTurn(bot);
        expect((await api("PATCH", `/api/bots/${bot.id}`, { useMyChrome: false })).status).toBe(200);
      }
    } finally {
      rmSync(join(fixture.info.dataDir, "direct-readiness"), { force: true });
      rmSync(join(chromeDir(), "DevToolsActivePort"), { force: true });
      rmSync(join(fixture.info.dataDir, "seed-browser-control.json"), { force: true });
      for (const socket of chrome.clients) socket.terminate();
      await new Promise<void>((resolve) => chrome.close(() => resolve()));
    }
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
// B11a R-BIND (_small/DESIGN-SCREENBIND-1026.md r1 rows W1-W6, W12 + fold F-C1/F-H1/F-H4/FABLE M1; SITES.md classes): a screen call
// reaches the driver only when the server's own list_windows read shows every window it can touch is not a browser or Murage.
// Counted unit: one bot tools/call that reaches the fake driver (host-calls.log); the server's read is logged apart (.reads).
const CHROME_ROW = { pid: 5151, window_id: 21, app_name: "Google Chrome", bundle_id: "com.google.Chrome" };
const MURAGE_ROW = { pid: 6161, window_id: 31, app_name: "Murage", bundle_id: "com.murage.app" };
const WORD_ROW = { pid: 4242, window_id: 7, app_name: "Microsoft Word", bundle_id: "com.microsoft.Word" };
const RBIND_READ = JSON.stringify({ windows: [WORD_ROW, CHROME_ROW, MURAGE_ROW] });
const RBIND_ROWS: { row: string; name: string; args: Record<string, unknown>; read?: string; expect: [number, number, string] }[] = [
  { row: "W1 click at a Chrome window", name: "click", args: { pid: 5151, window_id: 21, x: 5, y: 5 }, expect: [0, 1, "browser"] },
  { row: "W1 zoom at a Chrome window", name: "zoom", args: { window_id: 21, x1: 0, y1: 0, x2: 9, y2: 9 }, expect: [0, 1, "browser"] },
  { row: "W1 get_window_state of Murage's window", name: "get_window_state", args: { pid: 6161, window_id: 31 }, expect: [0, 1, "murage"] },
  // SCREENWEB-1027: Murage's own window is closed to every bot, by window, by process, by launch and by an address of its own.
  { row: "W1 type_text into Murage's pid", name: "type_text", args: { pid: 6161, text: "x" }, expect: [0, 1, "murage"] },
  { row: "W1 click at Murage on Windows", name: "click", args: { pid: 6262, window_id: 32 }, read: JSON.stringify({ windows: [{ pid: 6262, window_id: 32, app_name: "Murage.exe" }] }), expect: [0, 1, "murage"] },
  { row: "W1 click at a browser window that shows Murage", name: "click", args: { pid: 5353, window_id: 24 }, read: JSON.stringify({ windows: [WORD_ROW, { pid: 5353, window_id: 24, app_name: "Google Chrome", title: "Murage - Google Chrome" }] }), expect: [0, 1, "murage"] },
  { row: "W1 click at a page that only mentions Murage", name: "click", args: { pid: 5353, window_id: 24 }, read: JSON.stringify({ windows: [WORD_ROW, { pid: 5353, window_id: 24, app_name: "Google Chrome", title: "Murage - Docs - Google Chrome" }] }), expect: [0, 1, "browser"] },
  { row: "W12 launch_app Murage", name: "launch_app", args: { name: "Murage" }, expect: [0, 0, "murage"] },
  { row: "W12 launch_app with an address that is no web page", name: "launch_app", args: { name: "TextEdit", urls: ["murage://fixture"] }, expect: [0, 0, "unknown"] },
  // The browser's own file dialog, which the driver may list without a name, is that browser.
  { row: "W1 click at a browser's nameless file dialog", name: "click", args: { pid: 5151, window_id: 22 }, read: JSON.stringify({ windows: [WORD_ROW, CHROME_ROW, { pid: 5151, window_id: 22, app_name: "", title: "Open" }] }), expect: [0, 1, "browser"] },
  { row: "W1 click at Chrome on Windows", name: "click", args: { pid: 5252, window_id: 23 }, read: JSON.stringify({ windows: [{ pid: 5252, window_id: 23, app_name: "chrome.exe" }] }), expect: [0, 1, "browser"] },
  { row: "M1 type_text into Chrome's pid", name: "type_text", args: { pid: 5151, text: "x" }, expect: [0, 1, "browser"] },
  { row: "W2 click at a Word window", name: "click", args: { pid: 4242, window_id: 7, x: 5, y: 5 }, expect: [1, 1, "send"] },
  { row: "W2 type_text into Word's pid", name: "type_text", args: { pid: 4242, text: "x" }, expect: [1, 1, "send"] },
  { row: "W3 get_desktop_state (whole screen)", name: "get_desktop_state", args: {}, expect: [0, 0, "unknown"] },
  { row: "W4 run_script", name: "run_script", args: { script: "x" }, expect: [0, 0, "unknown"] },
  { row: "W4 clipboard_read", name: "clipboard_read", args: {}, expect: [0, 0, "unknown"] },
  { row: "W4 start_recording", name: "start_recording", args: {}, expect: [0, 0, "unknown"] },
  { row: "W4 click with bare coordinates", name: "click", args: { x: 5, y: 5 }, expect: [0, 0, "unknown"] },
  { row: "W4 an unlisted name", name: "fixture_new_tool", args: {}, expect: [0, 0, "unknown"] },
  { row: "W6 window id under another pid", name: "click", args: { pid: 5151, window_id: 7 }, expect: [0, 1, "unknown"] },
  { row: "W6 window id not in the read", name: "click", args: { pid: 4242, window_id: 99 }, expect: [0, 1, "unknown"] },
  { row: "W6 the read is not readable", name: "click", args: { pid: 4242, window_id: 7 }, read: "not json", expect: [0, 1, "unknown"] },
  // W6 as ruled in r418: a row without an app name stays in the read as unknown. An act on it, or by process on its process, is refused;
  // named windows keep working. A row without an integer pid or window id still makes the whole read unusable.
  ...([
    ["a named window beside a row without app identity", "click", { pid: 4242, window_id: 7 }, [{ pid: 7171, window_id: 41 }], [1, 1, "send"]],
    ["a named window beside a row with an empty app name", "click", { pid: 4242, window_id: 7 }, [{ pid: 7171, window_id: 41, app_name: "" }], [1, 1, "send"]],
    ["the window without app identity", "click", { pid: 7171, window_id: 41 }, [{ pid: 7171, window_id: 41, app_name: "" }], [0, 1, "unknown"]],
    ["typing into the process of a window without app identity", "type_text", { pid: 7171, text: "x" }, [{ pid: 7171, window_id: 41, app_name: "" }], [0, 1, "unknown"]],
    ["typing into a process with a named and a nameless window", "type_text", { pid: 4242, text: "x" }, [{ pid: 4242, window_id: 41, app_name: "" }], [0, 1, "unknown"]],
    ["the named window of a process that also has a nameless one", "click", { pid: 4242, window_id: 7 }, [{ pid: 4242, window_id: 41, app_name: "" }], [1, 1, "send"]],
    ["a browser window beside a nameless one", "click", { pid: 5151, window_id: 21 }, [CHROME_ROW, { pid: 7171, window_id: 41, app_name: "" }], [0, 1, "browser"]],
    ["typing into a browser's process that also has a nameless window", "type_text", { pid: 5151, text: "x" }, [CHROME_ROW, { pid: 5151, window_id: 41, app_name: "" }], [0, 1, "browser"]],
    ["a row without an integer pid", "click", { pid: 4242, window_id: 7 }, [{ pid: null, window_id: 41, app_name: "" }], [0, 1, "unknown"]],
    ["a row without an integer window id", "click", { pid: 4242, window_id: 7 }, [{ pid: 7171, window_id: "41", app_name: "Notes" }], [0, 1, "unknown"]],
  ] as [string, string, Record<string, unknown>, Record<string, unknown>[], [number, number, string]][]).map(([row, name, args, others, expect]) =>
    ({ row: `W6 ${row}`, name, args, read: JSON.stringify({ windows: [WORD_ROW, ...others] }), expect })),
  { row: "W12 launch_app Chrome", name: "launch_app", args: { name: "Google Chrome" }, expect: [0, 0, "browser"] },
  { row: "W12 launch_app with an address", name: "launch_app", args: { name: "TextEdit", urls: ["https://example.invalid/"] }, expect: [0, 0, "browser"] },
  { row: "W12 launch_app of a plain app", name: "launch_app", args: { name: "TextEdit" }, expect: [1, 0, "send"] },
  // r8 Opus High (pinned 0.73.7 launch_app text): launch_path is run by the system shell, a name that is a URL or file path goes to
  // xdg-open, and additional_arguments reach the process, so any of them can open the owner's browser at an address. A launch carries no argument.
  { row: "W12 launch_app x-www-browser", name: "launch_app", args: { name: "x-www-browser" }, expect: [0, 0, "browser"] },
  { row: "W12 launch_app sensible-browser by path", name: "launch_app", args: { launch_path: "/usr/bin/sensible-browser" }, expect: [0, 0, "browser"] },
  { row: "W12 launch_app xdg-open with an address argument", name: "launch_app", args: { name: "xdg-open", additional_arguments: ["https://example.invalid/"] }, expect: [0, 0, "unknown"] },
  { row: "W12 launch_app of a plain app with an argument", name: "launch_app", args: { name: "TextEdit", additional_arguments: ["--fixture"] }, expect: [0, 0, "unknown"] },
  { row: "W12 launch_app of a file path", name: "launch_app", args: { name: "/tmp/fixture-page.html" }, expect: [0, 0, "unknown"] },
  { row: "W12 launch_app of a shell command line", name: "launch_app", args: { launch_path: "sh -c fixture-editor" }, expect: [0, 0, "unknown"] },
  { row: "W12 launch_app of a plain app by path", name: "launch_app", args: { launch_path: "/usr/bin/fixture-editor", additional_arguments: [] }, expect: [1, 0, "send"] },
  // r8 Opus Medium (pinned 0.73.7 launch_app name: "else an unambiguous display-name substring"): a part of a browser's name, the
  // Linux Edge command and browsers missing from the closed list open or show a browser too.
  ...["microsoft-edge", "Edge", "Chrom", "irefo", "Web", "epiphany", "falkon", "konqueror", "qutebrowser", "librewolf"].map((name) =>
    ({ row: `W12 launch_app ${name}`, name: "launch_app", args: { name }, expect: [0, 0, "browser"] as [number, number, string] })),
  { row: "W12 launch_app falkon by path", name: "launch_app", args: { launch_path: "/usr/bin/falkon" }, expect: [0, 0, "browser"] },
  // r9 Opus Medium: Ubuntu's "Firefox Web Browser", Tor Browser and Mullvad Browser by any part of their name; r9 Opus Low: one row per
  // guard line (the Edge bundle alone, a window named only "Web", a browser bundle caught by its word).
  ...["Web Browser", "Tor Browser", "Mullvad Brow", "torbrowser-launcher"].map((name) =>
    ({ row: `W12 launch_app ${name}`, name: "launch_app", args: { name }, expect: [0, 0, "browser"] as [number, number, string] })),
  { row: "W12 launch_app of a plain app with Browser in its name", name: "launch_app", args: { name: "DB Browser for SQLite" }, expect: [1, 0, "send"] },
  ...[{ pid: 8181, window_id: 51, app_name: "Web", bundle_id: "org.gnome.Epiphany" }, { pid: 8282, window_id: 52, app_name: "LibreWolf" },
    { pid: 8383, window_id: 53, bundle_id: "com.microsoft.Edge" }, { pid: 8484, window_id: 54, app_name: "qutebrowser" },
    { pid: 8585, window_id: 55, app_name: "Web" }, { pid: 8686, window_id: 56, bundle_id: "org.kde.falkon" },
    { pid: 8787, window_id: 57, app_name: "Tor Browser" }, { pid: 8888, window_id: 58, bundle_id: "org.torproject.torbrowser" },
    { pid: 8989, window_id: 59, bundle_id: "net.mullvad.mullvadbrowser" }, { pid: 9090, window_id: 60, app_name: "Arc", bundle_id: "Arc.exe" },
    { pid: 9191, window_id: 61, app_name: "Web", bundle_id: "web-app" }].map((other) =>
    ({ row: `W1 click at a ${[other.app_name, other.bundle_id].filter(Boolean).join(" ")} window`, name: "click", args: { pid: other.pid, window_id: other.window_id, x: 5, y: 5 },
      read: JSON.stringify({ windows: [WORD_ROW, other] }), expect: [0, 1, "browser"] as [number, number, string] })),
  { row: "W12 launch_app of a plain app whose name is no part of a browser", name: "launch_app", args: { name: "gedit" }, expect: [1, 0, "send"] },
  // r30 (SITES.md app target validation): a process selector on an app call is checked against the server's own read.
  ...["launch_app", "kill_app"].flatMap((name) => [
    { row: `W12 ${name} of a plain app at Word's pid`, name, args: { name: "Microsoft Word", pid: 4242 }, expect: [1, 1, "send"] as [number, number, string] },
    { row: `W12 ${name} of a plain app at a pid not in the read`, name, args: { name: "Microsoft Word", pid: 9898 }, expect: [0, 1, "unknown"] as [number, number, string] },
    { row: `W12 ${name} of a plain app at a malformed pid`, name, args: { name: "Microsoft Word", pid: "4242" }, expect: [0, 0, "unknown"] as [number, number, string] }]),
  { row: "N get_screen_size", name: "get_screen_size", args: {}, expect: [1, 0, "send"] },
  // r6 Opus NOTE (pinned 0.73.7 get_window_state screenshot_out_file: "write the PNG to this file path (~ expanded)"): the driver would
  // write over any file the bot names, so a read never carries a file path; the same read without one still reaches the driver.
  { row: "W2 get_window_state of a Word window", name: "get_window_state", args: { pid: 4242, window_id: 7 }, expect: [1, 1, "send"] },
  { row: "W4 get_window_state with a file to write", name: "get_window_state", args: { pid: 4242, window_id: 7, screenshot_out_file: "~/fixture-notes.txt" }, expect: [0, 0, "unknown"] },
];
// N=1000 (design DESIGNS rule): the same verdicts when the server's read holds 1,000 windows.
const PLAIN_ROWS = Array.from({ length: 998 }, (_, i) => ({ pid: 10_000 + i, window_id: 1_000 + i, app_name: `Fixture Notes ${i}`, bundle_id: `com.example.notes${i}` }));
const READ_1000 = JSON.stringify({ windows: [...PLAIN_ROWS.slice(0, 500), CHROME_ROW, ...PLAIN_ROWS.slice(500), WORD_ROW] });
RBIND_ROWS.push(...designRbindRows(),
  { row: "N=1000 click at Chrome among 1000 windows", name: "click", args: { pid: 5151, window_id: 21, x: 5, y: 5 }, read: READ_1000, expect: [0, 1, "browser"] },
  { row: "N=1000 click at a plain window among 1000", name: "click", args: { pid: 10_700, window_id: 1_700, x: 5, y: 5 }, read: READ_1000, expect: [1, 1, "send"] },
);
const windowsFile = () => join(fixture.info.dataDir, "windows.json");
const readCount = () => { const file = join(fixture.info.dataDir, "host-calls.log.reads"); return existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean).length : 0; };
const allCards = async (threadId: string) => ((await api("GET", `/api/threads/${threadId}/messages?limit=200`)).body.messages as any[]).filter((message) => message.card);
/** Every RBIND row, W5, W5b and L7 through the turn's own host proxy. Soft, so one run reports each guarded assertion (a base run
 *  reaches W5 and L7 behind a red table). */
const rbindCheck = async (token: string, label: string, open = false) => {
  // SCREENWEB-1027: with the browser windows open to the bot, every "browser" row reaches the driver; no other row changes.
  const expected = (row: (typeof RBIND_ROWS)[number]): [number, number, string] => open && row.expect[2] === "browser" ? [1, row.expect[1], "send"] : row.expect;
  writeFileSync(windowsFile(), RBIND_READ);
  expect((await screenStep(token)).body.content[0].text).toBe("host-did-click");
  const seen: Record<string, [number, number, string]> = {};
  for (const row of RBIND_ROWS) {
    writeFileSync(windowsFile(), row.read ?? RBIND_READ);
    const [calls, read] = [hostCalls().length, readCount()];
    const answer = await hostRpc(token, { method: "tools/call", params: { name: row.name, arguments: row.args } });
    const text = JSON.stringify(answer.body);
    seen[row.row] = [hostCalls().length - calls, readCount() - read, answer.body?.isError !== true ? "send" : text.includes("could not be identified") ? "unknown" : text.includes("Murage's own window") ? "murage" : text.includes("web pages") ? "browser" : `other ${answer.status} ${text.slice(0, 120)}`];
  }
  expect.soft(seen, `${label}: R-BIND table`).toEqual(Object.fromEntries(RBIND_ROWS.map((row) => [row.row, expected(row)])));
  // W5 (fold F-H4): the bot's own lists reach the driver, and no browser or Murage row reaches the bot.
  writeFileSync(windowsFile(), RBIND_READ);
  const windows = await hostRpc(token, { method: "tools/call", params: { name: "list_windows", arguments: {} } });
  writeFileSync(windowsFile(), JSON.stringify({ apps: [{ name: "Google Chrome", bundle_id: "com.google.Chrome", pid: 5151 }, { name: "Murage", bundle_id: "com.murage.app", pid: 6161 }, { name: "Microsoft Word", bundle_id: "com.microsoft.Word", pid: 4242 }] }));
  const apps = await hostRpc(token, { method: "tools/call", params: { name: "list_apps", arguments: {} } });
  expect.soft([windows.body?.content?.[0]?.text, apps.body?.content?.[0]?.text], `${label}: W5 lists`).toEqual([JSON.stringify({ windows: open ? [WORD_ROW, CHROME_ROW] : [WORD_ROW] }),
    JSON.stringify({ apps: [...(open ? [{ name: "Google Chrome", bundle_id: "com.google.Chrome", pid: 5151 }] : []), { name: "Microsoft Word", bundle_id: "com.microsoft.Word", pid: 4242 }] })]);
  if (open) expect.soft(windows.body.content).toHaveLength(1);
  if (label === "own browser with My Chrome available") expect.soft(windows.body.content[1]?.text).toBe(
    "1 browser window left out because your own browser is working. You can't work in the omitted windows with screen tools. Use your own browser for web pages or ask the owner to switch to My Chrome or help you.");
  if (label === "My Chrome selected" || label === "extension") expect.soft(windows.body.content[1]?.text).toBe(
    "1 browser window left out because My Chrome is working. You can't work in the omitted windows with screen tools. Use My Chrome for web pages or ask the owner for help.");
  // W5b (ASTRA r23 High): a list reply in a shape the filter cannot read (no windows/apps list) is refused, never passed through.
  // A mixed reply keeps only the filtered list: a browser row under any other key never reaches the bot.
  writeFileSync(windowsFile(), JSON.stringify({ results: [CHROME_ROW, WORD_ROW] }));
  const odd = await hostRpc(token, { method: "tools/call", params: { name: "list_windows", arguments: {} } });
  writeFileSync(windowsFile(), JSON.stringify({ windows: [WORD_ROW], frontmost: CHROME_ROW }));
  const mixed = await hostRpc(token, { method: "tools/call", params: { name: "list_windows", arguments: {} } });
  // A list error whose text names a browser window is refused with the rule's words, never passed through.
  writeFileSync(windowsFile(), "ERR:cannot read window 21 Google Chrome - Inbox");
  const failed = await hostRpc(token, { method: "tools/call", params: { name: "list_windows", arguments: {} } });
  const refusedClean = (body: unknown) => [(body as { isError?: unknown })?.isError === true && JSON.stringify(body).includes("could not be identified"), JSON.stringify(body).includes("Google Chrome")];
  expect.soft({ odd: refusedClean(odd.body), mixed: mixed.body?.content?.[0]?.text, failed: refusedClean(failed.body) }, `${label}: W5b odd lists`)
    .toEqual({ odd: [true, false], mixed: JSON.stringify({ windows: [WORD_ROW] }), failed: [true, false] });
  // L7: tools/list never offers a name the rule would refuse outright.
  const listed = ((await hostRpc(token, { method: "tools/list" })).body.tools as { name: string }[]).map((tool) => tool.name);
  expect.soft(listed.includes("click") && listed.filter((name) => ["get_desktop_state", "get_accessibility_tree", "run_script", "fixture_new_tool"].includes(name)), `${label}: L7 tools/list`).toEqual([]);
  // W5c (ASTRA :25087, FABLE :25118): a successful list result with a browser row in structuredContent and in extra outer keys:
  // only the filtered windows list reaches the bot.
  writeFileSync(windowsFile(), "RAW:" + JSON.stringify({ content: [{ type: "text", text: JSON.stringify({ windows: [WORD_ROW] }) }], structuredContent: { windows: [WORD_ROW, CHROME_ROW] }, frontmost: CHROME_ROW, _meta: { title: "Google Chrome - Inbox" } }));
  const outer = await hostRpc(token, { method: "tools/call", params: { name: "list_windows", arguments: {} } });
  expect.soft({ chrome: JSON.stringify(outer.body).includes("Google Chrome"), text: outer.body?.content?.[0]?.text, structured: outer.body?.structuredContent }, `${label}: W5c outer keys`)
    .toEqual(open ? { chrome: true, text: JSON.stringify({ windows: [WORD_ROW, CHROME_ROW] }), structured: { windows: [WORD_ROW, CHROME_ROW] } }
      : { chrome: false, text: JSON.stringify({ windows: [WORD_ROW] }), structured: { windows: [WORD_ROW] } });
  expect.soft(JSON.stringify(outer.body), `${label}: W5c a title outside the list`).not.toContain("Inbox");
  rmSync(windowsFile(), { force: true });
};
// W1-W6/W12 per mode (W8: browser off, own browser, extension; My Chrome), W9 (explicit This computer is every mode here, plus No
// limits: 0 cards of any kind), W7 (a steer mid-turn; a routine turn with no owner present). makeBot sets This computer explicitly.
// Each mode first proves its browser mount (Astra r25 High): My Chrome on the owner's connected Chrome (the BF-A fake CDP Chrome), the
// extension on a connected extension (its own server, EXTENSION_INSTRUMENTATION), so the rule is witnessed with that browser in the turn.
it.each([
  { mode: "the bot's browser off", patch: { browser: false }, mount: "none", open: true },
  { mode: "My Chrome selected", patch: { useMyChrome: true }, chrome: true, cdp: true, mount: "owner's Chrome" },
  { mode: "own browser", patch: {}, mount: "own" },
  { mode: "own browser with My Chrome available", patch: { chrome: "on" }, extension: true, mount: "own" },
  { mode: "extension", patch: { useMyChrome: true, browserTransport: "extension", browserExtensionProfileId: "fixture_profile" }, chrome: true, extension: true, mount: "extension" },
  { mode: "No limits", patch: { computer: null }, task: { noLimits: true, acknowledgeNoLimits: true, acknowledgeLocalAuto: true }, mount: "own", open: true },
  { mode: "steer mid-turn", patch: {}, steer: true, mount: "own" },
  { mode: "routine turn", patch: {}, routine: true, mount: "own" },
] as { mode: string; patch: Record<string, unknown>; chrome?: boolean; cdp?: boolean; extension?: boolean; mount: string; task?: Record<string, unknown>; steer?: boolean; routine?: boolean; open?: boolean }[])("B11a R-BIND ($mode): a browser window is reached only when the screen may take over; Murage's window and one the server could not establish never", async ({ mode, open, patch, chrome, cdp, extension, mount, task, steer, routine }) => {
  const main = { fixture, headers, model };
  let cdpChrome: WebSocketServer | undefined;
  let bot: any;
  let threadId = "";
  try {
    if (extension) {
      const instrumentationSource = mount === "own" ? EXTENSION_INSTRUMENTATION.replace("browser:'chromium'", "browser:'chrome'") : EXTENSION_INSTRUMENTATION;
      fixture = await launchVerificationServer({}, undefined, { instrumentationSource, portRange: secondaryPorts });
      headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await api("GET", "/api/desktop-secret")).body.secret };
      model = (await api("GET", "/api/instances")).body.instances.find((instance: any) => instance.instanceId === "verification").models.options[0].id;
      expect((await api("PATCH", "/api/config", { features: { browser: true } })).status).toBe(200);
    }
    if (cdp) {
      cdpChrome = new WebSocketServer({ host: "127.0.0.1", port: 0 });
      await new Promise<void>((resolve) => cdpChrome!.once("listening", () => resolve()));
      cdpChrome.on("connection", (socket) => socket.on("message", (raw) => { const message = JSON.parse(String(raw)); socket.send(JSON.stringify({ id: message.id, result: { product: "Chrome/fixture" } })); }));
      mkdirSync(chromeDir(), { recursive: true });
      writeFileSync(join(chromeDir(), "DevToolsActivePort"), `${(cdpChrome.address() as { port: number }).port}\n/devtools/browser/0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0\n`);
    }
    bot = await makeBot(`Browserfix rbind ${mode}`, patch);
    threadId = bot.threadId as string;
    if (cdp) expect((await api("GET", `/api/bots/${bot.id}/browser-choice/open-chrome`)).body).toEqual({ readiness: "ready", myChrome: true });
    if (extension) {
      expect((await api("POST", `/api/bots/${bot.id}/browser-extension`, { action: "connect" })).status).toBeLessThan(300);
      expect((await api("POST", "/api/browser-extension/clients", { action: "enabled", enabled: true })).status).toBeLessThan(300);
    }
    if (task) expect((await api("PATCH", `/api/bots/${bot.id}/tasks/${bot.threadId}`, task)).status).toBe(200);
    const label = `rbind ${mode}`;
    rmSync(fixture.fixtureDumpPath, { force: true });
    if (routine) {
      const created = await api("POST", "/api/routines", { name: `Rbind ${mode}`, prompt: `__fixture_hold_authority__ ${label}`, botId: bot.id, enabled: false,
        schedule: { type: "interval", everyMinutes: 30, anchorAt: Date.now() }, timeoutMinutes: 20, permissionMode: "ask" });
      expect(created.status, JSON.stringify(created.body)).toBe(201);
      const started = await api("POST", `/api/routines/${created.body.routine.id}/run`);
      expect(started.status, JSON.stringify(started.body)).toBeLessThan(300);
      await expect.poll(async () => (threadId = ((await api("GET", "/api/routines")).body.runs as any[]).find((run) => run.id === started.body.run.id)?.threadId ?? ""), { timeout: 20_000 }).not.toBe("");
    } else expect((await api("POST", `/api/bots/${bot.id}/messages`, { threadId, text: `__fixture_hold_authority__ ${label}` })).status).toBe(202);
    await expect.poll(() => JSON.stringify(dump()?.prompt ?? ""), { timeout: 20_000 }).toContain(label);
    if (steer) {
      expect((await api("POST", `/api/bots/${bot.id}/messages`, { threadId, text: `also check the sent folder ${label}` })).status).toBe(202);
      await expect.poll(async () => ((await api("GET", `/api/threads/${threadId}/messages?limit=200`)).body.messages as any[]).some((message) => message.role === "user" && String(message.text ?? message.content ?? "").includes("also check the sent folder")), { timeout: 15_000 }).toBe(true);
      expect((await state(bot.id))?.busy, "the steer did not land in the running turn").toBe(true);
    }
    const servers = dump()?.mcpConfig?.mcpServers ?? {};
    const mounted = !servers.browser ? "none" : servers.browser.env?.MURAGE_BROWSER_TRANSPORT === "extension" ? "extension"
      : String(dump()?.systemPrompt).includes("The agent_browser tools drive the owner's own Chrome") ? "owner's Chrome" : "own";
    expect(mounted, `${mode}: the turn's browser mount`).toBe(mount);
    // No limits is in force on this turn's engine, and only there. The Claude driver never passes bypassPermissions (Rule 69b,
    // drivers/claude.ts), so the engine's mark is the turn policy the host mounts: MURAGE_NO_LIMITS on the agents server (index.ts).
    expect(servers.agents?.env?.MURAGE_NO_LIMITS === "1", `${mode}: No limits on the turn`).toBe(task !== undefined);
    const token = servers.computer?.env?.MURAGE_CONTROL_TOKEN;
    expect(token, "this computer did not mount").toBeTruthy();
    const cardsBefore = (await allCards(threadId)).length;
    await rbindCheck(token, mode, open);
    // W9: the rule raises 0 cards of any kind (a card drawn before the turn is not counted).
    expect((await allCards(threadId)).slice(cardsBefore).map((message) => message.card.tool ?? message.card.kind ?? "card"), `${mode}: a card while the rule ran`).toEqual([]);
  } finally {
    // Each step is its own try: a failing bot cleanup still closes the fake Chrome and the extension server and puts the main
    // fixture back, so a later test never runs against a closed or secondary server.
    try {
      rmSync(windowsFile(), { force: true });
      if (bot) {
        await api("POST", `/api/bots/${bot.id}/interrupt`, { threadId }).catch(() => undefined);
        await expect.poll(async () => (await state(bot.id))?.busy === true, { timeout: 15_000 }).toBe(false);
        if (chrome) expect((await api("PATCH", `/api/bots/${bot.id}`, { useMyChrome: false })).status).toBe(200);
      }
    } finally {
      try {
        if (cdpChrome) {
          rmSync(join(chromeDir(), "DevToolsActivePort"), { force: true });
          await new Promise<void>((resolve) => cdpChrome!.close(() => resolve()));
        }
      } finally {
        const secondary = fixture;
        ({ fixture, headers, model } = main);
        if (extension && secondary !== main.fixture) await secondary?.close();
      }
    }
  }
}, 180_000);

// SCREENWEB-1027 (owner, 26 Dec): computer use is the fallback when the browser cannot do it. Below No limits, while the turn's browser
// works, a Chrome window is refused in words that say when the screen may be used; the turn's first browser call that comes back with an
// error, or a browser that is not connected or was switched off, opens it in the same turn, with no card of its own. The next turn starts closed again.
// Entry points: POST /api/bots/:id/messages, then POST /api/internal/unified-browser and /api/internal/host-computer as the turn's proxies call them.
const CHROME_CLICK = { method: "tools/call", params: { name: "click", arguments: { pid: 5151, window_id: 21, x: 5, y: 5 } } };
const chromeStep = async (token: string) => {
  writeFileSync(windowsFile(), RBIND_READ);
  const target = { pid: 5151, window_id: 21 };
  const selected = await hostRpc(token, { method: "tools/call", params: { name: "bring_to_front", arguments: target } });
  const look = selected.body.isError ? undefined : await hostRpc(token, { method: "tools/call", params: { name: "get_window_state", arguments: target } });
  const before = hostCalls().length;
  const answer = await hostRpc(token, { ...CHROME_CLICK, params: { ...CHROME_CLICK.params,
    arguments: { ...CHROME_CLICK.params.arguments, screen_view: look && viewOf(look.body) } } });
  return { sent: hostCalls().length - before, text: String(answer.body?.content?.[0]?.text) };
};
const browserStep = (token: string, name = "agent_browser_snapshot") => fetch(`${fixture.info.url}/api/internal/unified-browser`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify({ method: "tools/call", params: { name, arguments: {} } }) });
it("Auto reports a hidden foreground browser window without sharing its details", async () => {
  const bot = await makeBot("Order form");
  const level = await api("PATCH", `/api/bots/${bot.id}/tasks/${bot.threadId}`, { autoApprove: true, fullAccess: false, acknowledgeLocalAuto: true });
  expect(level.body.task).toMatchObject({ autoApprove: true, fullAccess: false });
  try {
    const servers = await heldTurn(bot, "Fill in the open order form");
    expect((await browserStep(servers.browser.env.MURAGE_CONTROL_TOKEN)).status).toBe(200);
    const setupCards = await allCards(bot.threadId);
    const token = servers.computer.env.MURAGE_CONTROL_TOKEN;
    const front = { ...CHROME_ROW, active: true, title: "Order form - private.example" };
    const list = { windows: [front] };
    const notice = "1 browser window left out because your own browser is working. You can't work in the omitted windows with screen tools. Use your own browser for web pages or ask the owner for help.";
    for (const raw of [JSON.stringify(list), JSON.stringify([front]), "RAW:" + JSON.stringify({ structuredContent: list, content: [{ type: "text", text: front.title }] })]) {
      writeFileSync(windowsFile(), raw);
      const { body } = await hostRpc(token, { method: "tools/call", params: { name: "list_windows", arguments: {} } });
      expect.soft(body.content).toEqual([{ type: "text", text: raw.startsWith("[") ? "[]" : '{"windows":[]}' }, { type: "text", text: notice }]);
      expect(JSON.stringify(body)).not.toMatch(/chrome|private|order form|5151/i);
    }
    writeFileSync(windowsFile(), JSON.stringify(list));
    const before = hostCalls().length;
    for (const name of ["get_window_state", "zoom"]) {
      const { body } = await hostRpc(token, { method: "tools/call", params: { name, arguments: { pid: 5151, window_id: 21 } } });
      expect(body.isError).toBe(true);
      expect(body.content[0].text).toContain("agent_browser");
    }
    expect(hostCalls()).toHaveLength(before);
    expect(await allCards(bot.threadId)).toEqual(setupCards);
  } finally { rmSync(windowsFile(), { force: true }); await endTurn(bot); }
});

it("SCREENWEB a browser that breaks down opens browser windows to the screen for that turn only, any other error does not", async () => {
  const bot = await makeBot("Browserfix screenweb failed");
  const mode = join(fixture.info.dataDir, "native-mode.json");
  try {
    const servers = await heldTurn(bot, "screenweb failed one");
    const screen = servers.computer.env.MURAGE_CONTROL_TOKEN, browser = servers.browser.env.MURAGE_CONTROL_TOKEN;
    expect((await browserStep(browser)).status).toBe(200);
    const closed = await chromeStep(screen);
    expect(closed).toEqual({ sent: 0, text: expect.stringContaining("then the screen may take over") });
    const cards = (await allCards(bot.threadId)).length;
    // An error nobody named says nothing about the browser: closed. The engine that died does.
    writeFileSync(mode, JSON.stringify({ fail: true }));
    expect((await browserStep(browser)).ok).toBe(false);
    expect.soft((await chromeStep(screen)).sent, "an error without a name").toBe(0);
    writeFileSync(mode, JSON.stringify({ engineDown: true }));
    const down = await browserStep(browser);
    expect([down.status, ((await down.json()) as { code?: string }).code]).toEqual([409, "browser_not_running"]);
    expect(await chromeStep(screen)).toEqual({ sent: 1, text: "host-did-click" });
    rmSync(mode, { force: true });
    // A later browser step that works does not close the window the bot is now working in.
    expect((await browserStep(browser)).status).toBe(200);
    expect(await chromeStep(screen)).toEqual({ sent: 1, text: "host-did-click" });
    expect((await allCards(bot.threadId)).length, "no question of its own").toBe(cards);
    await endTurn(bot);
    const next = await heldTurn(bot, "screenweb failed two");
    expect((await chromeStep(next.computer.env.MURAGE_CONTROL_TOKEN)).sent, "the next turn starts with its browser").toBe(0);
  } finally { rmSync(mode, { force: true }); rmSync(windowsFile(), { force: true }); await endTurn(bot); }
}, 120_000);
it("SCREENWEB a step refused because the owner holds the browser does not open the screen", async () => {
  const bot = await makeBot("Browserfix screenweb held");
  try {
    const servers = await heldTurn(bot, "screenweb held");
    const browser = servers.browser.env.MURAGE_CONTROL_TOKEN;
    expect((await browserStep(browser)).status).toBe(200);
    const current = (await api("GET", `/api/bots/${bot.id}/browser`)).body;
    const taken = await api("POST", `/api/bots/${bot.id}/browser`, { action: "take", expectedRevision: current.selectionRevision, expectedKey: current.sessionKey });
    expect(taken.status, JSON.stringify(taken.body)).toBe(200);
    const refused = await browserStep(browser);
    expect([refused.status, ((await refused.json()) as { code?: string }).code]).toEqual([409, "browser_held"]);
    expect(await chromeStep(servers.computer.env.MURAGE_CONTROL_TOKEN)).toEqual({ sent: 0, text: expect.stringContaining("then the screen may take over") });
  } finally { rmSync(windowsFile(), { force: true }); await endTurn(bot); }
}, 90_000);
it("SCREENWEB My Chrome that is not connected leaves browser windows open to the screen", async () => {
  const bot = await makeBot("Browserfix screenweb unconnected", { useMyChrome: true });
  try {
    const servers = await heldTurn(bot, "screenweb unconnected");
    expect(servers.browser, "the browser stays mounted").toBeDefined();
    expect(await chromeStep(servers.computer.env.MURAGE_CONTROL_TOKEN)).toEqual({ sent: 1, text: "host-did-click" });
  } finally { rmSync(windowsFile(), { force: true }); await endTurn(bot); expect((await api("PATCH", `/api/bots/${bot.id}`, { useMyChrome: false })).status).toBe(200); }
}, 90_000);

it("SCREENWEB My Chrome that still waits for Allow leaves browser windows open to the screen", async () => {
  const readiness = join(fixture.info.dataDir, "direct-readiness");
  const bot = await makeBot("Browserfix screenweb waiting", { useMyChrome: true });
  try {
    writeFileSync(readiness, "allow_not_given");
    const screen = (await heldTurn(bot, "screenweb waiting")).computer.env.MURAGE_CONTROL_TOKEN;
    expect(await chromeStep(screen)).toEqual({ sent: 1, text: "host-did-click" });
    writeFileSync(readiness, "ready");
    expect((await chromeStep(screen)).sent, "Allow given: the browser works").toBe(0);
  } finally { rmSync(readiness, { force: true }); rmSync(windowsFile(), { force: true }); await endTurn(bot); expect((await api("PATCH", `/api/bots/${bot.id}`, { useMyChrome: false })).status).toBe(200); }
}, 90_000);
// The real proxy (user-chrome-proxy.ts) and a Chrome that shows its Allow: while the bot's first step waits for the owner, My Chrome is neither
// working nor failed, so the screen may go on; Allow makes it the turn's browser again. A Chrome the owner refused is their word: closed.
it.each([{ answer: "allows" as const }, { answer: "refuses" as const }])("SCREENWEB My Chrome counts as waiting from the first call until Chrome has answered (the owner $answer)", async ({ answer }) => {
  const readiness = join(fixture.info.dataDir, "direct-readiness"), mode = join(fixture.info.dataDir, "native-mode.json"), dial = join(fixture.info.dataDir, "step-cdp");
  const asked: { yes: () => void; no: () => void }[] = [];
  let allowed = false;
  const chrome = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await new Promise<void>((resolve) => chrome.once("listening", () => resolve()));
  chrome.on("connection", (socket) => socket.on("message", (raw) => {
    const message = JSON.parse(String(raw)), yes = () => socket.send(JSON.stringify({ id: message.id, result: { product: "Chrome/fixture" } }));
    if (message.id !== undefined) { if (allowed) yes(); else asked.push({ yes, no: () => socket.terminate() }); }
  }));
  mkdirSync(chromeDir(), { recursive: true });
  writeFileSync(join(chromeDir(), "DevToolsActivePort"), `${(chrome.address() as { port: number }).port}\n/devtools/browser/3c4d5e6f-7081-492a-8b3c-4d5e6f7a8b9c\n`);
  writeFileSync(readiness, "allow_not_given"); writeFileSync(dial, "");
  const bot = await makeBot(`Browserfix screenweb first call ${answer}`, { useMyChrome: true });
  try {
    const servers = await heldTurn(bot, `screenweb first call ${answer}`), screen = servers.computer.env.MURAGE_CONTROL_TOKEN;
    // The engine's call ends with Chrome's refusal, as the real one's does.
    if (answer === "refuses") writeFileSync(mode, JSON.stringify({ engineDown: true }));
    const step = browserStep(servers.browser.env.MURAGE_CONTROL_TOKEN);
    await expect.poll(() => asked.length, { timeout: 10_000, message: "the first step never asked Chrome" }).toBeGreaterThan(0);
    expect.soft(await chromeStep(screen), "while Chrome asks the owner").toEqual({ sent: 1, text: "host-did-click" });
    if (answer === "allows") { allowed = true; rmSync(readiness, { force: true }); asked[0]!.yes(); expect((await step).status).toBe(200); }
    else { asked[0]!.no(); const refused = await step; expect([refused.status, ((await refused.json()) as { code?: string }).code]).toEqual([409, "browser_user_chrome_allow"]); }
    expect((await chromeStep(screen)).sent, "after Chrome's answer").toBe(0);
  } finally {
    for (const socket of chrome.clients) socket.terminate();
    for (const file of [readiness, mode, dial, windowsFile(), join(chromeDir(), "DevToolsActivePort")]) rmSync(file, { force: true });
    await endTurn(bot); expect((await api("PATCH", `/api/bots/${bot.id}`, { useMyChrome: false })).status).toBe(200);
    await new Promise<void>((resolve) => chrome.close(() => resolve()));
  }
}, 90_000);
// The fake extension that also answers the page reads a step makes first (its frame, its isolated world), and whose page then cannot be inspected.
const UNREADABLE_PAGE = EXTENSION_INSTRUMENTATION.replace("result:b??{}};", "result:command.operation==='cdp'?{...b.tabs[0],result:command.params.method==='Page.getFrameTree'?{frameTree:{frame:{id:'main',loaderId:'L'}}}:command.params.method==='Page.createIsolatedWorld'?{executionContextId:7}:{exceptionDetails:{}}}:b??{}};");
// Murage for Chrome (its own server): a step that failed opens the screen for that turn, a task the owner paused does not.
it("SCREENWEB the extension: a failed step opens browser windows to the screen, the owner's Pause does not", async () => {
  const main = { fixture, headers, model };
  const secondary = await launchVerificationServer({}, undefined, { instrumentationSource: UNREADABLE_PAGE, portRange: secondaryPorts });
  let bot: any;
  try {
    fixture = secondary; headers = {};
    headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await api("GET", "/api/desktop-secret")).body.secret };
    model = (await api("GET", "/api/instances")).body.instances.find((instance: any) => instance.instanceId === "verification").models.options[0].id;
    expect((await api("PATCH", "/api/config", { features: { browser: true } })).status).toBe(200);
    bot = await makeBot("Screenweb extension", { useMyChrome: true, browserTransport: "extension", browserExtensionProfileId: "fixture_profile" });
    expect((await api("POST", `/api/bots/${bot.id}/browser-extension`, { action: "connect" })).status).toBeLessThan(300);
    const click = async (token: string) => { const answer = await fetch(`${fixture.info.url}/api/internal/unified-browser`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify({ method: "tools/call", params: { name: "agent_browser_click", arguments: { selector: "@e9" } } }) }); return { status: answer.status, body: await answer.json() as any }; };
    const first = await heldTurn(bot, "screenweb extension failed");
    expect((await chromeStep(first.computer.env.MURAGE_CONTROL_TOKEN)).sent, "the browser works").toBe(0);
    const attach = () => fetch(`${fixture.info.url}/api/internal/unified-browser`, { method: "POST", headers: { authorization: `Bearer ${first.browser.env.MURAGE_CONTROL_TOKEN}`, "content-type": "application/json" }, body: JSON.stringify({ method: "tools/call", params: { name: "agent_browser_upload", arguments: { files: ["/tmp/a.pdf"], site: "shop.example" } } }) });
    for (const _ of [1, 2]) expect((await attach()).ok, "BROWSER-1028 U3: refused").toBe(false);
    expect(await notes(bot.threadId), "BROWSER-1028 U3: said once in the chat").toEqual([{ kind: "upload", asked: [], held: [], code: "extension" }]);
    const failed = await click(first.browser.env.MURAGE_CONTROL_TOKEN);
    expect(failed, JSON.stringify(failed)).toMatchObject({ status: 409, body: { error: "The page could not be inspected." } });
    expect(await chromeStep(first.computer.env.MURAGE_CONTROL_TOKEN)).toEqual({ sent: 1, text: "host-did-click" });
    // A card of the browser that waits for the owner: this call, a second one and the owner's No all leave the screen closed, also after the failure above.
    const asking = fetch(`${fixture.info.url}/api/internal/unified-browser`, { method: "POST", headers: { authorization: `Bearer ${first.browser.env.MURAGE_CONTROL_TOKEN}`, "content-type": "application/json" }, body: JSON.stringify({ method: "tools/call", params: { name: "agent_browser_open", arguments: { url: "https://fixture.test/" } } }) });
    let card: any;
    await expect.poll(async () => { card = (await allCards(bot.threadId)).find((message) => message.card.tool === "browser_extension_action" && !message.card.answered)?.card; return !!card; }, { timeout: 10_000 }).toBe(true);
    expect.soft((await chromeStep(first.computer.env.MURAGE_CONTROL_TOKEN)).sent, "while the card waits").toBe(0);
    const meanwhile = await click(first.browser.env.MURAGE_CONTROL_TOKEN);
    expect(meanwhile).toMatchObject({ status: 409, body: { code: "browser_waiting_for_owner" } });
    expect.soft((await chromeStep(first.computer.env.MURAGE_CONTROL_TOKEN)).sent, "after a second call").toBe(0);
    expect((await api("POST", `/api/threads/${bot.threadId}/respond`, { requestHandle: card.requestHandle, action: "deny" })).status).toBe(200);
    expect((await asking).status).toBe(409);
    expect.soft((await chromeStep(first.computer.env.MURAGE_CONTROL_TOKEN)).sent, "after the owner's No").toBe(0);
    await endTurn(bot);
    const second = await heldTurn(bot, "screenweb extension paused");
    const task = (await api("GET", `/api/bots/${bot.id}/browser-extension`)).body.bindings.at(-1);
    expect((await api("POST", `/api/bots/${bot.id}/browser-extension`, { action: "pause", bindingId: task.bindingId })).status).toBe(200);
    expect((await click(second.browser.env.MURAGE_CONTROL_TOKEN)).status).toBe(409);
    expect(await chromeStep(second.computer.env.MURAGE_CONTROL_TOKEN), "paused in the turn").toEqual({ sent: 0, text: expect.stringContaining("then the screen may take over") });
    await endTurn(bot);
    const third = await heldTurn(bot, "screenweb extension still paused");
    expect((await chromeStep(third.computer.env.MURAGE_CONTROL_TOKEN)).sent, "a turn that starts paused").toBe(0);
  } finally {
    try { rmSync(windowsFile(), { force: true }); if (bot) await endTurn(bot).catch(() => undefined); }
    finally { ({ fixture, headers, model } = main); await secondary.close(); }
  }
}, 180_000);

// The panel's Share as the extension reports it (extensions/murage-browser/runtime.mjs): <data>/share-origin.txt holds the bot and the tab's site.
const SHARE_BUTTON = UNREADABLE_PAGE.replace("source:\"export async function startBrowserExtensionBroker(){const bindings=new Map();",
  "source:\"import fs from 'node:fs';import path from 'node:path';export async function startBrowserExtensionBroker(broker){const bindings=new Map(),share=path.join(process.env.MURAGE_DATA_DIR,'share-origin.txt');setInterval(()=>{let asked;try{asked=JSON.parse(fs.readFileSync(share,'utf8'));fs.unlinkSync(share)}catch{return}const b=bindings.get(asked.bindingId);broker.onMessage('fixture_profile',{version:1,type:'event',bindingId:asked.bindingId,generation:b.generation,event:'notice',data:{kind:'share_requested',tabId:9,origin:asked.origin}})},50).unref();");
// Share on a tab whose site is not allowed raises the site card outside any browser call. It is the owner at a working browser: the screen closes
// while the card waits and stays closed after the answer, until the browser breaks down again.
it("SCREENWEB the extension: Share on a site that is not allowed closes browser windows to the screen after an earlier failure", async () => {
  const main = { fixture, headers, model };
  expect(SHARE_BUTTON).not.toBe(UNREADABLE_PAGE);
  const secondary = await launchVerificationServer({}, undefined, { instrumentationSource: SHARE_BUTTON, portRange: secondaryPorts });
  const busy: any[] = [];
  try {
    fixture = secondary; headers = {};
    headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await api("GET", "/api/desktop-secret")).body.secret };
    model = (await api("GET", "/api/instances")).body.instances.find((instance: any) => instance.instanceId === "verification").models.options[0].id;
    expect((await api("PATCH", "/api/config", { features: { browser: true } })).status).toBe(200);
    const bot = await makeBot("Screenweb share", { useMyChrome: true, browserTransport: "extension", browserExtensionProfileId: "fixture_profile" });
    busy.push(bot);
    expect((await api("POST", `/api/bots/${bot.id}/browser-extension`, { action: "connect" })).status).toBeLessThan(300);
    const servers = await heldTurn(bot, "screenweb share");
    const screen = servers.computer.env.MURAGE_CONTROL_TOKEN;
    const breaks = async () => {
      const answer = await fetch(`${fixture.info.url}/api/internal/unified-browser`, { method: "POST", headers: { authorization: `Bearer ${servers.browser.env.MURAGE_CONTROL_TOKEN}`, "content-type": "application/json" }, body: JSON.stringify({ method: "tools/call", params: { name: "agent_browser_click", arguments: { selector: "@e9" } } }) });
      expect({ status: answer.status, body: await answer.json() }).toMatchObject({ status: 409, body: { error: "The page could not be inspected." } });
    };
    const share = async (origin: string) => {
      const bindingId = (await api("GET", `/api/bots/${bot.id}/browser-extension`)).body.bindings.at(-1).bindingId;
      writeFileSync(join(fixture.info.dataDir, "share-origin.txt"), JSON.stringify({ bindingId, origin }));
      let card: any;
      await expect.poll(async () => { card = (await allCards(bot.threadId)).find((message) => message.card.tool === "browser_extension_action" && !message.card.answered)?.card; return card?.title; }, { timeout: 10_000 }).toContain(new URL(origin).host);
      return async (action: string) => expect((await api("POST", `/api/threads/${bot.threadId}/respond`, { requestHandle: card.requestHandle, action })).status).toBe(200);
    };
    const OPEN = { sent: 1, text: "host-did-click" }, CLOSED = { sent: 0, text: expect.stringContaining("then the screen may take over") };

    await breaks();
    expect(await chromeStep(screen), "the browser broke down").toEqual(OPEN);
    const answer = await share("https://share-one.test");
    expect.soft(await chromeStep(screen), "while the card waits").toEqual(CLOSED);
    await breaks();
    expect.soft(await chromeStep(screen), "a failure while the card waits").toEqual(CLOSED);
    await answer("deny");
    expect.soft(await chromeStep(screen), "after the owner's No").toEqual(CLOSED);
    await breaks();
    expect(await chromeStep(screen), "the next failure").toEqual(OPEN);

    // A failure under a waiting card is not kept for later, so an answer that comes after the card's own wait finds nothing to open either.
    const second = await share("https://share-two.test");
    await breaks();
    await second("allow");
    expect.soft(await chromeStep(screen), "after the owner's Allow").toEqual(CLOSED);
    await breaks();
    expect(await chromeStep(screen), "the failure after that").toEqual(OPEN);
  } finally {
    try { rmSync(windowsFile(), { force: true }); for (const one of busy) await endTurn(one).catch(() => undefined); }
    finally { ({ fixture, headers, model } = main); await secondary.close(); }
  }
}, 180_000);

// The owner's Stop of a chat's browser work (POST .../browser-extension, the panel's Stop) wins at every level: the running turn, a hand-off and a
// routine made in that chat may not go on in the browser by the screen. The owner's next message there or Start again ends it, a bot's message does not.
const noLimitsOn = { noLimits: true, acknowledgeNoLimits: true, acknowledgeLocalAuto: true };
it.each([{ level: "Ask" }, { level: "No limits" }])("SCREENWEB the owner's Stop of a chat's browser work closes browser windows to the screen ($level)", async ({ level }) => {
  const main = { fixture, headers, model }, STOPPED = expect.stringContaining("The owner stopped browser work in this chat");
  const secondary = await launchVerificationServer({}, undefined, { instrumentationSource: EXTENSION_INSTRUMENTATION, portRange: secondaryPorts });
  const busy: any[] = [];
  try {
    fixture = secondary; headers = {};
    headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await api("GET", "/api/desktop-secret")).body.secret };
    model = (await api("GET", "/api/instances")).body.instances.find((instance: any) => instance.instanceId === "verification").models.options[0].id;
    expect((await api("PATCH", "/api/config", { features: { browser: true } })).status).toBe(200);
    const bot = await makeBot("Screenweb stop", { useMyChrome: true, browserTransport: "extension", browserExtensionProfileId: "fixture_profile" });
    const peer = await makeBot("Screenweb stop peer", { browser: false }), other = await makeBot("Screenweb stop other", { browser: false });
    busy.push(bot, peer, other);
    expect((await api("POST", `/api/bots/${bot.id}/browser-extension`, { action: "connect" })).status).toBeLessThan(300);
    const setLevel = async (one: any) => { if (level === "No limits") expect((await api("PATCH", `/api/bots/${one.id}/tasks/${one.threadId}`, noLimitsOn)).status).toBe(200); };
    // The routine is made in the chat at No limits (no card of its own); its runs take the bot's level at that time.
    expect((await api("PATCH", `/api/bots/${bot.id}/tasks/${bot.threadId}`, noLimitsOn)).status).toBe(200);
    const making = await heldTurn(bot, "screenweb stop making");
    const made = await fetch(`${fixture.info.url}/api/internal/routine-requests`, { method: "POST", headers: { authorization: `Bearer ${making.agents.env.MURAGE_COMMS_TOKEN}`, "content-type": "application/json" },
      body: JSON.stringify({ fromBotId: bot.id, fromThreadId: bot.threadId, action: "create", routine: { name: "Screenweb stop routine", instructions: "__fixture_hold_authority__ screenweb stop routine", schedule: { type: "interval", everyMinutes: 60 } } }) });
    const routine = await made.json() as any;
    expect(made.status, JSON.stringify(routine)).toBe(201);
    await endTurn(bot);
    if (level === "Ask") expect((await api("PATCH", `/api/bots/${bot.id}/tasks/${bot.threadId}`, { noLimits: false })).status).toBe(200);
    await setLevel(peer); await setLevel(other);
    const press = async (action: string) => {
      const task = (await api("GET", `/api/bots/${bot.id}/browser-extension`)).body.bindings.filter((item: any) => item.threadId === bot.threadId).at(-1);
      const done = await api("POST", `/api/bots/${bot.id}/browser-extension`, { action, bindingId: task.bindingId });
      expect(done.status, JSON.stringify(done.body)).toBe(200);
    };
    const handedTo = async (from: any, token: string, to: any, label: string) => {
      rmSync(fixture.fixtureDumpPath, { force: true });
      void fetch(`${fixture.info.url}/api/internal/ask-bot`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ fromBotId: from.id, fromThreadId: from.threadId, toBotId: to.id, message: `__fixture_hold_authority__ ${label}`, depth: 0 }) }).catch(() => undefined);
      await expect.poll(() => JSON.stringify(dump()?.prompt ?? ""), { timeout: 20_000 }).toContain(label);
      return dump()?.mcpConfig?.mcpServers ?? {};
    };

    const running = await heldTurn(bot, "screenweb stop running");
    const screen = running.computer.env.MURAGE_CONTROL_TOKEN;
    expect((await chromeStep(screen)).sent, "before the Stop").toBe(level === "No limits" ? 1 : 0);
    await press("stop");
    expect.soft(await chromeStep(screen), "the running turn").toEqual({ sent: 0, text: STOPPED });
    writeFileSync(windowsFile(), RBIND_READ);
    expect.soft(JSON.stringify((await hostRpc(screen, { method: "tools/call", params: { name: "list_windows", arguments: {} } })).body), "its lists").not.toContain("Google Chrome");
    const opened = await hostRpc(screen, { method: "tools/call", params: { name: "launch_app", arguments: { name: "Google Chrome" } } });
    expect.soft(opened.body.content[0].text, "a browser launch").toEqual(STOPPED);
    expect.soft((await screenStep(screen)).body.content[0].text, "another app").toBe("host-did-click");
    const handed = await handedTo(bot, running.agents.env.MURAGE_COMMS_TOKEN, peer, "screenweb stop handed");
    expect.soft(await chromeStep(handed.computer.env.MURAGE_CONTROL_TOKEN), "a hand-off").toEqual({ sent: 0, text: STOPPED });
    await endTurn(peer); await endTurn(bot);

    rmSync(fixture.fixtureDumpPath, { force: true });
    const started = await api("POST", `/api/routines/${routine.resultId}/run`, {});
    expect(started.status, JSON.stringify(started.body)).toBeLessThan(300);
    await expect.poll(() => JSON.stringify(dump()?.prompt ?? ""), { timeout: 20_000 }).toContain("screenweb stop routine");
    const run = (await api("GET", "/api/routines")).body.runs.find((item: any) => item.id === started.body.run.id);
    expect.soft(await chromeStep(dump()?.mcpConfig?.mcpServers?.computer?.env?.MURAGE_CONTROL_TOKEN), "a routine").toEqual({ sent: 0, text: STOPPED });
    await api("POST", `/api/bots/${bot.id}/interrupt`, { threadId: run.threadId });
    await endTurn(bot);

    const asking = await heldTurn(other, "screenweb stop other");
    const asked = await handedTo(other, asking.agents.env.MURAGE_COMMS_TOKEN, bot, "screenweb stop asked by a bot");
    expect.soft(await chromeStep(asked.computer.env.MURAGE_CONTROL_TOKEN), "a bot's message does not end the Stop").toEqual({ sent: 0, text: STOPPED });
    await endTurn(bot); await endTurn(other);

    const written = await heldTurn(bot, "screenweb stop the owner writes");
    const after = written.computer.env.MURAGE_CONTROL_TOKEN;
    expect.soft(await chromeStep(after), "the owner's next message ends it, with the browser still stopped").toEqual({ sent: 1, text: "host-did-click" });
    await press("stop");
    expect.soft(await chromeStep(after), "stopped again").toEqual({ sent: 0, text: STOPPED });
    await press("start");
    expect.soft((await chromeStep(after)).text, "Start again ends it").not.toContain("The owner stopped browser work in this chat");

    await press("stop");
    await endTurn(bot);
    // The Stop is the chat's: the owner's other switches and a new browser task that is not Start again leave it standing.
    for (const [what, patch] of [["its browser mode changed", { useMyChrome: false }], ["Can use your browser off", { chrome: "off" }], ["and on again", { chrome: "on" }], ["its own browser off", { browser: false }], ["and on again", { browser: true }]] as [string, Record<string, unknown>][]) {
      const changed = await api("PATCH", `/api/bots/${bot.id}`, patch);
      expect(changed.status, `${what} ${JSON.stringify(changed.body)}`).toBe(200);
      const from = await heldTurn(other, `screenweb stop after ${what}`);
      const later = await handedTo(other, from.agents.env.MURAGE_COMMS_TOKEN, bot, `screenweb stop then ${what}`);
      expect.soft(await chromeStep(later.computer.env.MURAGE_CONTROL_TOKEN), what).toEqual({ sent: 0, text: STOPPED });
      await endTurn(bot); await endTurn(other);
    }
    const again = await heldTurn(bot, "screenweb stop the owner writes again");
    expect.soft((await chromeStep(again.computer.env.MURAGE_CONTROL_TOKEN)).text, "the owner's next message ends that one too").not.toContain("The owner stopped browser work in this chat");
  } finally {
    try { rmSync(windowsFile(), { force: true }); for (const one of busy) await endTurn(one).catch(() => undefined); }
    finally { ({ fixture, headers, model } = main); await secondary.close(); }
  }
}, 180_000);

// A stored "Never" for the screen holds at No limits: nothing reaches the driver and no card is raised.
it("SCREENWEB a stored Never for the screen holds at No limits", async () => {
  const bot = await makeBot("Browserfix screenweb never", { computer: null });
  try {
    expect((await api("PATCH", `/api/bots/${bot.id}/tasks/${bot.threadId}`, noLimitsOn)).status).toBe(200);
    const servers = await heldTurn(bot, "screenweb never");
    const screen = servers.computer.env.MURAGE_CONTROL_TOKEN;
    expect((await chromeStep(screen)).sent, "open before the No").toBe(1);
    expect((await api("PATCH", `/api/bots/${bot.id}`, { hostComputerConsent: "declined" })).status).toBe(200);
    const cards = (await allCards(bot.threadId)).length;
    expect((await chromeStep(screen)).sent).toBe(0);
    expect((await allCards(bot.threadId)).length).toBe(cards);
  } finally { rmSync(windowsFile(), { force: true }); await endTurn(bot); }
}, 90_000);

// DESIGN browser-1028 1.5 (E2, E3, U3): what the chat says when the screen takes over a page, when the screen is set to Never, and when the
// extension is asked to attach a file. One line from Murage since the owner's last message; none beside a refusal.
const notes = async (threadId: string) => ((await api("GET", `/api/threads/${threadId}/messages?limit=200`)).body.messages as any[]).map((row) => readBrowserNote(row)).filter(Boolean);
it("BROWSER-1028 E2 the screen on a browser window is said once in a turn, never beside a refusal or for another app's window", async () => {
  const bot = await makeBot("Browser note screen"), mode = join(fixture.info.dataDir, "native-mode.json");
  try {
    const first = await heldTurn(bot, "browser note one"), screen = first.computer.env.MURAGE_CONTROL_TOKEN;
    expect((await chromeStep(screen)).sent, "setup: closed while the browser works").toBe(0);
    expect((await screenStep(screen, { ...WORD_WINDOW, x: 5, y: 5 })).body.content[0].text, "setup: another app's window is open").toBe("host-did-click");
    expect(await notes(bot.threadId)).toEqual([]);
    writeFileSync(mode, JSON.stringify({ engineDown: true }));
    expect((await browserStep(first.browser.env.MURAGE_CONTROL_TOKEN)).ok).toBe(false);
    for (const _ of [1, 2]) expect((await chromeStep(screen)).sent).toBe(1);
    expect(await notes(bot.threadId)).toEqual([{ kind: "screen" }]);
    await endTurn(bot);
    const next = await heldTurn(bot, "browser note two");
    expect((await browserStep(next.browser.env.MURAGE_CONTROL_TOKEN)).ok).toBe(false);
    expect((await chromeStep(next.computer.env.MURAGE_CONTROL_TOKEN)).sent).toBe(1);
    expect(await notes(bot.threadId), "the next turn says it again").toEqual([{ kind: "screen" }, { kind: "screen" }]);
  } finally { rmSync(mode, { force: true }); rmSync(windowsFile(), { force: true }); await endTurn(bot); }
}, 120_000);
it("BROWSER-1028 E3 the screen set to Never, at No limits too: one line, nothing on the screen, and the next turn has the sentence", async () => {
  const bot = await makeBot("Browser note never", { computer: null }), sentence = "This step needs your screen, and you set that to Never for me.";
  try {
    expect((await api("PATCH", `/api/bots/${bot.id}/tasks/${bot.threadId}`, noLimitsOn)).status).toBe(200);
    const servers = await heldTurn(bot, "browser note never"), screen = servers.computer.env.MURAGE_CONTROL_TOKEN;
    expect(JSON.stringify(dump())).not.toContain(sentence);
    expect((await api("PATCH", `/api/bots/${bot.id}`, { hostComputerConsent: "declined" })).status).toBe(200);
    for (const _ of [1, 2]) expect((await chromeStep(screen)).sent).toBe(0);
    expect(await notes(bot.threadId)).toEqual([{ kind: "screen_never" }]);
    await endTurn(bot);
    await heldTurn(bot, "browser note never again");
    expect(JSON.stringify(dump())).toContain(sentence);
    expect((await state(bot.id)).hostComputerConsent, "nothing was written").toBe("declined");
  } finally { rmSync(windowsFile(), { force: true }); await endTurn(bot); }
}, 90_000);

// W11: an Auto bot never asked whose first screen call is at a Chrome window: exactly one card, nothing reaches the driver (not even
// the server's read) before the Yes, and the call is refused after it (0 bot dispatches).
it("B11a W11 an Auto bot never asked: a first screen call at a Chrome window gets one card, 0 driver calls before the Yes, and is refused after it", async () => {
  const bot = await makeBot("Browserfix rbind w11", { computer: null });
  const [before, readsBefore] = [hostCalls().length, readCount()];
  try {
    expect((await state(bot.id)).hostComputerConsent ?? "ask").toBe("ask");
    const servers = await heldTurn(bot, "rbind w11 auto");
    expect(servers.computer, "Auto did not mount this computer").toBeDefined();
    writeFileSync(windowsFile(), RBIND_READ);
    let answer: any;
    void hostRpc(servers.computer.env.MURAGE_CONTROL_TOKEN, { method: "tools/call", params: { name: "click", arguments: { pid: 5151, window_id: 21, x: 5, y: 5 } } }).then((reply) => { answer = reply; }, () => { answer = null; });
    await expect.poll(async () => (await consentCards(bot.threadId)).length, { timeout: 15_000 }).toBe(1);
    expect([answer, hostCalls().length - before, readCount() - readsBefore], "W11 before the Yes").toEqual([undefined, 0, 0]);
    const [card] = await consentCards(bot.threadId);
    expect((await api("POST", `/api/threads/${bot.threadId}/respond`, { requestHandle: card.card.requestHandle, action: "allow" })).status).toBe(200);
    await expect.poll(() => answer !== undefined, { timeout: 10_000 }).toBe(true);
    expect({ refused: answer?.body?.isError === true && JSON.stringify(answer.body).includes("web pages"), calls: hostCalls().slice(before), cards: (await consentCards(bot.threadId)).length }, "W11 after the Yes")
      .toEqual({ refused: true, calls: [], cards: 1 });
  } finally { rmSync(windowsFile(), { force: true }); await endTurn(bot); }
}, 90_000);

// W10 (fold F-H3): after a restart (stored "allowed" with its marker) and after the upgrade of a 1.0.25 data dir holding "allowed"
// (no marker), the rule holds; the rule adds no card and leaves the stored value alone. The upgrade's own migration (Windows and
// Linux: "allowed" -> "ask", one card; macOS kept) is not this rule. W10-mac runs only on a Mac (darwin branch below).
it("B11a W10 after a restart and after an upgrade of a 1.0.25 data dir holding 'allowed', the rule holds and adds no card", async () => {
  const kept = await makeBot("Browserfix rbind w10 kept", { computer: null });
  const legacy = await makeBot("Browserfix rbind w10 legacy", { computer: null });
  for (const bot of [kept, legacy]) expect((await api("PATCH", `/api/bots/${bot.id}`, { hostComputerConsent: "allowed" })).status).toBe(200);
  await fixture.stop();
  const botsFile = join(fixture.info.dataDir, "bots.json");
  const roster = JSON.parse(readFileSync(botsFile, "utf8")) as Record<string, unknown>[];
  for (const record of roster) {
    if (record.id === kept.id) record.hostConsentMigrated = true;
    if (record.id === legacy.id) { delete record.hostConsentMigrated; record.hostComputerConsent = "allowed"; }
  }
  writeFileSync(botsFile, JSON.stringify(roster));
  await fixture.restart();
  const proof = await api("GET", "/api/desktop-secret");
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.body.secret };
  const migrates = process.platform !== "darwin";
  expect([(await state(kept.id)).hostComputerConsent, (await state(legacy.id)).hostComputerConsent], "W10 setup: values after the upgrade").toEqual(["allowed", migrates ? "ask" : "allowed"]);
  for (const [bot, asked] of [[kept, false], [legacy, migrates]] as [any, boolean][]) {
    const [before, readsBefore] = [hostCalls().length, readCount()];
    try {
      const servers = await heldTurn(bot, `rbind w10 ${bot.name}`);
      expect(servers.computer, "Auto did not mount this computer").toBeDefined();
      const token = servers.computer.env.MURAGE_CONTROL_TOKEN;
      if (asked) {
        const first = await settledStep(bot.threadId, token);
        expect([(await consentCards(bot.threadId)).length, hostCalls().slice(before), readCount() - readsBefore], "W10 the migrated bot's one card, before any call or read").toEqual([1, [], 0]);
        const [card] = await consentCards(bot.threadId);
        expect((await api("POST", `/api/threads/${bot.threadId}/respond`, { requestHandle: card.card.requestHandle, action: "allow" })).status).toBe(200);
        await expect.poll(() => JSON.stringify(first()?.body ?? ""), { timeout: 10_000 }).toContain("host-did-click");
      }
      await rbindCheck(token, `W10 ${bot.name}`);
      expect((await consentCards(bot.threadId)).length, `W10 ${bot.name}: cards`).toBe(asked ? 1 : 0);
    } finally { await endTurn(bot); }
  }
  expect((await state(kept.id)).hostComputerConsent, "W10 the kept value changed").toBe("allowed");
  // The value on disk after the calls: the rule never rewrites a stored answer (the legacy bot holds the owner's Yes).
  const onDisk = Object.fromEntries((JSON.parse(readFileSync(join(fixture.info.dataDir, "bots.json"), "utf8")) as Record<string, unknown>[])
    .filter((record) => record.id === kept.id || record.id === legacy.id).map((record) => [record.id === kept.id ? "kept" : "legacy", record.id === kept.id ? [record.hostComputerConsent, record.hostConsentMigrated] : [record.hostComputerConsent]]));
  expect(onDisk, "W10 the value on disk").toEqual({ kept: ["allowed", true], legacy: ["allowed"] });
}, 180_000);

/** Design fixture rule (_small/DESIGN-SCREENBIND-1026.md :54): one row per driver tool name (SITES.md classes T, P, A, N, X) at a
 *  browser window/pid and at a plain one, and window lists of 10 and 1000 rows holding 1 and 10 browser rows (Murage is W1's own row). Names are written out here, not read from the rule. */
function designRbindRows(): typeof RBIND_ROWS {
  const window = ["click", "double_click", "right_click", "drag", "scroll", "set_value", "invoke_menu", "get_window_state", "zoom", "bring_to_front", "set_window_frame"];
  const pid = ["type_text", "press_key", "hotkey", "kill_app"];
  const free = ["start_session", "end_session", "get_session", "list_sessions", "check_permissions", "get_screen_size", "get_cursor_position", "move_cursor", "health_report", "set_agent_cursor_enabled", "set_agent_cursor_motion", "get_agent_cursor_state", "set_agent_cursor_theme", "set_agent_cursor_badge"];
  // FABLE :34289 / MAIN :34305: get_accessibility_tree takes no window or pid at the pinned driver (0.73.7 input schema: session only)
  // and answers for the whole desktop, so it is X like get_desktop_state, even when the call names a plain window.
  const never = ["get_desktop_state", "get_accessibility_tree", "parse_visual_regions", "verify_state", "mouse_button_down", "mouse_button_up", "mouse_drag", "parallel_mouse_drag",
    "clipboard_read", "clipboard_write", "start_recording", "stop_recording", "get_recording_state", "replay_trajectory", "install_ffmpeg", "run_steps", "run_script"];
  const browsers = ["Google Chrome", "Microsoft Edge", "Firefox", "Safari", "Brave Browser", "Vivaldi", "Opera", "Chromium", "Arc", "Google Chrome Canary"]
    .map((app_name, i) => ({ pid: 20_000 + i, window_id: 2_000 + i, app_name }));
  const plain = (n: number) => Array.from({ length: n }, (_, i) => ({ pid: 30_000 + i, window_id: 3_000 + i, app_name: `Fixture Sheet ${i}` }));
  const rows: typeof RBIND_ROWS = [
    ...window.flatMap((name) => [
      { row: `T ${name} at a Chrome window`, name, args: { pid: 5151, window_id: 21 }, expect: [0, 1, "browser"] as [number, number, string] },
      { row: `T ${name} at a Word window`, name, args: { pid: 4242, window_id: 7 }, expect: [1, 1, "send"] as [number, number, string] }]),
    ...pid.flatMap((name) => [
      { row: `P ${name} at Chrome's pid`, name, args: { pid: 5151 }, expect: [0, 1, "browser"] as [number, number, string] },
      { row: `P ${name} at Word's pid`, name, args: { pid: 4242 }, expect: [1, 1, "send"] as [number, number, string] }]),
    ...free.map((name) => ({ row: `N ${name}`, name, args: {}, expect: [1, 0, "send"] as [number, number, string] })),
    // X (fold F-C1): never sent, with or without a window id, and with no browser open.
    ...never.map((name) => ({ row: `X ${name}`, name, args: { pid: 4242, window_id: 7 }, read: JSON.stringify({ windows: [WORD_ROW] }), expect: [0, 0, "unknown"] as [number, number, string] })),
    { row: "F-C1 get_desktop_state with no browser open", name: "get_desktop_state", args: {}, read: JSON.stringify({ windows: [WORD_ROW] }), expect: [0, 0, "unknown"] },
    // TG (r4 Opus NOTE, pinned 0.73.7 schema): these tools also take a per-call `target` (a window by pid and window_id, or the desktop)
    // and `scope: "desktop"`; a call naming the Word window must not reach a browser, Murage or the whole desktop through either.
    ...["click", "drag", "scroll", "type_text", "press_key", "hotkey"].flatMap((name) => {
      const at = pid.includes(name) ? { pid: 4242 } : { pid: 4242, window_id: 7 };
      return [
        { row: `TG ${name} at Word, target a Chrome window`, name, args: { ...at, target: { kind: "window", pid: 5151, window_id: 21 } }, expect: [0, 1, "unknown"] as [number, number, string] },
        { row: `TG ${name} at Word, target Murage's window`, name, args: { ...at, target: { kind: "window", pid: 6161, window_id: 31 } }, expect: [0, 1, "unknown"] as [number, number, string] },
        { row: `TG ${name} at Word, target the desktop`, name, args: { ...at, target: { kind: "desktop", display_id: "primary" } }, expect: [0, 0, "unknown"] as [number, number, string] },
        { row: `TG ${name} at Word, scope desktop`, name, args: { ...at, scope: "desktop" }, expect: [0, 0, "unknown"] as [number, number, string] },
        // r5 Opus Medium: the pinned schema says coordinate_frame "desktop" with pid/window_id means the same as scope "desktop".
        { row: `TG ${name} at Word, coordinate_frame desktop`, name, args: { ...at, x: 5, y: 5, coordinate_frame: "desktop" }, expect: [0, 0, "unknown"] as [number, number, string] },
        // r6 Opus NOTE: an explicit coordinate_frame "window" on the checked window still goes through.
        { row: `TG ${name} at Word, coordinate_frame window`, name, args: { ...at, x: 5, y: 5, coordinate_frame: "window" }, expect: [1, 1, "send"] as [number, number, string] },
        // r5 Opus Medium: a target with Word's window id but Chrome's pid is not Word's window.
        { row: `TG ${name} at Word, target Word's window id with Chrome's pid`, name, args: { ...at, target: { kind: "window", pid: 5151, window_id: 7 } }, expect: [0, 1, "unknown"] as [number, number, string] },
        { row: `TG ${name} at Word, target the same Word window`, name, args: { ...at, scope: "window", target: { kind: "window", pid: 4242, window_id: 7 } }, expect: [1, 1, "send"] as [number, number, string] }];
    }),
    { row: "TG type_text at Word's pid with Chrome's window id", name: "type_text", args: { pid: 4242, window_id: 21, text: "x" }, expect: [0, 1, "unknown"] },
    { row: "TG press_key at Word's pid with Word's window id", name: "press_key", args: { pid: 4242, window_id: 7, key: "a" }, expect: [1, 1, "send"] },
    { row: "TG move_cursor with a target at a Chrome window", name: "move_cursor", args: { x: 5, y: 5, target: { kind: "window", pid: 5151, window_id: 21 } }, expect: [0, 0, "unknown"] },
    // FABLE 84402d707f NOTE: scope "desktop" moves the real OS pointer (0.73.7 schema), so it could hover over a browser window.
    { row: "TG move_cursor with scope desktop", name: "move_cursor", args: { x: 5, y: 5, scope: "desktop" }, expect: [0, 0, "unknown"] },
    { row: "TG move_cursor with scope window", name: "move_cursor", args: { x: 5, y: 5, scope: "window" }, expect: [1, 0, "send"] },
    // r7 Opus NOTE: start_session takes capture_scope, a deprecated session-wide policy (0.73.7 schema: "New callers select window or
    // desktop modality on each action instead of storing it on the session"); only "window" may be stored, so a later call on the
    // checked window is never read in desktop pixels.
    { row: "TG start_session with capture_scope desktop", name: "start_session", args: { capture_scope: "desktop" }, expect: [0, 0, "unknown"] },
    { row: "TG start_session with capture_scope auto", name: "start_session", args: { capture_scope: "auto" }, expect: [0, 0, "unknown"] },
    { row: "TG start_session with capture_scope window", name: "start_session", args: { capture_scope: "window" }, expect: [1, 0, "send"] },
  ];
  for (const [total, open] of [[10, 1], [10, 10], [1000, 1], [1000, 10]]) {
    const read = JSON.stringify({ windows: [...browsers.slice(0, open), ...plain(total - open)] });
    for (const row of browsers.slice(0, open)) rows.push({ row: `N=${total}/${open} click at ${row.app_name}`, name: "click", args: { pid: row.pid, window_id: row.window_id }, read, expect: [0, 1, "browser"] });
    if (total > open) rows.push({ row: `N=${total}/${open} click at a plain window`, name: "click", args: { pid: 30_000 + total - open - 1, window_id: 3_000 + total - open - 1 }, read, expect: [1, 1, "send"] });
  }
  return rows;
}

const refusedClick = async (token: string) => {
  const answer = await hostRpc(token, { method: "tools/call", params: { name: "click", arguments: WORD_WINDOW } });
  expect(answer.body).toMatchObject({ isError: true, content: [{ text: expect.stringContaining("Host computer access is off") }] });
};
const screenActions = ["bring_to_front", "get_window_state", "click"];
async function screenStep(token: string, target: typeof WORD_WINDOW & { x?: number; y?: number } = WORD_WINDOW) {
  const selected = await hostRpc(token, { method: "tools/call", params: { name: "bring_to_front", arguments: WORD_WINDOW } });
  if (selected.body.isError || selected.status !== 200) return selected;
  const look = await hostRpc(token, { method: "tools/call", params: { name: "get_window_state", arguments: WORD_WINDOW } });
  return hostRpc(token, { method: "tools/call", params: { name: "click", arguments: { ...target, screen_view: viewOf(look.body) } } });
}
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
    expect(hostCalls().slice(before)).toEqual([...screenActions, ...screenActions]);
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
    expect(hostCalls().slice(before)).toEqual([...screenActions, ...screenActions, ...screenActions]);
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
    expect(hostCalls().slice(before)).toEqual(screenActions);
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
    expect(hostCalls().slice(before)).toEqual(screenActions);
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
    await refusedClick(token);
    expect((await consentCards(bot.threadId)).length, "B09-D4 No limits raised a card after Declined").toBe(0);
    await expect.poll(() => refused()?.body?.isError, { timeout: 10_000 }).toBe(true);
    expect(hostCalls().slice(before), "B09-D4 the screen was reached after Declined").toEqual([...screenActions, ...screenActions]);
  } finally { await endTurn(bot); }
}, 90_000);

it("B11ds Never closes an open Auto card and revokes a later remembered Yes across restart", async () => {
  const bot = await makeBot("Screen choice", { computer: null });
  const choose = async (hostComputerConsent: "declined" | "ask") => {
    expect((await api("PATCH", `/api/bots/${bot.id}`, { hostComputerConsent })).status).toBe(200);
  };
  const yes = (card: any) => api("POST", `/api/threads/${bot.threadId}/respond`, { requestHandle: card.card.requestHandle, action: "allow" });
  const before = hostCalls().length;
  try {
    const token = (await heldTurn(bot, "screen choice")).computer.env.MURAGE_CONTROL_TOKEN;
    const first = await settledStep(bot.threadId, token);
    const [old] = await consentCards(bot.threadId);
    expect(old?.card.requestHandle).toBeTruthy();
    await choose("declined");
    const late = await yes(old);
    await expect.poll(() => first()).toBeDefined();
    expect({
      saved: (await state(bot.id)).hostComputerConsent,
      late: late.status,
      denied: first().body.isError,
      message: first().body.content[0].text,
      calls: hostCalls().slice(before),
    }, "B11ds stale answer after Never").toEqual({
      saved: "declined", late: 409, denied: true, message: expect.stringContaining("Host computer access is off"), calls: [],
    });

    await choose("ask");
    const fresh = await settledStep(bot.threadId, token, 1);
    const cards = await consentCards(bot.threadId);
    expect(cards).toHaveLength(2);
    expect((await yes(cards.find(card => card.id !== old.id))).status).toBe(200);
    await expect.poll(() => JSON.stringify(fresh()?.body)).toContain("host-did-click");
    expect((await state(bot.id)).hostComputerConsent).toBe("allowed");
    await choose("declined");
    expect((await screenStep(token)).body.isError).toBe(true);
    await refusedClick(token);
    expect(hostCalls().slice(before)).toEqual(screenActions);
  } finally { await endTurn(bot); }
  await fixture.restart();
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await api("GET", "/api/desktop-secret")).body.secret };
  expect((await state(bot.id)).hostComputerConsent).toBe("declined");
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

// H02b: the same words when Murage cannot prepare its own browser (Windows: its files or their permissions need repair). The bot was
// told that its next call starts the browser, so it tried for ever. The owner still reads the repair itself.
it("H02b a browser Murage cannot prepare is said as 'could not start' to the bot, never 'your next call starts it'", async () => {
  const marks = ["real-relay", "sandbox-refuses"].map((name) => join(fixture.info.dataDir, name));
  for (const mark of marks) writeFileSync(mark, "1");
  try {
    await fixture.restart();
    headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await api("GET", "/api/desktop-secret")).body.secret };
    const bot = await makeBot("Browserfix prepare fails", { computer: "off" });
    try {
      rmSync(fixture.fixtureDumpPath, { force: true });
      expect((await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "__fixture_hold_authority__ open the news h02b" })).status).toBe(202);
      await expect.poll(() => JSON.stringify(dump()?.prompt ?? ""), { timeout: 20_000 }).toContain("open the news h02b");
      const browser = dump()?.mcpConfig?.mcpServers?.browser;
      expect(browser, "no browser mounted for the bot's own browser").toBeDefined();
      const answer = await (await fetch(`${fixture.info.url}/api/internal/unified-browser`, { method: "POST", headers: { authorization: `Bearer ${browser.env.MURAGE_CONTROL_TOKEN}`, "content-type": "application/json" }, body: JSON.stringify({ method: "tools/list" }) })).json() as { code?: string };
      expect(answer.code, JSON.stringify(answer)).toBe("browser_not_started");
    } finally { await api("POST", `/api/bots/${bot.id}/interrupt`, { threadId: bot.threadId }).catch(() => undefined); }
  } finally { for (const mark of marks) rmSync(mark, { force: true }); }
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

it("FRONTWINDOWBAR lists a normal current Chrome window first and explains a bar-only focus", async () => {
  const bot = await makeBot("Window selection");
  expect((await api("PATCH", `/api/bots/${bot.id}/tasks/${bot.threadId}`, noLimitsOn)).status).toBe(200);
  try {
    const token = (await heldTurn(bot, "window selection")).computer.env.MURAGE_CONTROL_TOKEN;
    const call = async (name: string, args = {}) => (await hostRpc(token, { method: "tools/call", params: { name, arguments: args } })).body;
    const page = { ...CHROME_ROW, kind: "normal", layer: 0, is_on_screen: true, on_current_space: true, width: 900, height: 600 };
    const bar = { ...page, window_id: 22, height: 22, width: 387 };
    const windows = [bar, { ...page, window_id: 23, layer: 2 }, { ...page, window_id: 24, is_on_screen: false },
      { ...page, window_id: 25, kind: "panel" }, { ...page, window_id: 26, on_current_space: false },
      { ...page, window_id: 27, minimized: true }, { ...page, window_id: 28, title: "Murage" }, page];
    writeFileSync(windowsFile(), JSON.stringify({ windows, apps: [{ name: page.app_name, windows }] }));
    const listed = JSON.parse((await call("list_windows")).content[0].text);
    const apps = JSON.parse((await call("list_apps")).content[0].text);
    expect.soft([listed.windows[0], apps.apps[0].windows[0]]).toEqual([page, page]);
    const focus = (window_id: number) => call("bring_to_front", { pid: page.pid, window_id });
    expect((await focus(listed.windows[0].window_id)).content[0].text).toBe("host-did-bring_to_front");
    writeFileSync(windowsFile(), JSON.stringify({ windows: [bar] }));
    const before = hostCalls().length;
    const reply = await focus(bar.window_id);
    expect.soft(reply.content[0].text).toMatch(/too small.*open|too small.*enlarge/i);
    expect([reply.isError, hostCalls().length - before]).toEqual([true, 0]);
  } finally { await endTurn(bot); }
});
