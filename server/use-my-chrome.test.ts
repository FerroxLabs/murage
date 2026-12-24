import { readBrowserFailure } from "../shared/browser-choice-eligibility.ts";
import { confirmedBrowserFields } from "./testing/browser-choice.ts";
// "Use my Chrome": a per-bot opt-in that attaches ONE bot's browser to the
// owner's already-running Google Chrome instead of its own isolated profile.
//
// Boots the real harness (scripts/control-murage.ts) against a throwaway home
// with a fake agent-browser binary and a stubbed native relay that records the
// launch environment each session was created with. The owner's Chrome is
// played by a fake DevToolsActivePort file under the fixture's own HOME, so
// nothing here reaches a real browser.
//
// HEADLESS ONLY. Nothing opens a window, captures a screen, or touches the
// owner's ~/.murage; the fixture's port is pinned clear of the live app's 8799.
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import WebSocket, { WebSocketServer } from "ws";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { browserSessionId } from "./browser-engine.ts";
import { BROWSER_CHECKED_REASON, BROWSER_UNAVAILABLE_PREFIX, USER_CHROME_ALLOW_REASON } from "../shared/browser-unavailable.ts";
import { USER_CHROME_SETUP_MESSAGE } from "./user-chrome.ts";
// The warm engine carries per-turn tokens in a credential file; put them back inline as a proxy reads them.
import { withTurnSecrets } from "./testing/fixture-dump.ts";

const instrumentation = `
const fs = await import('node:fs');
const path = await import('node:path');
const { registerHooks } = await import('node:module');
process.env.MURAGE_USER_DATA = process.env.MURAGE_DATA_DIR;
const dataDir = fs.realpathSync(process.env.MURAGE_DATA_DIR);
const browserBinary = path.join(dataDir, 'fake-agent-browser');
fs.writeFileSync(browserBinary, '#!/bin/sh\\nexit 0\\n', { mode: 0o755 });
process.env.MURAGE_AGENT_BROWSER_PATH = browserBinary;
// Murage for Chrome's build metadata lives here, so a test can say whether this copy has it (1.0.15 route table).
process.env.MURAGE_BROWSER_EXTENSION_RESOURCES_PATH = path.join(dataDir, 'extension-resources');
const sessionLog = path.join(dataDir, 'browser-sessions.json');
const record = \`function record(kind, session, extra) {
  const fs = require('node:fs');
  let log = [];
  try { log = JSON.parse(fs.readFileSync(\${JSON.stringify(sessionLog)}, 'utf8')); } catch {}
  log.push({ kind, session, ...(extra ?? {}) });
  fs.writeFileSync(\${JSON.stringify(sessionLog)}, JSON.stringify(log));
}\`;
registerHooks({ load(url, context, nextLoad) {
  // This native-session fixture represents Chrome already open and approved.
  // Process/Allow observation is tested independently by browser-direct-readiness
  // and browser-direct-owner-api; there is no real Chrome in this container.
  if (url.endsWith('/browser-direct-readiness.ts')) return {format:'module',shortCircuit:true,source:
    "import {readUserChromeEndpoint} from './user-chrome.ts'; export async function observeDirectReadiness(){return readUserChromeEndpoint()?'ready':'chrome_closed';} export function directConnectionState(proxy,endpoint){return proxy&&proxy.chromeEndpoint===endpoint?'allowed':'absent';}"};
  if (url.endsWith('/browser-native-relay.ts')) return { format: 'module', shortCircuit: true, source: \`
    import { createRequire } from 'node:module';
    const require = createRequire(import.meta.url);
    \${record}
    export function createNativeBrowser(spec) {
      const session = spec.env.AGENT_BROWSER_SESSION;
      const pick = ['AGENT_BROWSER_CDP', 'AGENT_BROWSER_PIN_TAB', 'AGENT_BROWSER_RESTORE', 'AGENT_BROWSER_RESTORE_SAVE'];
      record('create', session, { env: Object.fromEntries(pick.filter(k => spec.env[k] !== undefined).map(k => [k, spec.env[k]])) });
      return {
        request: async (method, call) => {
          record('request', session, { method });
          // The owner's Chrome refusing, or waiting on its Allow (native-mode.json).
          let mode = {};
          try { mode = JSON.parse(require('node:fs').readFileSync(\${JSON.stringify(path.join(dataDir, 'native-mode.json'))}, 'utf8')); } catch {}
          if (method === 'tools/call' && mode.waitForAllow) {
            const fs = require('node:fs');
            while (!fs.existsSync(\${JSON.stringify(path.join(dataDir, 'chrome-allowed'))})) await new Promise(r => setTimeout(r, 25));
          }
          if (method === 'tools/call' && mode.delayMs) await new Promise(r => setTimeout(r, mode.delayMs));
          if (method === 'tools/call' && mode.fail) throw new Error('Browser command failed or exceeded its bound');
          return method === 'tools/list'
            ? { tools: [{ name: 'agent_browser_snapshot', inputSchema: { type: 'object', properties: {} } }] }
            : { content: [{ type: 'text', text: 'fixture page' }] };
        },
        protected: async () => false,
        resetStream() {}, input() {},
        command: async () => '',
        connect: async () => {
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
const file = path.join(process.env.MURAGE_DATA_DIR, 'config.json');
const cfg = JSON.parse(fs.readFileSync(file, 'utf8'));
cfg.instances.second = { ...cfg.instances.verification, displayName: 'Second isolated engine', environment: { FAKE_CLAUDE_DUMP: path.join(process.env.MURAGE_DATA_DIR, 'second-dump.json') } };
fs.writeFileSync(file, JSON.stringify(cfg));
process.env.FAKE_CLAUDE_DUMP_EACH_TURN = '1';
`;

let fixture: VerificationServer;
let model: string;
let headers: Record<string, string> = {};
type LogEntry = { kind: string; session: string; method?: string; env?: Record<string, string> };

const api = async (method: string, path: string, body?: unknown) => {
  if(method==='PATCH' && /^\/api\/bots\/[^/]+$/.test(path) && body && typeof body==='object' && ['useMyChrome','browserTransport','browserProfile'].some(k=>k in (body as Record<string,unknown>)) && (!('useMyChrome' in body)||typeof body.useMyChrome==='boolean')) {
    const confirmed = await confirmedBrowserFields(fixture.info.url, headers, path, body);
    const { baseRevision, ...legacy } = confirmed; body = legacy;
  }

  const response = await fetch(fixture.info.url + path, {
    method, headers: { ...headers, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() as any };
};
const dump = (second: boolean) => {
  try { return withTurnSecrets(JSON.parse(readFileSync(second ? join(fixture.info.dataDir, "second-dump.json") : fixture.fixtureDumpPath, "utf8"))); } catch { return null; }
};
const sessionLog = (): LogEntry[] => {
  try { return JSON.parse(readFileSync(join(fixture.info.dataDir, "browser-sessions.json"), "utf8")); } catch { return []; }
};
const state = async (id: string) => (await api("GET", "/api/bots?messages=0")).body.bots.find((bot: any) => bot.id === id);
const makeBot = async (name: string, instanceId: "verification" | "second", patch: Record<string, unknown> = {}) => {
  const created = await api("POST", "/api/bots", { name, modelSelection: { instanceId, model } });
  expect(created.status, `create ${name}: ${JSON.stringify(created.body)}`).toBe(201);
  const bot = created.body.bot;
  const configured = await api("PATCH", `/api/bots/${bot.id}`, { composio: false, computer: "off", ...patch });
  expect(configured.status, `configure ${name}: ${JSON.stringify(configured.body)}`).toBe(200);
  return bot;
};
const startTurn = async (bot: any, label: string, second: boolean) => {
  expect((await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: `__fixture_hold_authority__ ${label}` })).status).toBe(202);
  await expect.poll(() => JSON.stringify(dump(second)?.prompt ?? ""), { timeout: 15_000 }).toContain(label);
  return dump(second);
};
const stop = async (bot: any) => {
  await api("POST", `/api/bots/${bot.id}/interrupt`, { threadId: bot.threadId }).catch(() => undefined);
  await expect.poll(async () => (await state(bot.id))?.busy === true, { timeout: 15_000 }).toBe(false);
  // A stopped turn's late turn.completed releases its thread's browser grant
  // with no owner scope, so it can revoke the NEXT turn's grant on the same
  // thread (a known, separate race; see per-bot-browser-computer.test.ts).
  // Let it land before a follow-up turn is started.
  await new Promise(resolve => setTimeout(resolve, 1_500));
};
const mountedBrowser = (captured: any) => captured?.mcpConfig?.mcpServers?.browser;
/** Drive one turn's browser and return the session it landed on. */
const driven = async (bot: any, label: string, second: boolean) => {
  const mounted = mountedBrowser(await startTurn(bot, label, second));
  const panel = mounted ? null : await api("GET", `/api/bots/${bot.id}/browser`);
  expect(mounted, `expected a browser to be mounted: ${panel?.body?.problem ?? panel?.body?.error ?? "no panel problem"}`).toBeTruthy();
  const mark = sessionLog().length;
  expect((await browserCall(mounted.env.MURAGE_CONTROL_TOKEN)).status).toBe(200);
  await expect.poll(() => sessionLog().slice(mark).some(entry => entry.kind === "request"), { timeout: 10_000 }).toBe(true);
  return sessionLog().slice(mark).find(entry => entry.kind === "request")!.session;
};
const created = (session: string) => sessionLog().filter(entry => entry.kind === "create" && entry.session === session).at(-1);

/** Where Google Chrome keeps DevToolsActivePort for its default profile,
 * spelled out independently of the product resolver. */
const chromeDir = () => {
  const home = fixture.info.dataDir;
  if (process.platform === "darwin") return join(home, "Library", "Application Support", "Google", "Chrome");
  if (process.platform === "win32") return join(home, "AppData", "Local", "Google", "Chrome", "User Data");
  return join(home, ".config", "google-chrome");
};
const BROWSER_ID = "0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0";
const enableRemoteDebugging = (port = 39222, id = BROWSER_ID) => {
  mkdirSync(chromeDir(), { recursive: true });
  writeFileSync(join(chromeDir(), "DevToolsActivePort"), `${port}\n/devtools/browser/${id}\n`);
};
const disableRemoteDebugging = () => rmSync(join(chromeDir(), "DevToolsActivePort"), { force: true });

beforeAll(async () => {
  fixture = await launchVerificationServer({}, undefined, { instrumentationSource: instrumentation, portRange: { from: 18_799, span: 1 } });
  const proof = await api("GET", "/api/desktop-secret");
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.body.secret };
  model = (await api("GET", "/api/instances")).body.instances.find((instance: any) => instance.instanceId === "verification").models.options[0].id;
  expect((await api("PATCH", "/api/config", { features: { browser: true } })).status).toBe(200);
}, 60_000);

afterAll(async () => { await fixture?.close(); });

it("pins the fixture to its own port and a throwaway home, and answers from it", async () => {
  expect(fixture.info.url).toBe("http://127.0.0.1:18799");
  expect(fixture.info.dataDir).not.toContain(".murage");
  // Another suite may share this port range: prove the server answering is
  // this fixture by finding a bot it just created in this fixture's own file.
  const probe = await makeBot("Fixture ownership probe", "verification");
  expect(readFileSync(join(fixture.info.dataDir, "bots.json"), "utf8")).toContain(probe.id);
  expect((await api("DELETE", `/api/bots/${probe.id}`)).status).toBe(200);
});

it("is off by default: a new bot keeps its isolated profile even when the owner's Chrome is reachable", async () => {
  enableRemoteDebugging();
  const bot = await makeBot("Default isolated", "verification");
  try {
    expect((await state(bot.id)).useMyChrome).toBeUndefined();
    const session = await driven(bot, "default-isolated", false);
    expect(session).toBe(browserSessionId(bot.id, "", "original-installation"));
    expect(created(session)?.env).not.toHaveProperty("AGENT_BROWSER_CDP");
  } finally { await stop(bot); disableRemoteDebugging(); }
}, 60_000);

it("attaches an opted-in bot to the owner's Chrome in its own tab, never saving the owner's cookies", async () => {
  // The owner's Chrome, played by a WebSocket server that answers CDP on the browser path.
  const chrome = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await new Promise<void>((resolve) => chrome.once("listening", () => resolve()));
  const dialed: string[] = [];
  chrome.on("connection", (socket, request) => {
    dialed.push(request.url ?? "");
    socket.on("message", (raw) => { const message = JSON.parse(String(raw)); socket.send(JSON.stringify({ id: message.id, result: { product: "Chrome/fixture" } })); });
  });
  const chromePort = (chrome.address() as { port: number }).port;
  enableRemoteDebugging(chromePort);
  const bot = await makeBot("Uses my Chrome", "verification", { useMyChrome: true });
  try {
    expect((await state(bot.id)).useMyChrome).toBe(true);
    const session = await driven(bot, "attach-mine", false);
    // A separately tagged session: never the bot's isolated key, whose
    // restore file holds that profile's own cookies.
    expect(session).not.toBe(browserSessionId(bot.id, "", "original-installation"));
    const env = created(session)!.env!;
    // The engine dials Murage's one shared connection (user-chrome-proxy.ts),
    // a loopback URL with its own unguessable token, never Chrome directly, so
    // Chrome asks the owner to Allow once rather than on every engine start.
    expect(env.AGENT_BROWSER_CDP).toMatch(/^ws:\/\/127\.0\.0\.1:[0-9]{1,5}\/devtools\/browser\/[0-9a-f]{48}$/u);
    expect(env.AGENT_BROWSER_CDP).not.toContain(`:${chromePort}/`);
    expect(env.AGENT_BROWSER_CDP).not.toContain(BROWSER_ID);
    // Connecting there dials the owner's Chrome once, on its own browser path, and CDP flows through.
    const engine = new WebSocket(env.AGENT_BROWSER_CDP!);
    const answer = await new Promise<any>((resolve, reject) => {
      engine.once("error", reject);
      engine.once("open", () => engine.send(JSON.stringify({ id: 7, method: "Browser.getVersion" })));
      engine.once("message", (raw) => resolve(JSON.parse(String(raw))));
    });
    engine.close();
    expect(answer).toEqual({ id: 7, result: { product: "Chrome/fixture" } });
    expect(dialed).toEqual([`/devtools/browser/${BROWSER_ID}`]);
    // Own tab: unpinned, agent-browser drives whatever tab is active.
    expect(env.AGENT_BROWSER_PIN_TAB).toBe("1");
    // The owner's cookie jar is never exported into Murage's restore store.
    expect(env.AGENT_BROWSER_RESTORE_SAVE).toBe("never");
    expect(env).not.toHaveProperty("AGENT_BROWSER_RESTORE");
  } finally { await stop(bot); await api("PATCH", `/api/bots/${bot.id}`, { useMyChrome: false }); disableRemoteDebugging(); chrome.close(); }
}, 60_000);

it("follows the owner's Chrome to its new connection after Chrome restarts", async () => {
  const restarted = "9a8b7c6d-5e4f-4a3b-9c2d-1e0f9a8b7c6d";
  enableRemoteDebugging(39222);
  const bot = await makeBot("Chrome restarts", "second", { useMyChrome: true });
  try {
    const before = await driven(bot, "restart-before", true);
    await stop(bot);
    enableRemoteDebugging(39333, restarted);
    const after = await driven(bot, "restart-after", true);
    expect(after).toBe(before);
    // A new shared connection for the restarted Chrome (the engine dials Murage's proxy, user-chrome-proxy.ts).
    const cdp = (entry?: LogEntry) => entry?.env?.AGENT_BROWSER_CDP;
    const creates = sessionLog().filter(entry => entry.kind === "create" && entry.session === after);
    expect(creates.length).toBeGreaterThanOrEqual(2);
    expect(cdp(creates.at(-1))).toMatch(/^ws:\/\/127\.0\.0\.1:[0-9]{1,5}\/devtools\/browser\/[0-9a-f]{48}$/u);
    expect(cdp(creates.at(-1))).not.toBe(cdp(creates.at(-2)));
    // The stale connection's session was closed before rebinding.
    expect(sessionLog().filter(entry => entry.kind === "close" && entry.session === before).length).toBeGreaterThan(0);
  } finally { await stop(bot); await api("PATCH", `/api/bots/${bot.id}`, { useMyChrome: false }); disableRemoteDebugging(); }
}, 60_000);

it("lets only one bot use the owner's Chrome at a time", async () => {
  const first = await makeBot("Chrome first", "verification", { useMyChrome: true });
  const second = await makeBot("Chrome second", "second");
  try {
    const refused = await api("PATCH", `/api/bots/${second.id}`, { useMyChrome: true });
    expect(refused.status).toBe(409);
    expect(refused.body.error).toContain("Chrome first");
    expect((await state(second.id)).useMyChrome).toBeUndefined();
    // Once the first bot lets go, the second may take it.
    expect((await api("PATCH", `/api/bots/${first.id}`, { useMyChrome: false })).status).toBe(200);
    expect((await api("PATCH", `/api/bots/${second.id}`, { useMyChrome: true })).status).toBe(200);
  } finally {
    for (const bot of [first, second]) await api("PATCH", `/api/bots/${bot.id}`, { useMyChrome: false });
  }
}, 60_000);

it("returns a bot to its own isolated profile, and closes its Chrome session, when switched back", async () => {
  enableRemoteDebugging();
  const bot = await makeBot("Switch back", "second", { useMyChrome: true });
  try {
    const attached = await driven(bot, "switch-attached", true);
    await stop(bot);
    expect((await api("PATCH", `/api/bots/${bot.id}`, { useMyChrome: false })).status).toBe(200);
    expect(sessionLog().some(entry => entry.kind === "close" && entry.session === attached)).toBe(true);
    const isolated = await driven(bot, "switch-isolated", true);
    expect(isolated).toBe(browserSessionId(bot.id, "", "original-installation"));
    expect(created(isolated)?.env).not.toHaveProperty("AGENT_BROWSER_CDP");
  } finally { await stop(bot); await api("PATCH", `/api/bots/${bot.id}`, { useMyChrome: false }); disableRemoteDebugging(); }
}, 60_000);

it("closes a deleted bot's Chrome session and frees the opt-in for another bot", async () => {
  enableRemoteDebugging();
  const bot = await makeBot("Deleted holder", "verification", { useMyChrome: true });
  const next = await makeBot("Next holder", "second");
  try {
    const attached = await driven(bot, "delete-holder", false);
    await stop(bot);
    expect((await api("DELETE", `/api/bots/${bot.id}`)).status).toBe(200);
    expect(sessionLog().some(entry => entry.kind === "close" && entry.session === attached)).toBe(true);
    expect((await api("PATCH", `/api/bots/${next.id}`, { useMyChrome: true })).status).toBe(200);
  } finally {
    await stop(bot);
    await api("PATCH", `/api/bots/${next.id}`, { useMyChrome: false });
    disableRemoteDebugging();
  }
}, 60_000);

it("says plainly how to turn Chrome's remote debugging on when it is off", async () => {
  disableRemoteDebugging();
  const bot = await makeBot("Chrome not ready", "verification", { useMyChrome: true });
  try {
    const panel = await api("GET", `/api/bots/${bot.id}/browser`);
    expect(panel.status).toBe(409);
    expect(panel.body.error).toContain("chrome://inspect/#remote-debugging");
  } finally { await api("PATCH", `/api/bots/${bot.id}`, { useMyChrome: false }); }
}, 60_000);

it("keeps the owner's unreachable Chrome mounted, and says so once when the bot browses", async () => {
  disableRemoteDebugging();
  const bot = await makeBot("Chrome unreachable turn", "verification", { useMyChrome: true });
  const notes = async () => ((await api("GET", `/api/threads/${bot.threadId}/messages?limit=200`)).body.messages as any[])
    .filter((m) => m.kind === "activity" && String(m.tool?.name ?? "").startsWith(BROWSER_UNAVAILABLE_PREFIX));
  try {
    const mounted = mountedBrowser(await startTurn(bot, "chrome unreachable turn", false));
    expect(mounted).toBeDefined();
    expect(await notes()).toEqual([]);
    for (const _ of [1, 2]) expect((await browserCall(mounted.env.MURAGE_CONTROL_TOKEN)).status).toBe(409);
    await stop(bot);
    const [note, ...more] = await notes();
    expect(more).toEqual([]);
    // EP section 4: the unavailable row names the observed cause.
    expect(note.tool.ok).toBe(true);
    expect(readBrowserFailure(note.tool.name.slice(BROWSER_UNAVAILABLE_PREFIX.length + 1))).toMatchObject({code:'chrome_closed'});
    // One per turn: the next turn adds its own, not a pile.
    const next = mountedBrowser(await startTurn(bot, "chrome unreachable second turn", false));
    expect(await notes()).toHaveLength(1);
    expect((await browserCall(next.env.MURAGE_CONTROL_TOKEN)).status).toBe(409);
    await stop(bot);
    expect(await notes()).toHaveLength(2);
  } finally { await api("PATCH", `/api/bots/${bot.id}`, { useMyChrome: false }); }
}, 60_000);

// 0.1.60 Linux D11/D12: with remote debugging turned off the bot only said
// "browser unavailable or control changed", and a slow Allow failed the same way.
const nativeMode = (mode: Record<string, unknown>) => writeFileSync(join(fixture.info.dataDir, "native-mode.json"), JSON.stringify(mode));
const browserCall = (token: string) => fetch(`${fixture.info.url}/api/internal/unified-browser`, {
  method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
  body: JSON.stringify({ method: "tools/call", params: { name: "agent_browser_snapshot", arguments: {} } }),
});
it("tells the bot and the panel how to turn remote debugging back on, or to click Allow, instead of a vague failure", async () => {
  enableRemoteDebugging(39223);
  const bot = await makeBot("Chrome turned off", "verification", { useMyChrome: true });
  const listener = createServer(); await new Promise<void>(resolve => listener.listen(0, "127.0.0.1", resolve));
  try {
    const mounted = mountedBrowser(await startTurn(bot, "chrome turned off", false));
    expect(mounted).toBeTruthy();
    nativeMode({ fail: true });
    // remote debugging off: DevToolsActivePort left behind, nothing listening
    const off = await browserCall(mounted.env.MURAGE_CONTROL_TOKEN);
    expect(off.status).toBe(409);
    const offBody = await off.json() as { code: string; error: string };
    expect(offBody.code).toBe("browser_user_chrome_off");
    expect(offBody.error).toContain(USER_CHROME_SETUP_MESSAGE);
    expect(offBody.error).toContain("chrome://inspect/#remote-debugging");
    const panel = await api("GET", `/api/bots/${bot.id}/browser`);
    // The panel keeps the hold and generation (so control can be handed back) and says the same words.
    expect(panel).toMatchObject({ status: 200, body: { connected: false, problem: USER_CHROME_SETUP_MESSAGE } });
    // Chrome listening but refusing or still waiting on Allow
    enableRemoteDebugging((listener.address() as { port: number }).port);
    const allow = await browserCall(mounted.env.MURAGE_CONTROL_TOKEN);
    expect(allow.status).toBe(409);
    const allowBody = await allow.json() as { code: string; error: string };
    expect(allowBody.code).toBe("browser_user_chrome_allow");
    expect(allowBody.error).toContain("click Allow");
    for (const text of [offBody.error, allowBody.error]) expect(text).not.toMatch(/control changed|unavailable/i);
  } finally { nativeMode({}); listener.close(); await stop(bot); await api("PATCH", `/api/bots/${bot.id}`, { useMyChrome: false }); disableRemoteDebugging(); }
}, 90_000);

it("waits for a slow Allow, and says in the chat that Chrome is asking, once", async () => {
  enableRemoteDebugging(39224);
  const bot = await makeBot("Slow allow", "verification", { useMyChrome: true });
  const allow = join(fixture.info.dataDir, "chrome-allowed");
  const browserNotes = async (reason: string) => ((await api("GET", `/api/threads/${bot.threadId}/messages?limit=200`)).body.messages as any[])
    .filter((m) => m.kind === "activity" && m.tool?.name === `${BROWSER_UNAVAILABLE_PREFIX} ${reason}`);
  try {
    const mounted = mountedBrowser(await startTurn(bot, "slow allow", false));
    // the proxy is given a longer bound for the owner's Chrome
    expect(Number(mounted.env.MURAGE_BROWSER_CALL_TIMEOUT_MS)).toBeGreaterThanOrEqual(240_000);
    nativeMode({ waitForAllow: true });
    const slow = browserCall(mounted.env.MURAGE_CONTROL_TOKEN);
    try {
      await expect.poll(async () => (await browserNotes(USER_CHROME_ALLOW_REASON)).length, { timeout: 10_000 }).toBe(1);
      const note = (await browserNotes(USER_CHROME_ALLOW_REASON))[0];
      writeFileSync(allow, "");
      expect((await slow).status).toBe(200);
      // LEDGER B14: "the card clears on chrome-allowed/connected".
      expect(await browserNotes(USER_CHROME_ALLOW_REASON)).toHaveLength(0);
      expect((await browserNotes(BROWSER_CHECKED_REASON)).map(row => row.id)).toEqual([note.id]);
      nativeMode({ delayMs: 4_000 });
      expect((await browserCall(mounted.env.MURAGE_CONTROL_TOKEN)).status).toBe(200);
      expect(await browserNotes(USER_CHROME_ALLOW_REASON)).toHaveLength(0);
      expect((await browserNotes(BROWSER_CHECKED_REASON)).map(row => row.id)).toEqual([note.id]);
    } finally { writeFileSync(allow, ""); await slow.catch(() => undefined); }
  } finally { rmSync(allow, { force: true }); nativeMode({}); await stop(bot); await api("PATCH", `/api/bots/${bot.id}`, { useMyChrome: false }); disableRemoteDebugging(); }
}, 90_000);

/** Whether this copy of Murage carries Murage for Chrome (its build.json). */
const extensionBuildFile = () => join(fixture.info.dataDir, "extension-resources", "browser-extension", "build.json");
const stageExtension = (present: boolean) => {
  if (!present) { rmSync(extensionBuildFile(), { force: true }); return; }
  mkdirSync(join(fixture.info.dataDir, "extension-resources", "browser-extension"), { recursive: true });
  writeFileSync(extensionBuildFile(), JSON.stringify({ version: 1, mode: "development", developmentId: "b".repeat(32) }));
};

it("requires the direct reservation for auto when no extension profile is paired", async () => {
  enableRemoteDebugging(); stageExtension(true);
  const holder = await makeBot("Remote holder", "verification", { useMyChrome: true });
  const carrie = await makeBot("Carrie", "second");
  const fresh = await makeBot("Fresh picker", "second");
  try {
    // S134 4.1/4.5: an installed helper is not a paired profile. Auto
    // proposes direct, and a holder blocks it rather than changing routes.
    const picked = await api("PATCH", `/api/bots/${carrie.id}`, { useMyChrome: true, browserTransport: "auto" });
    expect(picked.status, JSON.stringify(picked.body)).toBe(409);
    expect(picked.body.code).toBe('direct_reserved');
    expect((await state(carrie.id)).useMyChrome).toBeUndefined();
    // Releasing the holder permits the exact same proposed direct route.
    expect((await api("PATCH", `/api/bots/${holder.id}`, { useMyChrome: false })).status).toBe(200);
    const alone = await api("PATCH", `/api/bots/${fresh.id}`, { useMyChrome: true, browserTransport: "auto" });
    expect(alone.status).toBe(200);
    expect(alone.body.bot.browserMode).toBe('chrome-direct');
    expect(alone.body.bot.browserTransport).toBeUndefined();
    // Explicit direct cannot steal the new holder's reservation either.
    expect((await api("PATCH", `/api/bots/${holder.id}`, { useMyChrome: true })).status).toBe(409);
    expect((await state(fresh.id)).useMyChrome).toBe(true);
  } finally {
    for (const bot of [holder, carrie, fresh]) await api("PATCH", `/api/bots/${bot.id}`, { useMyChrome: false });
    stageExtension(false); disableRemoteDebugging();
  }
}, 60_000);

it("auto without a paired profile chooses direct and refuses a second holder", async () => {
  stageExtension(false);
  // "auto" probes the port for real here, so something has to listen on it.
  const listener = createServer(socket => socket.destroy());
  await new Promise<void>(resolve => listener.listen(0, "127.0.0.1", () => resolve()));
  enableRemoteDebugging((listener.address() as { port: number }).port);
  const first = await makeBot("No extension first", "verification");
  const second = await makeBot("No extension second", "second");
  try {
    const one = await api("PATCH", `/api/bots/${first.id}`, { useMyChrome: true, browserTransport: "auto" });
    expect(one.status).toBe(200);
    expect(one.body.bot.useMyChrome).toBe(true);
    expect(one.body.bot.browserTransport).toBeUndefined();
    const two = await api("PATCH", `/api/bots/${second.id}`, { useMyChrome: true, browserTransport: "auto" });
    expect(two.status, JSON.stringify(two.body)).toBe(409);
    expect(two.body.code).toBe('direct_reserved');
    expect((await state(second.id)).useMyChrome).toBeUndefined();
  } finally {
    for (const bot of [first, second]) await api("PATCH", `/api/bots/${bot.id}`, { useMyChrome: false });
    disableRemoteDebugging();
    await new Promise<void>(resolve => listener.close(() => resolve()));
  }
}, 60_000);

it("tells the owner which bot is working and what to do when a browser change waits for its turn (1.0.15)", async () => {
  enableRemoteDebugging();
  const bot = await makeBot("Busy leaver", "second", { useMyChrome: true });
  const joiner = await makeBot("Busy joiner", "verification");
  try {
    await startTurn(bot, "busy-leave", true);
    await expect.poll(async () => (await state(bot.id))?.busy, { timeout: 15_000 }).toBe(true);
    // S134 4.2/4.3: queue the reviewed choice, preserving the live snapshot.
    const left = await api("PATCH", `/api/bots/${bot.id}`, { useMyChrome: false, browserProfile: null });
    expect(left.status).toBe(202);
    expect(left.body.pending).toMatchObject({mode:'builtin'});
    expect((await state(bot.id)).useMyChrome).toBe(true);
    // The extension panel's own-browser payload gets the same answer.
    const viaExtension = await api("PATCH", `/api/bots/${bot.id}`, { useMyChrome: false, browserTransport: null, browserExtensionProfileId: null });
    expect(viaExtension.status).toBe(202);
    expect(viaExtension.body.pending).toMatchObject({mode:'builtin'});
    expect((await state(bot.id)).useMyChrome).toBe(true);
    await startTurn(joiner, "busy-join", false);
    await expect.poll(async () => (await state(joiner.id))?.busy, { timeout: 15_000 }).toBe(true);
    const joined = await api("PATCH", `/api/bots/${joiner.id}`, { useMyChrome: true });
    expect(joined.status).toBe(409);
    expect(joined.body.code).toBe('direct_reserved');
    expect((await state(joiner.id)).useMyChrome).toBeUndefined();
    // Once stopped, leaving goes through.
    await stop(bot);
    expect((await api("PATCH", `/api/bots/${bot.id}`, { useMyChrome: false, browserProfile: null })).status).toBe(200);
  } finally {
    await stop(bot); await stop(joiner);
    for (const item of [bot, joiner]) await api("PATCH", `/api/bots/${item.id}`, { useMyChrome: false });
    disableRemoteDebugging();
  }
}, 90_000);

it("refuses a non-boolean opt-in", async () => {
  const bot = await makeBot("Bad opt-in", "verification");
  expect((await api("PATCH", `/api/bots/${bot.id}`, { useMyChrome: "yes" })).status).toBe(400);
  expect((await state(bot.id)).useMyChrome).toBeUndefined();
});
