// SPDX-License-Identifier: AGPL-3.0-or-later
// F32 browser ladder (1.0.25, DESIGN-JOURNEY-1024 sections 2, 3, 5), the admission half, at the real entry points: the owner
// message route (POST /api/bots/:id/messages) and the bot PATCH route, on a real server over HTTP with the isolated fake
// Claude CLI. Declared fakes, none of them the thing under test: the agent-browser binary and its native relay (so the bot's
// own browser can mount in a container), the extension broker (a profile that said hello, or none) and the "this computer"
// host descriptor. What the engine was given (its MCP mounts and system prompt), the stored task route line and the
// extension binding state are the witnesses.
// Owners: ladder + witnesses = q1025-browserladder; the stored grant = q1024-journeybuild; rulings = MAIN.
import { computerFixtureFields } from "./testing/auto-host-facts.ts";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createServer, request } from "node:http";
import { generateKeyPairSync, randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { fakeBrowserEngineProgram, fakeBrowserEngineMark, FAKE_ENGINE_CHECK_MS } from "./testing/fake-browser-engine.ts";
import { BROWSER_UNAVAILABLE_PREFIX, browserUnavailableReason } from "../shared/browser-unavailable.ts";
import { shouldMountLocalComputer } from "./local-routing.ts";
import { confirmedBrowserFields } from "./testing/browser-choice.ts";
import { fakeHostDescriptorSource } from "./testing/fake-host-descriptor.ts";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
// The chat row is client code (JSX), outside the server's type program: loaded at run time by path.
const CHAT_ROW = "../src/components/BrowserUnavailableRow.tsx";
const drawNote = async (props: { reason: string; botId: string; botName: string }): Promise<string> =>
  renderToStaticMarkup(createElement((await import(/* @vite-ignore */ CHAT_ROW)).BrowserUnavailableRow, props));
// BF-C3 draws a transcript note with the chat's own row; the app's store (outside this server) holds the server's own bot answer.
const chatStore = vi.hoisted(() => ({ bots: [] as unknown[], config: { browserProfiles: [] } }));
vi.mock("../src/state/store", () => ({
  api: async () => ({}),
  useStore: () => ({ state: chatStore, dispatch: () => undefined }),
  useStoreSnapshot: () => () => chatStore,
}));
import { withTurnSecrets } from "./testing/fixture-dump.ts";
import { turnSecret } from "./turn-credential.ts";
import { spawnBoundProxy } from "./testing/bound-proxy-fixture.ts";
import { raiseLevel } from "./testing/raise-level.ts";
import { CloudSessions } from "./cloud-sessions.ts";

/** "This computer" mounts only where the host runtime exists; the screen rows need it. */
const LOCAL_MOUNTS = shouldMountLocalComputer({ requested: "local", hostPlatform: process.platform, providerSupportsLocal: true });
const COMPANION_TOKEN = "c".repeat(64);
const pairedPhone = { "x-murage-companion": "1", "x-murage-companion-token": COMPANION_TOKEN };

const fakeHostSource = `import { createInterface } from 'node:readline';
const rl = createInterface({ input: process.stdin });
for await (const line of rl) {
  const rpc = JSON.parse(line);
  if (rpc.id === undefined) continue;
  let result;
  if (rpc.method === 'initialize') result = { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'ladder-fake-host', version: '1' } };
  // browser_navigate: cua-driver's own web tool (1.0.26 browserfix BF-B: never offered to a turn that has a browser).
  else if (rpc.method === 'tools/list') result = { tools: ['health_report', 'browser_navigate'].map(name => ({ name, description: 'No computer action', inputSchema: { type: 'object', properties: {} } })) };
  else if (rpc.method === 'tools/call' && rpc.params?.name === 'health_report') result = { content: [{ type: 'text', text: 'fixture screen ready' }] };
  else if (rpc.method === 'tools/call' && rpc.params?.name === 'browser_navigate') result = { content: [{ type: 'text', text: 'host-did-browser_navigate' }] };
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
// C12: while '.persist-hold' exists, the extension service's next state save (its fs.rename) waits, after announcing itself
// ('.persist-hold-started'), until the test releases it ('.persist-hold-release'); taken once. A release that reads 'fail' fails that save (L10e). Only the service's own node:fs/promises is wrapped.
// On Windows that save is one synchronous native write instead of a rename, so the hold stands just before it, in the same save step.
globalThis.__ladderHeldSave = async () => {
  const hold = globalThis.__ladderExtensionMode + '.persist-hold';
  if (!fs.existsSync(hold)) return;
  fs.rmSync(hold); fs.writeFileSync(hold + '-started', '1');
  while (!fs.existsSync(hold + '-release')) await new Promise(r => setTimeout(r, 25));
  if (fs.readFileSync(hold + '-release', 'utf8') === 'fail') throw Object.assign(new Error('fixture: the state save failed'), { code: 'EIO' });
};
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'node:fs/promises' && String(context.parentURL ?? '').endsWith('/browser-extension-service.ts')) return { url: 'file:///ladder-fixture-held-fs.mjs', shortCircuit: true };
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (process.platform === 'win32' && url.endsWith('/browser-extension-service.ts')) {
      const source = fs.readFileSync(new URL(url), 'utf8'), save = "if (process.platform === 'win32') writePrivateWindowsJson(";
      if (source.split(save).length !== 2) throw new Error('fixture anchor changed: the Windows state save');
      return { format: 'module-typescript', shortCircuit: true, source: source.replace(save, "if (process.platform === 'win32') await globalThis.__ladderHeldSave(), writePrivateWindowsJson(") };
    }
    if (url !== 'file:///ladder-fixture-held-fs.mjs') return nextLoad(url, context);
    return { format: 'module', shortCircuit: true, source: "import real from 'node:fs/promises'; export default { ...real, async rename(...args) { await globalThis.__ladderHeldSave(); return real.rename(...args); } };" };
  },
});
const binary = path.join(dataDir, 'fake-agent-browser');
fs.writeFileSync(binary, ${fakeBrowserEngineProgram("mode")}, { mode: 0o755 });
process.env.MURAGE_AGENT_BROWSER_PATH = binary;
process.env.FAKE_CLAUDE_DUMP_EACH_TURN = '1';
const fixtureConfig = path.join(dataDir, 'config.json');
const fixtureSettings = JSON.parse(fs.readFileSync(fixtureConfig, 'utf8'));
fixtureSettings.instances.routineBrowser = { ...fixtureSettings.instances.verification, environment: { FAKE_CUSTOM_TOOL_SERVER: 'browser' } };
fs.writeFileSync(fixtureConfig, JSON.stringify(fixtureSettings));
registerHooks({ load(url, context, nextLoad) {
  if (url.endsWith('/browser-extension-registration.mjs')) return { format: 'module', shortCircuit: true, source: "export async function connectOwnerBrowser(input){if(!input.ownerConfirmed)throw Error('consent');return {status:'installed',connected:false}};export async function removeOwnerBrowser(){return {status:'removed'}}" };
  if (url.endsWith('/browser-extension-broker.ts')) return { format: 'module', shortCircuit: true, source: \`
    import { readFileSync, existsSync, rmSync, writeFileSync } from 'node:fs';
    export async function startBrowserExtensionBroker(options) {
      // Chrome keeps its tasks when the app restarts: the fake's bindings live in a file under the data dir, read when the app starts
      // the broker again and written after every request (L23 restarts the server).
      const store = globalThis.__ladderExtensionMode + '.chrome-bindings.json';
      const bindings = new Map(existsSync(store) ? JSON.parse(readFileSync(store, 'utf8')) : []);
      const paired = () => readFileSync(globalThis.__ladderExtensionMode, 'utf8').trim() !== 'none';
      // B07 (q1026-browser-ext): Chrome comes back. While '.hello' exists and the profile is paired, the broker says hello for it once,
      // as the real broker does when the extension reconnects; taken once.
      const helloTimer = setInterval(() => { const mark = globalThis.__ladderExtensionMode + '.hello'; if (existsSync(mark) && paired()) { rmSync(mark); options.onHello?.('fixture_profile'); } }, 25);
      helloTimer.unref?.();
      return { configPath: '/fixture-only/no-native-registration',
        profiles: () => paired() ? [{ version: 1, type: 'hello', profileId: 'fixture_profile', browser: readFileSync(globalThis.__ladderExtensionMode, 'utf8').trim() === 'edge-only' ? 'edge' : 'chrome', extensionVersion: '1', capabilities: ['scoped_cdp', 'durable_stop', 'explicit_share', 'manual_pause', 'unexpected_input_pause', 'engine_cdp_v1', 'ordered_requests_v1'] }] : [],
        close: async () => { clearInterval(helloTimer); },
        request: async (profile, command) => { await heldBefore(command); try { return await answer(profile, command); } finally { writeFileSync(store, JSON.stringify([...bindings])); } } };
      // '.hold' = "<bindingId> <operation> [skip]": after <skip> such requests pass, that binding's next request of that operation waits, after announcing itself
      // ('.hold-started'), until the test releases it ('.hold-release'); taken once. While '.record' exists every request that reaches
      // Chrome is appended to it as "<bindingId> <operation>" (L24: what an in-flight command sent after Off).
      async function heldBefore(command) {
        const hold = globalThis.__ladderExtensionMode + '.hold';
        const [holdId, holdOp, skip = '0'] = existsSync(hold) ? readFileSync(hold, 'utf8').trim().split(' ') : [];
        if (holdId === command.bindingId && holdOp === command.operation && Number(skip) > 0) writeFileSync(hold, holdId + ' ' + holdOp + ' ' + (Number(skip) - 1));
        else if (holdId === command.bindingId && holdOp === command.operation) {
          rmSync(hold);
          writeFileSync(hold + '-started', '1');
          while (!existsSync(hold + '-release')) await new Promise(r => setTimeout(r, 25));
        }
        const record = globalThis.__ladderExtensionMode + '.record';
        if (existsSync(record)) writeFileSync(record, readFileSync(record, 'utf8') + command.bindingId + ' ' + command.operation + String.fromCharCode(10));
      }
      async function answer(profile, command) {
          let b = bindings.get(command.bindingId);
          // The owner pressed Stop in Chrome on this task and Chrome has NOT told the app yet (its event is sent after its clean-up):
          // as in the real extension the task is stopped and its generation moved on at once, so a command that still carries the
          // old generation is refused as stale. The owed event is sent when the app's own stop is accepted.
          // With '.chrome-stop-tab' the stopped task also reports a tab the app was never told about (opened in Chrome just before the Stop).
          const quiet = globalThis.__ladderExtensionMode + '.chrome-stop';
          if (b && existsSync(quiet) && readFileSync(quiet, 'utf8').trim() === command.bindingId) { rmSync(quiet); b.generation++; b.state = 'stopped'; b.strict = true; b.owed = b.generation; if (existsSync(quiet + '-tab')) b.tabs = [...b.tabs, { tabId: 9000, navigationEpoch: 1, origin: 'https://unshared.example', url: 'https://unshared.example/' }]; }
          // The owner pressed Pause in Chrome on this task ('.chrome-pause') and Chrome has not told the app yet: as in the real extension
          // (runtime.mjs fence) the generation moves on at once, so a command with the old one is refused as stale. '-tab' as above.
          const pausedMark = globalThis.__ladderExtensionMode + '.chrome-pause';
          if (b && existsSync(pausedMark) && readFileSync(pausedMark, 'utf8').trim() === command.bindingId) { rmSync(pausedMark); b.generation++; b.state = 'paused'; b.strict = true; if (existsSync(pausedMark + '-tab')) b.tabs = [...b.tabs, { tabId: 9001, navigationEpoch: 1, origin: 'https://unshared.example', url: 'https://unshared.example/' }]; }
          // The owner pressed Resume in Chrome ('.chrome-resume') just after Chrome answered this request (so the answer is the task as
          // it was): the generation moves on, the task is active and Chrome sends its 'resumed' event with that generation (runtime.mjs owner resume).
          // Modelled: the owner closed the blank start tab before the Resume. (A Resume of a task whose only tab is that blank tab is
          // refused by the app, policy bootstrap_only, and the task is stopped: the over-fix row needs a task that really resumes.)
          const resumedMark = globalThis.__ladderExtensionMode + '.chrome-resume';
          // The owner closed in Chrome the tab the app was never told about ('.chrome-drop-tab' names the binding; taken on its next request).
          const dropMark = globalThis.__ladderExtensionMode + '.chrome-drop-tab';
          if (b && existsSync(dropMark) && readFileSync(dropMark, 'utf8').trim() === command.bindingId) { rmSync(dropMark); b.tabs = b.tabs.filter(tab => tab.tabId < 9000); }
          let answered;
          if (b && existsSync(resumedMark) && readFileSync(resumedMark, 'utf8').trim() === command.bindingId) { rmSync(resumedMark); answered = JSON.parse(JSON.stringify(b)); b.generation++; b.state = 'active'; b.tabs = b.tabs.filter(tab => tab.url !== 'about:blank'); options.onMessage(profile, { version: 1, type: 'event', bindingId: command.bindingId, generation: b.generation, event: 'resumed', data: { ...b, resumedAt: b.generation } }); }
          if (b?.strict && command.operation !== 'status' && command.generation !== b.generation) return { version: 1, type: 'response', id: command.id, bindingId: command.bindingId, generation: command.generation, error: { code: 'stale_generation', message: 'fixture: the generation moved on' } };
          // '.fail-bind' names a binding whose binds Chrome refuses while the mark exists (L25: a site grant that cannot reach Chrome fails closed).
          const failBind = globalThis.__ladderExtensionMode + '.fail-bind';
          if (command.operation === 'bind' && existsSync(failBind) && readFileSync(failBind, 'utf8').trim() === command.bindingId) return { version: 1, type: 'response', id: command.id, bindingId: command.bindingId, generation: command.generation, error: { code: 'invalid_request', message: 'fixture: the bind is refused' } };
          // '.resume-activates' (L25b): an app resume of a paused task makes it live at a new generation, as the real extension does
          // (runtime.mjs ownerResume); modelled as for '.chrome-resume': the owner closed the blank start tab first (bootstrap_only).
          if (command.operation === 'resume' && b && b.state === 'paused' && existsSync(globalThis.__ladderExtensionMode + '.resume-activates')) { b.generation++; b.state = 'active'; b.tabs = b.tabs.filter(tab => tab.url !== 'about:blank'); }
          // 'gated': a bind waits, after announcing itself, until the test releases it (an Off written while a bind is in flight).
          if (command.operation === 'bind' && readFileSync(globalThis.__ladderExtensionMode, 'utf8').trim() === 'gated') {
            const { writeFileSync, existsSync } = await import('node:fs');
            writeFileSync(globalThis.__ladderExtensionMode + '.bind-started', '1');
            while (!existsSync(globalThis.__ladderExtensionMode + '.bind-release')) await new Promise(r => setTimeout(r, 25));
          }
          // 'stop-gated': the FIRST stop waits, after announcing itself, until the test releases it (an owner Stop landing during Off's sweep).
          // '.stop-gate-id' (L10l) names the binding whose first stop waits; other stops pass (a sweep also stops older rows' tasks first).
          if (command.operation === 'stop' && readFileSync(globalThis.__ladderExtensionMode, 'utf8').trim() === 'stop-gated') {
            const { writeFileSync, existsSync } = await import('node:fs');
            const gateId = globalThis.__ladderExtensionMode + '.stop-gate-id';
            if (!existsSync(globalThis.__ladderExtensionMode + '.stop-started') && (!existsSync(gateId) || readFileSync(gateId, 'utf8').trim() === command.bindingId)) {
              writeFileSync(globalThis.__ladderExtensionMode + '.stop-started', command.bindingId);
              while (!existsSync(globalThis.__ladderExtensionMode + '.stop-release')) {
                // The owner presses Stop in the Chrome side panel on ANOTHER task while that first stop is held: Chrome stops it and
                // says so with its 'stopped' event (the file names the binding; sent once).
                const pressed = globalThis.__ladderExtensionMode + '.panel-stop';
                if (existsSync(pressed)) {
                  const id = readFileSync(pressed, 'utf8').trim(), other = bindings.get(id);
                  rmSync(pressed);
                  if (other) { other.generation++; other.state = 'stopped'; options.onMessage(profile, { version: 1, type: 'event', bindingId: id, generation: other.generation, event: 'stopped', data: {} }); }
                }
                await new Promise(r => setTimeout(r, 25));
              }
            }
          }
          // '.unknown-refused': as the real extension (runtime.mjs:1213), any request but a bind for an id Chrome never bound is refused.
          if (!b && command.operation !== 'bind' && existsSync(globalThis.__ladderExtensionMode + '.unknown-refused')) return { version: 1, type: 'response', id: command.id, bindingId: command.bindingId, generation: command.generation, error: { code: 'unknown_binding', message: 'fixture: no such binding' } };
          if (!b && (command.operation === 'stop' || command.operation === 'pause')) { b = { generation: 1, state: 'active', tabs: [] }; bindings.set(command.bindingId, b); }
          const capacity = globalThis.__ladderExtensionMode + '.capacity-fixture';
          if (command.operation === 'bind' && !b && existsSync(capacity) && bindings.get(readFileSync(capacity, 'utf8'))?.state === 'active') {
            return { version: 1, type: 'response', id: command.id, bindingId: command.bindingId, generation: command.generation, error: { code: 'binding_capacity', message: 'Fixture Chrome is at capacity.' } };
          }
          if (command.operation === 'bind' && !b) { b = { generation: 1, state: 'active', tabs: [{ tabId: bindings.size + 1, navigationEpoch: 1, origin: 'null', url: 'about:blank' }] }; bindings.set(command.bindingId, b); }
          // As runtime.mjs fence (:881): a task Chrome holds stopped stays stopped; a pause of it answers the stopped task unchanged.
          if (command.operation === 'stop' || (command.operation === 'pause' && b.state !== 'stopped')) { b.generation++; b.state = command.operation === 'stop' ? 'stopped' : 'paused'; }
          // As the real extension does (runtime.mjs fence -> event): a stop the app asked for is ALSO followed by the same 'stopped'
          // event, before its response. Only where a test asks for it ('.echo-stops'), so the older rows run as they were receipted.
          if (command.operation === 'stop' && b.owed) { const generation = b.owed; b.owed = 0; options.onMessage(profile, { version: 1, type: 'event', bindingId: command.bindingId, generation, event: 'stopped', data: {} }); }
          if (command.operation === 'stop' && existsSync(globalThis.__ladderExtensionMode + '.echo-stops')) options.onMessage(profile, { version: 1, type: 'event', bindingId: command.bindingId, generation: b.generation, event: 'stopped', data: {} });
          return { version: 1, type: 'response', id: command.id, bindingId: command.bindingId, generation: command.generation, result: answered ?? b };
      }
    }
  \` };
  // The bot's own browser. '.native-record': each tools/call it serves is appended (its tool name). '.native-hold': its next tools/call
  // waits, after announcing itself ('.native-hold-started'), until the test releases it ('.native-hold-release'); taken once (BB1026-W4).
  if (url.endsWith('/browser-native-relay.ts')) return { format: 'module', shortCircuit: true, source: \`
    import { appendFileSync, existsSync, rmSync, writeFileSync } from 'node:fs';
    export function createNativeBrowser() { return {
      request: async (method, params) => {
        const mark = globalThis.__ladderExtensionMode;
        if (method === 'tools/call' && existsSync(mark + '.native-record')) appendFileSync(mark + '.native-record', String(params?.name) + String.fromCharCode(10));
        if (method === 'tools/call' && existsSync(mark + '.native-hold')) {
          rmSync(mark + '.native-hold'); writeFileSync(mark + '.native-hold-started', '1');
          while (!existsSync(mark + '.native-hold-release')) await new Promise(r => setTimeout(r, 25));
        }
        return method === 'tools/list' ? { tools: [] } : { content: [{ type: 'text', text: 'Fixture page' }] };
      },
      protected: async () => false, resetStream() {}, input() {}, command: async () => '',
      connect: async () => 'fixture-stream', close: async () => {},
    }; }
  \` };
  // '.ask-hold' = "<bindingId>": that binding's next approval ask (the card queue's own entry, which a No-limits site ask also goes
  // through and allows itself) waits, after announcing itself ('.ask-hold-started'), until the test releases it ('.ask-hold-release');
  // taken once. The ask then runs unchanged. L29: an Off stored while a No-limits site ask is in the queue.
  if (url.endsWith('/browser-extension-approvals.ts')) {
    const source = fs.readFileSync(new URL(url), 'utf8');
    const anchor = 'async ask(input: BrowserExtensionApprovalRequest): Promise<ApprovalState> {';
    if (!source.includes(anchor)) throw new Error('Browser approvals fixture anchor changed: ' + anchor);
    const hold = "{ const fs = process.getBuiltinModule('node:fs'); const mark = globalThis.__ladderExtensionMode + '.ask-hold';"
      + " if (fs.existsSync(mark) && fs.readFileSync(mark, 'utf8').trim() === input.bindingId) { fs.rmSync(mark); fs.writeFileSync(mark + '-started', '1');"
      + " while (!fs.existsSync(mark + '-release')) await new Promise(r => setTimeout(r, 25)); } }";
    return { format: 'module-typescript', shortCircuit: true, source: source.replace(anchor, anchor + hold) };
  }
  // '.ladder-clock' = "<ms>": the stickiness clock (browser-ladder.ts ladderClock) reads that much later than now. Only the clock is faked;
  // the 30 min window and the record are real. K4: a request that ended climbed longer ago than the window.
  if (url.endsWith('/browser-ladder.ts')) {
    const source = fs.readFileSync(new URL(url), 'utf8');
    const anchor = 'const ladderClock = () => Date.now();';
    // No anchor (a build without the stickiness clock): no fake, so the 31 min row then fails at its own assertion, never vacuously.
    if (!source.includes(anchor)) return nextLoad(url, context);
    const faked = "const ladderClock = () => { const fs = process.getBuiltinModule('node:fs'); const mark = globalThis.__ladderExtensionMode + '.ladder-clock';"
      + " return Date.now() + (globalThis.__ladderExtensionMode && fs.existsSync(mark) ? Number(fs.readFileSync(mark, 'utf8')) : 0); };";
    return { format: 'module-typescript', shortCircuit: true, source: source.replace(anchor, faked) };
  }
  if (url.endsWith('/browser-engine.ts')) {
    const source = fs.readFileSync(new URL(url), 'utf8');
    // Each anchor is checked on its own, so a moved anchor fails here instead of a silent 20 s check or a refused launch.
    const anchors = [/AGENT_BROWSER_VERIFY_TIMEOUT_MS = [0-9_]+/, 'export function agentBrowserIntegration('];
    for (const anchor of anchors) if (!(typeof anchor === 'string' ? source.includes(anchor) : anchor.test(source))) throw new Error('Browser engine fixture anchor changed: ' + anchor);
    const patched = source.replace(anchors[0], 'AGENT_BROWSER_VERIFY_TIMEOUT_MS = ${FAKE_ENGINE_CHECK_MS}')
      // Container hosts refuse real engine launches; the native relay above is fake, so mount a stub spec instead.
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

const api = async (method: string, path: string, body?: unknown, as: Record<string, string> = headers) => {
  if (method === "PATCH" && path.startsWith("/api/bots/") && body && typeof body === "object" && ("useMyChrome" in body || "browserTransport" in body))
    body = await confirmedBrowserFields(fixture.info.url, headers, path, body as Record<string, unknown>);
  const response = await fetch(fixture.info.url + path, {
    method,
    headers: { ...as, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: response.status, body: (await response.json()) as any };
};
/** Set the next check's answer and change the binary, so the next turn really runs a fresh check whatever ran before. */
const setEngine = (mode: "hang" | "ok") => {
  writeFileSync(join(fixture.info.dataDir, "engine-mode"), `${mode}\n`);
  appendFileSync(join(fixture.info.dataDir, "fake-agent-browser"), fakeBrowserEngineMark(`${mode} ${Date.now()}`));
};
const setExtension = (mode: "paired" | "none" | "gated" | "stop-gated" | "edge-only") => writeFileSync(join(fixture.info.dataDir, "extension-mode"), `${mode}\n`);
const dump = () => {
  try { return withTurnSecrets(JSON.parse(readFileSync(fixture.fixtureDumpPath, "utf8"))); } catch { return null; }
};
/** The quiet browser-unavailable notes the turn left in its conversation. */
const unavailableNotes = async (threadId: string) =>
  ((await api("GET", `/api/threads/${threadId}/messages?limit=200`)).body.messages as any[])
    .filter((m) => m.kind === "activity" && String(m.tool?.name ?? "").startsWith(BROWSER_UNAVAILABLE_PREFIX)).map((m) => String(m.tool.name));
const liveBot = async (id: string) => (await api("GET", "/api/bots?messages=0")).body.bots.find((b: any) => b.id === id);
const createBot = async (name: string, patch: Record<string, unknown>) => {
  const created = await api("POST", "/api/bots", { name, modelSelection: { instanceId: "verification", model } });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  const bot = created.body.bot;
  const patched = await api("PATCH", `/api/bots/${bot.id}`, computerFixtureFields({ composio: false, ...patch }));
  expect(patched.status, JSON.stringify(patched.body)).toBe(200);
  return bot;
};
/** The owner's browser as the stored selection (the legacy picker's write), optionally with the profile that said hello. */
const selectOwnersBrowser = async (bot: any, profileId?: string) => {
  const selected = await api("PATCH", `/api/bots/${bot.id}`, { useMyChrome: true, browserTransport: "extension", ...(profileId ? { browserExtensionProfileId: profileId } : {}) });
  expect(selected.status, JSON.stringify(selected.body)).toBe(200);
};
/** Send one owner message and return what the engine was given, and the stored route line, once the turn settled. */
const runTurn = async (bot: any, text: string) => {
  rmSync(fixture.fixtureDumpPath, { force: true });
  expect((await api("POST", `/api/bots/${bot.id}/messages`, { text, threadId: bot.threadId })).status).toBe(202);
  await expect.poll(() => JSON.stringify(dump()?.prompt ?? "").includes(text), { timeout: 20_000 }).toBe(true);
  const task = async () => (await liveBot(bot.id)).tasks.find((t: any) => t.threadId === bot.threadId);
  await expect.poll(async () => (await task())?.busy, { timeout: 20_000 }).toBe(false);
  const captured = dump();
  expect(captured, "the provider turn never started").not.toBeNull();
  return { system: String(captured.systemPrompt ?? ""), servers: (captured.mcpConfig?.mcpServers ?? {}) as Record<string, any>, routeLine: (await task())?.routeLine };
};
const botBindings = async (bot: any) =>
  ((await api("GET", `/api/bots/${bot.id}/browser-extension`)).body.bindings as any[]).filter((b) => b.botId === bot.id);
const liveBindings = async (bot: any) => (await botBindings(bot)).filter((b) => b.state === "active");

beforeAll(async () => {
  fixture = await launchVerificationServer({}, undefined, { instrumentationSource: instrumentation, portRange: { from: 18_731, span: 1 } });
  const proof = await api("GET", "/api/desktop-secret");
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.body.secret };
  model = (await api("GET", "/api/instances")).body.instances.find((engine: any) => engine.instanceId === "verification").models.options[0].id;
  expect((await api("PATCH", "/api/config", { features: { browser: true } })).status).toBe(200);
}, 60_000);

afterAll(async () => {
  await fixture?.close();
});

// F32 climb on a rung-1 read (MAIN-RULING 2026-12-01T12:29:44Z, answers n4:11577). Entry point: the live turn's browser route
// (POST /api/internal/unified-browser), as its mounted proxy calls it: one murage/floor-read with the host of a page that hit a bot check or a
// login wall, then the bot's next command. The bot's stored selection is its own browser; the extension is paired.
// These rows run before the L rows on purpose: a file an L row downloads lands in the shared private workspace, which marks every later
// turn "downloaded file" at turn start, and such a turn never climbs (C6's rule). C6 marks its own turn instead.
const climbFixture = async (name: string, grant?: "on" | "off", beforeFirst?: (bot: any) => Promise<void>) => {
  setEngine("ok"); setExtension("paired");
  const bot = await createBot(name, {});
  expect((await api("POST", `/api/bots/${bot.id}/browser-extension`, { action: "connect" })).status).toBe(200);
  if (grant) expect((await api("PATCH", `/api/bots/${bot.id}`, { chrome: grant })).status).toBe(200);
  await beforeFirst?.(bot);
  // The bot's stored selection stays its own browser; the climb binds the one Chrome profile that said hello.
  expect((await liveBot(bot.id)).useMyChrome).not.toBe(true);
  const held = await holdTurn(bot, `look up the reviews for ${name}`);
  // Control: the turn starts on rung 1, the bot's own browser.
  expect(held.servers.browser, "no browser route was mounted").toBeDefined();
  expect(held.servers.browser.env?.MURAGE_BROWSER_TRANSPORT).toBeUndefined();
  return { bot, held };
};
/** The selected My Chrome (extension) mode, grant On, with a held owner turn whose task in the owner's Chrome is live. */
const ownersBrowserTurnFixture = async (name: string) => {
  setEngine("ok"); setExtension("paired");
  const bot = await createBot(name, {});
  expect((await api("POST", `/api/bots/${bot.id}/browser-extension`, { action: "connect" })).status).toBe(200);
  await selectOwnersBrowser(bot, "fixture_profile");
  expect((await api("PATCH", `/api/bots/${bot.id}`, { chrome: "on" })).status).toBe(200);
  const held = await holdTurn(bot, `look up the reviews for ${name}`);
  expect(held.servers.browser?.env?.MURAGE_BROWSER_TRANSPORT, "setup: the selected mode was not mounted").toBe("extension");
  return { bot, held };
};
const floorRead = async (servers: Record<string, any>, trigger: string, host: string) => {
  const response = await fetch(fixture.info.url + "/api/internal/unified-browser", { method: "POST",
    headers: { authorization: `Bearer ${turnSecret("MURAGE_CONTROL_TOKEN", servers.browser.env)}`, "content-type": "application/json" },
    body: JSON.stringify({ method: "murage/floor-read", params: { trigger, host } }) });
  return { status: response.status, text: await response.text() };
};
const routeLineOf = async (bot: any) => (await liveBot(bot.id)).tasks.find((t: any) => t.threadId === bot.threadId)?.routeLine;
const enableFixtureScreen = async (bot: any) => {
  expect((await api("PATCH", `/api/bots/${bot.id}`, computerFixtureFields({ computer: "local", hostComputerConsent: "allowed" }))).status).toBe(200);
};
const callFixtureScreen = async (servers: Record<string, any>, body: object) => {
  expect(servers.computer, "setup: the screen was mounted").toBeDefined();
  const response = await fetch(fixture.info.url + "/api/internal/host-computer", { method: "POST",
    headers: { authorization: `Bearer ${turnSecret("MURAGE_CONTROL_TOKEN", servers.computer.env)}`, "content-type": "application/json" },
    body: JSON.stringify(body) });
  return response.json();
};
const readFixtureScreen = async (servers: Record<string, any>) => {
  const result = await callFixtureScreen(servers, { method: "tools/call", params: { name: "health_report", arguments: {} } });
  expect(result, "setup: B11a allows the fixture screen read").toMatchObject({ content: [{ type: "text", text: "fixture screen ready" }] });
};
const chromeRecord = () => join(fixture.info.dataDir, "extension-mode.record");
const reachedChrome = (bindingId: string) => (existsSync(chromeRecord()) ? readFileSync(chromeRecord(), "utf8") : "").split("\n").filter((line) => line.startsWith(`${bindingId} `));

// MAIN-RULING :33132 (Sean :19484, :32647, :33019): the selected mode is the only route. The bot's own browser is selected, the grant is
// On and the extension is paired, and a rung-1 read hits a bot check: nothing binds the owner's Chrome, the next command stays in the bot's
// own browser and no "Used your browser" line is written. The bot reads the page and asks the owner to take control (computer-handover.ts).
// Base 07ce8bfbb9: RED at "SM1 bound" (the turn climbed into the owner's Chrome).
it("SM1 selected own browser: a bot check on a rung-1 read never moves the turn to the owner's Chrome; the next command stays in the bot's own browser", async () => {
  const { bot, held } = await climbFixture("Ladder climb check fixture", "on");
  try {
    const read = await floorRead(held.servers, "challenge", "ladder-check.test");
    expect(read.status, "setup: floor-read").toBe(200);
    expect(await botBindings(bot), "SM1 bound: the bot's own browser turn bound the owner's Chrome").toEqual([]);
    writeFileSync(chromeRecord(), "");
    const next = await command(held.servers);
    expect([next.status, await reachedAny(bot)], "SM1 next: the next command did not stay in the bot's own browser").toEqual([200, false]);
    expect(JSON.parse(read.text), "SM1 answer").toEqual({ climb: false });
    expect(await routeLineOf(bot), "SM1 line").toBeUndefined();
    expect((await liveBot(bot.id)).useMyChrome).not.toBe(true);
  } finally { rmSync(chromeRecord(), { force: true }); await endHeldTurn(bot); }
}, 120_000);

// ASTRA :16137 on q1026-browserbatch d0143d38b2 (owners: fix + witness = q1026-browserlaunch; ladder = q1025-browserladder; ruling = MAIN).
// A batch's next step reaches the route while the turn's running step is still in the bot's own browser, so it waits there (board :16068).
// The turn climbs to the owner's browser during that wait. The waiting step chose its transport before it waited; it must never run in
// the bot's own browser after the climb.

it("SM2 selected own browser: a login wall on a rung-1 read never moves the turn to the owner's Chrome", async () => {
  const { bot, held } = await climbFixture("Ladder climb login fixture", "on");
  try {
    await floorRead(held.servers, "login", "ladder-login.test");
    expect(await botBindings(bot), "SM2 bound: the bot's own browser turn bound the owner's Chrome").toEqual([]);
    expect(await routeLineOf(bot), "SM2 line").toBeUndefined();
  } finally { await endHeldTurn(bot); }
}, 120_000);

for (const [row, grant] of [["C3 grant never set", undefined], ["C4 grant Off", "off"]] as const) {
  it(`${row}: the same bot check does not climb; nothing is bound and the next command stays in the bot's own browser`, async () => {
    const { bot, held } = await climbFixture(`Ladder no climb ${grant ?? "unset"} fixture`, grant);
    writeFileSync(chromeRecord(), "");
    try {
      await floorRead(held.servers, "challenge", "ladder-check.test");
      await command(held.servers);
      expect(await botBindings(bot), "the turn climbed to the owner's browser without an On grant").toEqual([]);
      expect(readFileSync(chromeRecord(), "utf8")).toBe("");
      // An Off offers nothing; an unset grant offers the one-click OK instead (DESIGN-JOURNEY-1024 section 3, row unset; witness O1 below).
      if (grant === "off") expect(await routeLineOf(bot)).toBeUndefined();
    } finally { rmSync(chromeRecord(), { force: true }); await endHeldTurn(bot); }
  }, 120_000);
}


it("C6 a turn marked by anything but its own browsing (here another own route of the turn) does not climb on the same bot check", async () => {
  const { bot, held } = await climbFixture("Ladder climb edge fixture", "on", enableFixtureScreen);
  try {
    await command(held.servers);
    // Another own route of the same turn: its call marks the turn (outside tool, at that route's site), as an email read or a peer reply would.
    await readFixtureScreen(held.servers);
    await floorRead(held.servers, "challenge", "ladder-check.test");
    expect(await botBindings(bot), "a turn marked by another source climbed into the owner's browser").toEqual([]);
    expect(await routeLineOf(bot), "C6 no climb or screen route line").toBeUndefined();
  } finally { await endHeldTurn(bot); }
}, 120_000);



// Opus 32e11cd144 H1: ownerSteer is re-read on every command after a climb (index.ts ladderClimbStillAllowed), not only at the climb.

// OPUS :12428 M2: the floor-read used to run before the route listened for the request closing, so a proxy that had given up (its deadline,
// or its engine gone) still got a climbed turn it never learned of. Entry point: the same route; the proxy's request is dropped while the
// climb's bind waits in Chrome.

// r81 NEXT 3 (M2): the climb binds only a profile the owner chose, or the one Chrome profile that said hello. When the only profile that
// said hello is Edge (or Brave) and the owner chose none, the bind asks for setup and the turn stays on rung 1 (fail closed): no binding,
// nothing reaches the owner's browser, no climbed line, and the bot keeps the page result.
it("C11 a bot check when only an Edge profile said hello and the owner chose none: nothing is bound and the turn stays in the bot's own browser", async () => {
  const { bot, held } = await climbFixture("Ladder no climb edge only fixture", "on");
  setExtension("edge-only");
  writeFileSync(chromeRecord(), "");
  try {
    expect(((await api("GET", `/api/bots/${bot.id}/browser-extension`)).body.profiles as any[]).map((p) => p.browser)).toEqual(["edge"]);
    const read = await floorRead(held.servers, "challenge", "ladder-check.test");
    await command(held.servers);
    expect(await botBindings(bot), "the turn climbed into a browser profile the owner never chose").toEqual([]);
    expect(JSON.parse(read.text), `floor-read ${read.status}`).toEqual({ climb: false });
    expect(readFileSync(chromeRecord(), "utf8")).toBe("");
    expect(await routeLineOf(bot)).toBeUndefined();
  } finally { setExtension("paired"); rmSync(chromeRecord(), { force: true }); await endHeldTurn(bot); }
}, 120_000);

// ASTRA 6d9c9765eb High (n4:12590, r84 NEXT 2 / D13): the climb's fresh bind saved its record, then sent the bind to the owner's Chrome
// without asking its caller again, so Off written during that save still opened a task in Chrome (C10 only covers a bind already in Chrome).

// q1026-browser-offer (B1 of MAIN-RULING BROWSER SWARM, n4:13493; DESIGN-JOURNEY-1024 sections 0C, 2 "Stickiness", 3, 5). Owners: offer line,
// one-click OK, Undo, stickiness and these witnesses = q1026-browser-offer; the climb itself = q1025-browserladder; rulings = MAIN.
// Entry points: the live turn's browser route (murage/floor-read, then a command), the bot PATCH on the desktop app, the next owner
// message of the same thread (POST /api/bots/:id/messages, mounted servers read from the fake engine's dump).
// MAIN-RULING :33132: the offer to move a blocked own-browser turn into the owner's browser is a cross-mode route too; none is offered.
it("O1 grant never set: a bot check on a rung-1 read climbs nothing and offers no move to the owner's browser", async () => {
  const { bot, held } = await climbFixture("Ladder offer fixture");
  try {
    expect(JSON.parse((await floorRead(held.servers, "challenge", "ladder-offer.test")).text)).toEqual({ climb: false });
    expect(await botBindings(bot), "an unset grant climbed into the owner's browser").toEqual([]);
    expect(await routeLineOf(bot), "O1 an offer to use the owner's browser was shown").toBeUndefined();
  } finally { await endHeldTurn(bot); }
}, 120_000)


it("O1c a turn marked by another source (not steered by the owner) gets no offer on the same bot check", async () => {
  const { bot, held } = await climbFixture("Ladder offer edge fixture", undefined, enableFixtureScreen);
  try {
    await command(held.servers);
    await readFixtureScreen(held.servers);
    await floorRead(held.servers, "challenge", "ladder-offer.test");
    expect(await routeLineOf(bot), "O1c an edge turn offered the owner's browser").toBeUndefined();
  } finally { await endHeldTurn(bot); }
}, 120_000);



it("O2c Off clears the screen half; Undo never lifts an Off, not even from the desktop app (Opus self-review H1: a Cloud home's phone reaches this route)", async () => {
  const bot = await createBot("Ladder undo off fixture", {});
  expect((await api("PATCH", `/api/bots/${bot.id}`, { chrome: "on" })).status).toBe(200);
  expect((await liveBot(bot.id)).screenWithBrowser, "O2c On did not store the screen half").toBe(true);
  expect((await api("PATCH", `/api/bots/${bot.id}`, { chrome: "off" })).status).toBe(200);
  expect([(await liveBot(bot.id)).chrome, (await liveBot(bot.id)).screenWithBrowser], "O2c Off kept the screen half").toEqual(["off", undefined]);
  const undo = await api("PATCH", `/api/bots/${bot.id}`, { chrome: null });
  expect([undo.status, (await liveBot(bot.id)).chrome], "O2c an Undo lifted the owner's Off").toEqual([409, "off"]);
  // An Undo is its own write: combined with another key it is refused, so no other key's awaits can let an Off land before it (Astra pass 2).
  expect((await api("PATCH", `/api/bots/${bot.id}`, { chrome: null, purpose: "fixture" })).status, "O2c a compound Undo was accepted").toBe(400);
  // ...and one body that declines the screen and turns On stores On only (the declined answer wins in the same write).
  expect((await api("PATCH", `/api/bots/${bot.id}`, { chrome: "on", hostComputerConsent: "declined" })).status).toBe(200);
  expect([(await liveBot(bot.id)).chrome, (await liveBot(bot.id)).screenWithBrowser], "O2c a same-body declined consent stored the screen half").toEqual(["on", undefined]);
}, 60_000);

it("O2d a stale offer (still showing on another desktop after the owner set Off) never lifts the Off; only the Settings switch does (Astra p3)", async () => {
  const bot = await createBot("Ladder stale offer fixture", {});
  expect((await api("PATCH", `/api/bots/${bot.id}`, { chrome: "off" })).status).toBe(200);
  const stale = await api("PATCH", `/api/bots/${bot.id}`, { chrome: "on", via: "offer" });
  const after = await liveBot(bot.id);
  expect([stale.status, after.chrome, after.screenWithBrowser], "O2d a stale offer click lifted the owner's Off").toEqual([409, "off", undefined]);
  // The offer is its own write, as the Undo is (no other key's awaits before the write).
  expect((await api("PATCH", `/api/bots/${bot.id}`, { chrome: "on", via: "offer", purpose: "fixture" })).status, "O2d a compound offer was accepted").toBe(400);
  expect((await liveBot(bot.id)).chrome, "O2d a compound offer lifted the Off").toBe("off");
  // The Settings switch (no via) is the way to lift an Off.
  expect((await api("PATCH", `/api/bots/${bot.id}`, { chrome: "on" })).status).toBe(200);
  expect((await liveBot(bot.id)).chrome, "O2d the Settings switch could not lift the Off").toBe("on");
}, 60_000);

it("O5 Off works anywhere: the paired phone turns the grant Off (POST browser-off): Off only, the screen half gone, the task it allowed stopped at the write (MAIN-RULING n4:13577)", async () => {
  // MAIN-RULING :33132: the task Off stops is the selected My Chrome (extension) mode's own, no longer a climbed one.
  const { bot } = await ownersBrowserTurnFixture("Ladder phone off fixture");
  try {
    const [binding] = await botBindings(bot);
    expect(binding?.state).toBe("active");
    // The route writes chrome=off whatever the body says: it can only take access away.
    const off = await api("POST", `/api/bots/${bot.id}/browser-off`, { chrome: "on" }, pairedPhone);
    expect(off.status, "O5 the paired phone could not turn the browser Off").toBe(200);
    const after = await liveBot(bot.id);
    expect([after.chrome, after.screenWithBrowser], "O5 the phone's Off was not stored as Off only").toEqual(["off", undefined]);
    expect((await botBindings(bot)).map((b) => b.state), "O5 the phone's Off left the allowed task running (stopped and forgotten, :17654)").toEqual([]);
    // Turning it on stays on the desktop app: the phone still cannot reach the PATCH.
    expect((await api("PATCH", `/api/bots/${bot.id}`, { chrome: "on" }, pairedPhone)).status).toBe(403);
    expect((await liveBot(bot.id)).chrome).toBe("off");
  } finally { await endHeldTurn(bot); }
}, 120_000);

it("O5b a hidden bot answers the paired phone's Off as missing (404) and nothing is written (route-policy conversationSubject)", async () => {
  setEngine("ok");
  const bot = await createBot("Ladder phone hidden fixture", { chrome: "on" });
  expect((await api("PATCH", `/api/bots/${bot.id}`, { hidden: true })).status).toBe(200);
  expect((await api("POST", `/api/bots/${bot.id}/browser-off`, {}, pairedPhone)).status, "O5b the phone reached a hidden bot").toBe(404);
  expect((await liveBot(bot.id)).chrome).toBe("on");
}, 60_000);

/** Q3 design section 5 (E3, ASTRA d7e9ef4c10 n4:13988): the request's first command sent through the turn's REAL spawned proxy
 *  (turnProxy, end of file), which asks its ONE murage/floor-read { trigger: "sticky" } itself before it sends the command. Memory stays
 *  ACTIVE (the real frame). Returns the server's answer to that sticky read as the proxy got it ("no sticky read" when the proxy sent none),
 *  whether the command reached the owner's Chrome (any binding of the bot), whether the bot's own browser served it (200), and whether the
 *  server refused it (403). The fixture's Chrome records every request that reaches it but serves no page, so a command there is proven by
 *  the record, not its status. Every later command that decides a row (K14's refused one, Q3r's and K17's after a recall) is proxyCommand. */
const carryOn = async (bot: any, servers: Record<string, any>) => {
  writeFileSync(chromeRecord(), "");
  const next = await proxyCommand(servers);
  let climb: unknown;
  try { climb = (JSON.parse(next.sticky?.text ?? "") as { climb?: unknown }).climb; }
  catch { climb = next.sticky ? `${next.sticky.status}` : "no sticky read"; }
  const reached = await reachedAny(bot);
  rmSync(chromeRecord(), { force: true });
  return { climb, reached, ownServed: !reached && next.status === 200, refused: next.status === 403 };
};
// command() (a direct POST with the turn's token) stays for the L rows and for setup; the S, K and Q rows' decisive commands go through E3
// (design section 6: "the decisive first command of every S, K and Q row is sent through E3").
// MAIN-RULING :33132 (Sean :19484, :32647, :33019) removed every route from the bot's own browser into the owner's Chrome: the climb on a
// rung-1 read (T1/T2), the carry-on of a climbed request (sticky), the offer's one-click move and T3a. The rows whose premise was one of
// those routes are removed with them, because their setup can no longer happen: BB1026-W4, C5, C7-C10, C12, O1b, O2, O2b, K6, K8, K9r, K9o,
// K9s, K13-K17, S1p, S1f, S2, S2b, P1, Q3r (all), X1, X2, X2b, T3a-m. SM1-SM6 below and O1 now witness that no such route remains; the
// selected modes keep their own controls (L1, L2, BF-C3, C3/C4, O5, O6, T3a-g, T3a-p).
// MAIN-RULING :33132 carried state: before this fix the request that ended climbed (a bot check, then a command) recorded the carry-on,
// and the next owner request's sticky read through the real spawned proxy started it in the owner's Chrome. Now the next request's first
// command stays in the bot's own browser. Base 07ce8bfbb9: RED at "SM3 carried" ({ climb: true, reached: true }).
it("SM3 selected own browser: the request after a bot check does not carry on in the owner's Chrome; its first command stays in the bot's own browser", async () => {
  const { bot, held } = await climbFixture("Ladder sticky fixture", "on");
  try {
    await floorRead(held.servers, "challenge", "ladder-sticky.test");
    await command(held.servers);
  } finally { rmSync(chromeRecord(), { force: true }); await endHeldTurn(bot); }
  for (const label of ["and now the second page of reviews", "and the third page of reviews"]) {
    const next = await holdTurn(bot, label);
    try {
      expect(await carryOn(bot, next.servers), `SM3 carried: ${label} carried on in the owner's Chrome`).toEqual({ climb: false, reached: false, ownServed: true, refused: false });
      expect(await botBindings(bot), "SM3 bound").toEqual([]);
    } finally { await endHeldTurn(bot); }
  }
}, 240_000);





it("O6 Off works while the bot runs two threads: the paired phone's Off is stored and stops the allowed task, never 409 'stop this bot's threads' (ASTRA n4:13669)", async () => {
  const { bot } = await ownersBrowserTurnFixture("Ladder phone off busy fixture");
  const sibling = (await api("POST", `/api/bots/${bot.id}/tasks`, { title: "Second thread" })).body.task;
  const other = { ...bot, threadId: sibling.threadId };
  try {
    expect((await botBindings(bot)).map((b) => b.state), "setup: the selected mode's task is live").toEqual(["active"]);
    expect((await api("POST", `/api/bots/${bot.id}/messages`, { text: "__fixture_hold_authority__ and the other thread's question", threadId: other.threadId })).status).toBe(202);
    // Control: once both threads hold a direct run, a shared-settings write is refused (index.ts "Stop this bot's threads").
    await expect.poll(async () => (await api("PATCH", `/api/bots/${bot.id}`, { composio: false })).status, { timeout: 20_000 }).toBe(409);
    const off = await api("POST", `/api/bots/${bot.id}/browser-off`, {}, pairedPhone);
    expect([off.status, (await liveBot(bot.id)).chrome], "O6 the phone's Off was refused while two threads ran").toEqual([200, "off"]);
    expect((await botBindings(bot)).map((b) => b.state), "O6 the Off left the allowed task running (stopped and forgotten, :17654)").toEqual([]);
  } finally { await endHeldTurn(other); await endHeldTurn(bot); }
}, 120_000);




// Q3 design section 5, E3 (rows X1, X2): the turn's REAL proxy (drivers/unified-browser-proxy.ts) spawned over stdio with the held turn's own
// browser env, its MURAGE_CONTROL_URL pointed at a local forwarder in front of the booted server. The forwarder records every request and can
// lose one: "after" drops the connection once the server has answered (the server already bound the task), "before" drops it unsent.
// The turn token comes from a credential file the test rewrites, as a warm proxy reads each new turn's token (turn-credential.ts).
const REAL_PROXY = fileURLToPath(new URL("./drivers/unified-browser-proxy.ts", import.meta.url));
type Forwarded = { method?: string; trigger?: string; name?: string; status?: number; text?: string };
const forwarder = async (lose: (call: Forwarded, nth: number) => "after" | "before" | undefined = () => undefined) => {
  const seen: Forwarded[] = [];
  const server = createServer(async (req, res) => {
    let input = ""; for await (const chunk of req) input += chunk;
    const parsed = JSON.parse(input || "{}") as { method?: string; params?: { trigger?: string; name?: string } };
    const call: Forwarded = { method: parsed.method, trigger: parsed.params?.trigger, name: parsed.params?.name };
    seen.push(call);
    const fault = lose(call, seen.filter((c) => c.method === call.method && c.trigger === call.trigger).length);
    if (fault === "before") { req.socket.destroy(); return; }
    const upstream = await fetch(fixture.info.url + req.url, { method: "POST", headers: { authorization: String(req.headers.authorization), "content-type": "application/json" }, body: input });
    const text = await upstream.text(); call.status = upstream.status; call.text = text;
    if (fault === "after") { req.socket.destroy(); return; }
    res.writeHead(upstream.status, { "content-type": upstream.headers.get("content-type") ?? "application/json" }); res.end(text);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const sticky = () => seen.filter((c) => c.method === "murage/floor-read" && c.trigger === "sticky").length;
  const commands = () => seen.filter((c) => c.method === "tools/call").length;
  return { seen, sticky, commands, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: () => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }) };
};
const realProxy = async (servers: Record<string, any>, url: string, extra: Record<string, string> = {}) => {
  const dir = mkdtempSync(join(tmpdir(), "ladder-real-proxy-")); const cred = join(dir, "cred.json");
  const turn = (env: Record<string, string>) => writeFileSync(cred, JSON.stringify({ unifiedBrowser: { MURAGE_CONTROL_TOKEN: turnSecret("MURAGE_CONTROL_TOKEN", env) } }));
  turn(servers.browser.env);
  const child = await spawnBoundProxy("unifiedBrowser", process.execPath, [REAL_PROXY], {
    env: { ...servers.browser.env, MURAGE_CONTROL_URL: url, MURAGE_CRED_FILE: cred, MURAGE_CRED_SERVER: "unifiedBrowser", ...extra }, stdio: ["pipe", "pipe", "inherit"] });
  const waiting = new Map<number, (reply: any) => void>();
  createInterface({ input: child.stdout }).on("line", (line) => { const reply = JSON.parse(line); waiting.get(reply.id)?.(reply); });
  const closed = new Promise<any>((resolve) => child.once("close", () => resolve({ closed: true })));
  let id = 0;
  const call = (name: string, args: object = {}) => {
    const n = ++id;
    const reply = new Promise<any>((resolve) => waiting.set(n, resolve));
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: n, method: "tools/call", params: { name, arguments: args } })}\n`);
    return Promise.race([reply, closed]);
  };
  return { child, call, nextTurn: (servers2: Record<string, any>) => turn(servers2.browser.env),
    close: async () => { child.kill(); await closed; rmSync(dir, { recursive: true, force: true }); } };
};
const reachedAny = async (bot: any) => (await botBindings(bot)).some((b) => reachedChrome(b.bindingId).length > 0);
const textOf = (reply: any) => String(reply?.result?.content?.[0]?.text ?? JSON.stringify(reply));


// X1b: on a request that carries on, the climb itself already stops a second read; only a request answered "no" shows the one-read-per-token rule.
it("X1b a request that does not carry on: the real proxy asks ONE sticky read for its two commands, and both stay in the bot's own browser", async () => {
  const { bot, held } = await climbFixture("Ladder sticky proxy no carry fixture", "on");
  const fwd = await forwarder();
  const proxy = await realProxy(held.servers, fwd.url);
  try {
    writeFileSync(chromeRecord(), "");
    await proxy.call("agent_browser_snapshot");
    await proxy.call("agent_browser_snapshot");
    expect(fwd.sticky(), "X1b the proxy asked the sticky read again on the same turn token").toBe(1);
    expect([fwd.commands(), await reachedAny(bot)], "X1b the commands did not stay in the bot's own browser").toEqual([2, false]);
  } finally { rmSync(chromeRecord(), { force: true }); await proxy.close(); await fwd.close(); await endHeldTurn(bot); }
}, 240_000);





// T3a (DESIGN-JOURNEY-1024 section 2, MAIN-RULING n4:13486 D): at admission the bot's own browser cannot start. Entry point: the owner's
// message (POST /api/bots/:id/messages) through the turn's browser admission. Placed before the L rows for the same reason as the C rows.
const ownBrowserBrokenFixture = async (name: string, grant?: "on") => {
  setEngine("hang"); setExtension("paired");
  const bot = await createBot(name, {});
  expect((await api("POST", `/api/bots/${bot.id}/browser-extension`, { action: "connect" })).status).toBe(200);
  if (grant) expect((await api("PATCH", `/api/bots/${bot.id}`, { chrome: grant })).status).toBe(200);
  expect((await liveBot(bot.id)).useMyChrome).not.toBe(true);
  return bot;
};
// MAIN-RULING :33132: the bot's own browser cannot start (On + paired): the turn never binds the owner's Chrome; it gets no web route for
// this turn and the stored selection stays its own browser. Base 07ce8bfbb9: RED at "SM4 transport" (the turn got the owner's browser).
it("SM4 selected own browser didn't start: On + paired -> the turn never binds the owner's Chrome", async () => {
  const bot = await ownBrowserBrokenFixture("Ladder own broken fixture", "on");
  const held = await holdTurn(bot, "find the opening hours of the museum");
  try {
    expect(held.servers.browser?.env?.MURAGE_BROWSER_TRANSPORT, "SM4 transport: the turn got the owner's browser").toBeUndefined();
    expect(await botBindings(bot), "SM4 bound").toEqual([]);
    expect((await routeLineOf(bot))?.state, "SM4 line").not.toBe("climbed");
    expect((await liveBot(bot.id)).useMyChrome).not.toBe(true);
  } finally { await endHeldTurn(bot); }
}, 120_000);
// r99 NEXT 9 (Astra db6aafb5d6 pass 2): T3a on a second own-start code. The engine path the app points at is a folder, not a file,
// so the engine check fails at admission on every platform (browser-engine.ts resolveAgentBrowserBinary -> index.ts ownBrowserIntegration
// 'builtin_check_failed'). Not a chmod: win32 checks R_OK only, so a chmod would not fail it there (Astra e50a703b89).
// builtin_missing is packaged-only and browser_sandbox_enable needs a Linux sandbox refusal: neither is reachable in this fixture.
// Before T3a-g: a completed turn leaves a download span, so a later new bot's workspace starts its turn marked (D8) and never climbs.
// The Retry control on the same route: the failed built-in browser keeps the existing try-again line (browser-ladder.ts admissionRouteLine).
it("SM5 the bot's own engine check failed: On + paired -> no owner's Chrome; the line offers Try again", async () => {
  const bot = await ownBrowserBrokenFixture("Ladder own check failed fixture", "on");
  const binary = join(fixture.info.dataDir, "fake-agent-browser");
  renameSync(binary, binary + ".away");
  mkdirSync(binary);
  try {
    const turn = await runTurn(bot, "find the opening hours of the aquarium");
    expect(turn.servers.browser?.env?.MURAGE_BROWSER_TRANSPORT, "SM5 transport: the turn got the owner's browser").toBeUndefined();
    expect(await botBindings(bot), "SM5 bound").toEqual([]);
    expect(turn.routeLine, "SM5 retry line").toEqual({ state: "no-web", rung: 0, code: "builtin_check_failed", text: "Ladder own check failed fixture's browser didn't start, so Ladder own check failed fixture answered without the web.", button: "try-again" });
  } finally { rmSync(binary, { recursive: true, force: true }); renameSync(binary + ".away", binary); }
}, 120_000);
it("T3a-g guard: the same broken browser with the grant unset never reaches the owner's browser and says so", async () => {
  const bot = await ownBrowserBrokenFixture("Ladder own broken unset fixture");
  const turn = await runTurn(bot, "find the opening hours of the gallery");
  expect(turn.servers.browser).toBeUndefined();
  expect(await botBindings(bot)).toEqual([]);
  // (A check note shown for the slow engine leaves no no-web line here today, browser-check-state.ts:174-175: NEXT.md, not this row.)
  expect(turn.routeLine?.state).not.toBe("climbed");
}, 60_000);
// ASTRA db6aafb5d6 High (n4:13533) 2: the room admission (index.ts browserIntegration from the room member turn) reaches T3a too. Entry
// point: the owner's room message (POST /api/groups/:id/messages).
it("SM6 the same broken browser in a room: the owner's room message never binds the owner's Chrome", async () => {
  const bot = await ownBrowserBrokenFixture("Ladder own broken room fixture", "on");
  const made = await api("POST", "/api/groups", { name: "Ladder own broken room", memberIds: [bot.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: bot.id } } });
  expect(made.status, JSON.stringify(made.body)).toBe(201);
  const room = made.body.group;
  rmSync(fixture.fixtureDumpPath, { force: true });
  expect((await api("POST", `/api/groups/${room.id}/messages`, { text: "__fixture_hold_authority__ find the opening hours of the zoo" })).status).toBe(202);
  await expect.poll(() => JSON.stringify(dump()?.prompt ?? "").includes("opening hours of the zoo"), { timeout: 20_000 }).toBe(true);
  const servers = (dump()?.mcpConfig?.mcpServers ?? {}) as Record<string, any>;
  try {
    expect(servers.agents?.env?.MURAGE_THREAD_ID, "the held turn is not the room's").toBe(room.threadId);
    expect(servers.browser?.env?.MURAGE_BROWSER_TRANSPORT, "SM6 transport: the room turn got the owner's browser").toBeUndefined();
    expect((await botBindings(bot)).filter((b) => b.threadId === room.threadId), "SM6 bound").toEqual([]);
  } finally {
    rmSync(chromeRecord(), { force: true });
    expect((await api("POST", `/api/groups/${room.id}/interrupt`, {})).status).toBe(200);
    await expect.poll(async () => (await api("GET", "/api/bots")).body.groups.find((g: any) => g.id === room.id)?.busyBotId ?? null, { timeout: 20_000 }).toBeNull();
  }
}, 120_000);
// ASTRA db6aafb5d6 High (n4:13533) 1: the owner-steer term of the T3a gate (index.ts `wanted`) on its own. Everything is as in T3a (grant On,
// paired, the bot's own browser broken) but the turn is one another bot asked for (POST /api/internal/ask-bot), not the owner's own turn.
it("T3a-p guard: a turn another bot asked for, with the same broken browser and the grant On, never binds the owner's browser", async () => {
  const bot = await ownBrowserBrokenFixture("Ladder own broken asked fixture", "on");
  const source = await createBot("Ladder asking source fixture", {});
  const asking = await holdTurn(source, "ask the other bot about the aquarium");
  try {
    const auth = { authorization: `Bearer ${asking.servers.agents.env.MURAGE_COMMS_TOKEN}` };
    rmSync(fixture.fixtureDumpPath, { force: true });
    // Not awaited here: ask-bot answers only when the asked turn ends or its wait runs out (index.ts ASK_BOT_TIMEOUT_MS), and the asked
    // turn is held, so the mount and the bindings are read while that turn is still live.
    const asking2 = api("POST", "/api/internal/ask-bot", { fromBotId: source.id, fromThreadId: source.threadId, toBotId: bot.id, message: "__fixture_hold_authority__ find the opening hours of the aquarium" }, auth);
    // A RED run interrupts the asked turn in finally, and ask-bot then answers in plain words: never an unhandled rejection.
    asking2.catch(() => undefined);
    await expect.poll(() => JSON.stringify(dump()?.prompt ?? "").includes("opening hours of the aquarium"), { timeout: 20_000 }).toBe(true);
    const servers = (dump()?.mcpConfig?.mcpServers ?? {}) as Record<string, any>;
    expect([servers.agents?.env?.MURAGE_BOT_ID, servers.agents?.env?.MURAGE_THREAD_ID !== source.threadId], "the dump read is not the asked bot's turn").toEqual([bot.id, true]);
    expect((await liveBot(bot.id)).tasks.some((t: any) => t.busy && t.threadId === servers.agents?.env?.MURAGE_THREAD_ID), "the asked turn is not live while it is read").toBe(true);
    expect.soft(servers.browser?.env?.MURAGE_BROWSER_TRANSPORT, "a turn another bot asked for got the owner's browser").toBeUndefined();
    expect(await botBindings(bot), "a turn another bot asked for bound the owner's browser").toEqual([]);
    const asked = await asking2;
    expect(asked.status, JSON.stringify(asked.body)).toBe(200);
  } finally {
    await endHeldTurn(source);
    for (const task of (await liveBot(bot.id)).tasks.filter((t: any) => t.busy)) await api("POST", `/api/bots/${bot.id}/interrupt`, { threadId: task.threadId });
  }
}, 120_000);

// MAIN-RULING 2026-12-16T06:28:43Z :32647 (Sean's rule of 2026-12-09) replaces the T3 step-down: "no step-down to its own browser".
// The owner's browser not connected keeps its tools; the first command shows ONE Connect card and answers that the owner's browser is
// not connected; once it connects, the same turn's next command reaches the owner's Chrome (no restart). Base f7b335576e: RED at "L1 mount".
it("L1 no step-down: the owner's browser not connected keeps its tools, one Connect card, and the same turn uses it once connected", async () => {
  setEngine("ok"); setExtension("none");
  const bot = await createBot("Ladder stepdown fixture", {});
  await selectOwnersBrowser(bot, "fixture_profile");
  const held = await holdTurn(bot, "check my order on the shop site");
  try {
    expect(held.servers.browser?.env?.MURAGE_BROWSER_TRANSPORT, "L1 mount: the owner's browser tools, not the bot's own").toBe("extension");
    expect(await unavailableNotes(bot.threadId), "L1 no card before a browser command").toEqual([]);
    for (const n of [1, 2]) {
      const refused = await command(held.servers);
      expect([refused.status, JSON.parse(refused.text).error], `L1 command ${n}: not connected`).toEqual([409, "The owner's browser is not connected right now."]);
    }
    expect(await unavailableNotes(bot.threadId), "L1 one Connect card for the turn").toHaveLength(1);
    expect(await liveBindings(bot), "L1 nothing bound while not connected").toEqual([]);
    setExtension("paired");
    writeFileSync(chromeRecord(), "");
    await command(held.servers);
    const [bound] = await liveBindings(bot);
    expect(reachedChrome(bound?.bindingId ?? "none").length, "L1 connected: the same turn's command reached the owner's Chrome").toBeGreaterThan(0);
  } finally { setExtension("paired"); await endHeldTurn(bot); }
}, 90_000);

it("browsermode extension capacity: the second bot reports the occupied extension without taking the first bot's browser", async () => {
  setEngine("ok"); setExtension("paired");
  const holder = await createBot("Browser holder fixture", {});
  const next = await createBot("Browser second fixture", {});
  expect((await api("POST", `/api/bots/${holder.id}/browser-extension`, { action: "connect" })).status).toBe(200);
  for (const bot of [holder, next]) await selectOwnersBrowser(bot, "fixture_profile");
  const capacity = join(fixture.info.dataDir, "extension-mode.capacity-fixture");
  const strict = join(fixture.info.dataDir, "extension-mode.unknown-refused");
  let proxy: Awaited<ReturnType<typeof realProxy>> | undefined;
  const first = await holdTurn(holder, "Hold the extension on the first dashboard");
  try {
    const [bound] = await liveBindings(holder);
    expect(bound?.bindingId).toBeDefined();
    writeFileSync(capacity, bound.bindingId);
    writeFileSync(strict, "");
    writeFileSync(chromeRecord(), "");
    const second = await holdTurn(next, "Read the second dashboard");
    expect(second.servers.browser?.env?.MURAGE_BROWSER_TRANSPORT).toBe("extension");
    proxy = await realProxy(second.servers, fixture.info.url);
    expect(await unavailableNotes(next.threadId)).toEqual([]);
    for (const _ of [1, 2]) {
      expect(textOf(await proxy.call("agent_browser_snapshot")), "the connected extension reports capacity to the second bot")
        .toBe("Murage for Chrome is holding as many browser tasks as it can. The owner can stop one in the extension side panel.");
    }
    const notes = await unavailableNotes(next.threadId);
    expect(notes).toEqual([expect.stringContaining("browser-cause:binding_capacity")]);
    chatStore.bots = [await liveBot(next.id)];
    const card = await drawNote({ reason: browserUnavailableReason(notes[0])!, botId: next.id, botName: next.name });
    expect(card).not.toContain("<details");
    expect(card.match(/<button/gu)).toHaveLength(1);
    expect(card).toContain("Stop a task in the side panel");
    expect((await liveBindings(holder))[0]?.bindingId).toBe(bound.bindingId);
    await command(first.servers);
    expect(reachedChrome(bound.bindingId).length, "the first bot still reaches its own extension binding").toBeGreaterThan(0);
    expect((await api("POST", `/api/bots/${holder.id}/browser-extension`, { action: "stop", bindingId: bound.bindingId })).status).toBe(200);
    await proxy.call("agent_browser_snapshot");
    const [recovered] = await liveBindings(next);
    expect(reachedChrome(recovered?.bindingId ?? "missing").length, "the second bot reaches Chrome as soon as the slot frees").toBeGreaterThan(0);
  } finally {
    await proxy?.close();
    rmSync(capacity, { force: true });
    rmSync(strict, { force: true });
    await endHeldTurn(holder);
    if ((await liveBot(next.id)).tasks.some((task: any) => task.busy)) await endHeldTurn(next);
  }
}, 90_000);

it("browsermode Cloud home: a disconnected extension offers one way to set it up after an owner browse", async () => {
  const origin = "https://home.example.test";
  const cloud = await launchVerificationServer({}, undefined, {
    cloud: { publicOrigin: origin, bootstrapSecret: "fixture-browsermode-bootstrap-value" },
    instrumentationSource: instrumentation + `
      const control = await import(${JSON.stringify(new URL("./cloud-home/control-state-verification.fixture.mjs", import.meta.url).href)});
      control.installVerificationControl(${JSON.stringify(origin)});
      const { BUILT_IN_DRIVERS } = await import(${JSON.stringify(new URL("./drivers/builtIn.ts", import.meta.url).href)});
      const { makeLateTerminalDriver } = await import(${JSON.stringify(new URL("./testing/fake-late-terminal-driver.ts", import.meta.url).href)});
      const driver = makeLateTerminalDriver();
      const index = BUILT_IN_DRIVERS.findIndex(candidate => candidate.driverKind === "fuigoAgent");
      BUILT_IN_DRIVERS[index] = { ...driver, driverKind: "fuigoAgent", async create(input) {
        const instance = await driver.create(input);
        return { ...instance, driverKind: "fuigoAgent", adapter: {
          ...instance.adapter, provider: "fuigoAgent",
          onEvent(listener) { return instance.adapter.onEvent((event, source) => listener({ ...event, provider: "fuigoAgent" }, source)); },
          async sendTurn(turn) {
            fs.writeFileSync(path.join(dataDir, "cloud-browser-mount.json"), JSON.stringify(turn.integrations?.browser ?? null), { mode: 0o600 });
            return instance.adapter.sendTurn(turn);
          },
        } };
      } };
      const configFile = path.join(dataDir, "config.json");
      const config = JSON.parse(fs.readFileSync(configFile, "utf8"));
      config.instances.verification = { driver: "fuigoAgent", environment: { FAKE_LATE_REPLY_DELAY_MS: "60000" } };
      fs.writeFileSync(configFile, JSON.stringify(config));
    `,
  });
  let proxy: Awaited<ReturnType<typeof realProxy>> | undefined;
  try {
    const db = new DatabaseSync(join(cloud.info.dataDir, "messages.db"));
    let token: string;
    try {
      const sessions = new CloudSessions(db, undefined, origin);
      db.exec("PRAGMA busy_timeout=5000");
      db.prepare("INSERT OR IGNORE INTO cloud_meta VALUES ('account','fixture-owner')").run();
      const device = randomUUID();
      const key = generateKeyPairSync("ec", { namedCurve: "prime256v1" }).publicKey.export({ type: "spki", format: "pem" }).toString();
      db.prepare("INSERT INTO cloud_devices (id,account,scope,publicKey,assertionKey,revoked,addedAt,lastSeenAt) VALUES (?,?,'owner-desktop',?,?,0,?,?)")
        .run(device, "fixture-owner", key, key, Date.now(), Date.now());
      token = sessions.issue(device).accessToken;
    } finally { db.close(); }
    const call = (method: string, path: string, body?: unknown) => new Promise<{ status: number; body: any }>((resolve, reject) => {
      const encoded = body === undefined ? undefined : JSON.stringify(body);
      const req = request(cloud.info.url + path, { method, headers: {
        host: "home.example.test", origin, authorization: `Bearer ${token}`, "content-type": "application/json",
        ...(encoded ? { "content-length": String(Buffer.byteLength(encoded)) } : {}),
      } }, res => {
        let value = "";
        res.setEncoding("utf8").on("data", chunk => { value += chunk; });
        res.on("end", () => { try { resolve({ status: res.statusCode!, body: JSON.parse(value) }); } catch (error) { reject(error); } });
      });
      req.on("error", reject);
      req.end(encoded);
    });
    const made = await call("POST", "/api/bots", { name: "Cloud browser fixture", modelSelection: { instanceId: "verification", model: "late-1" } });
    expect(made.status).toBe(201);
    const bot = made.body.bot;
    const route = `/api/bots/${bot.id}`;
    const preview = await call("GET", `${route}/browser-choice/preview?mode=chrome-extension`);
    expect(preview.status).toBe(200);
    expect((await call("PATCH", route, { useMyChrome: true, browserTransport: "extension", baseRevision: preview.body.baseRevision,
      disclosureKey: preview.body.disclosure.disclosureKey })).status).toBe(200);
    expect((await call("POST", `${route}/messages`, { threadId: bot.threadId, text: "Read the Cloud dashboard" })).status).toBe(202);
    const mountFile = join(cloud.info.dataDir, "cloud-browser-mount.json");
    await expect.poll(() => existsSync(mountFile), { timeout: 20_000 }).toBe(true);
    const browser = JSON.parse(readFileSync(mountFile, "utf8"));
    expect(browser?.env.MURAGE_BROWSER_TRANSPORT).toBe("extension");
    const notes = async () => ((await call("GET", `/api/threads/${bot.threadId}/messages?limit=200`)).body.messages as any[])
      .map(row => browserUnavailableReason(row.tool?.name)).filter(Boolean);
    expect(await notes()).toEqual([]);
    proxy = await realProxy({ browser }, cloud.info.url);
    for (const _ of [1, 2]) expect(textOf(await proxy.call("agent_browser_snapshot"))).toBe("The owner's browser is not connected right now.");
    const [note, ...rest] = await notes();
    expect(rest).toEqual([]);
    expect(note).toContain("browser-cause:browser_extension_setup_required");
    chatStore.bots = [(await call("GET", route)).body.bot];
    const card = await drawNote({ reason: note!, botId: bot.id, botName: bot.name });
    expect(card, "the one Cloud extension action opens the setup").toMatch(/<button[^>]*>Set it up<\/button>/u);
    expect(card.match(/<button/gu)).toHaveLength(1);
  } finally { await proxy?.close(); await cloud.close(); }
}, 90_000);

// MAIN-RULING :32647, disconnected in the middle: a turn on the selected owner's browser whose task the owner replaced (Stop, then New task)
// is refused at its next command, never served by the bot's own browser (as C8 for a climbed turn). A regression row, not a fix witness: green
// on base f7b335576e too, because the bot's own browser has no session under the binding's key and refuses (browser-control.ts entry).
it("L1b a turn on the owner's browser whose task is gone mid-turn is refused, never served by the bot's own browser", async () => {
  setEngine("ok"); setExtension("paired");
  const bot = await createBot("Ladder midturn loss fixture", {});
  expect((await api("POST", `/api/bots/${bot.id}/browser-extension`, { action: "connect" })).status).toBe(200);
  await selectOwnersBrowser(bot, "fixture_profile");
  const held = await holdTurn(bot, "read my inbox page then the next one");
  try {
    expect(held.servers.browser?.env?.MURAGE_BROWSER_TRANSPORT, "setup: the turn is on the owner's browser").toBe("extension");
    const [binding] = await liveBindings(bot);
    expect(binding?.bindingId, "setup: no live binding").toBeDefined();
    expect((await api("POST", `/api/bots/${bot.id}/browser-extension`, { action: "stop", bindingId: binding.bindingId })).status).toBe(200);
    expect((await api("POST", `/api/bots/${bot.id}/browser-extension`, { action: "newtask", bindingId: binding.bindingId })).status).toBe(200);
    const next = await command(held.servers);
    expect(next.text, "L1b own browser: the turn fell back to the bot's own browser").not.toContain("Fixture page");
    expect(next.status).toBe(409);
  } finally { await endHeldTurn(bot); }
}, 120_000);

// LEDGER B06 / ASTRA 039de9df21 H1 (q1026-browser-ui r5): Install, then Authorize connection. One Chrome profile said hello and the
// extension is connected, but the owner never authorized it (no stored profile): the owner's message is admitted without binding it.
it("UI-T1 an owner message on the owner's-browser mode with one Chrome profile online but never authorized: nothing is bound, setup is asked", async () => {
  setEngine("ok"); setExtension("paired");
  const bot = await createBot("Ladder unauthorized profile fixture", {});
  expect((await api("POST", `/api/bots/${bot.id}/browser-extension`, { action: "connect" })).status).toBe(200);
  expect(((await api("GET", `/api/bots/${bot.id}/browser-extension`)).body.profiles as any[]).map((p) => p.browser)).toEqual(["chrome"]);
  await selectOwnersBrowser(bot);
  expect((await liveBot(bot.id)).browserExtensionProfileId, "setup: a profile was stored before the turn").toBeFalsy();
  // MAIN-RULING :32647: the turn keeps the owner's browser tools (never the bot's own); its first command still binds nothing and asks setup.
  const held = await holdTurn(bot, "read my inbox page in my browser");
  try {
    expect(held.servers.browser?.env?.MURAGE_BROWSER_TRANSPORT, "UI-T1 the turn was not given the owner's browser tools").toBe("extension");
    expect((await command(held.servers)).status, "UI-T1 the command was served").toBe(409);
    expect(await botBindings(bot), "UI-T1 the turn bound a Chrome profile the owner never authorized").toEqual([]);
    expect(await unavailableNotes(bot.threadId)).toEqual([expect.stringContaining("browser-cause:browser_extension_setup_required")]);
    expect((await liveBot(bot.id)).browserExtensionProfileId, "UI-T1 the turn stored the lone profile as the pairing").toBeFalsy();
  } finally { await endHeldTurn(bot); }
}, 60_000);

it("L2 rung 2 serves, then Off at the write stops the live binding and the next turn stays in the bot's own browser", async () => {
  setEngine("ok"); setExtension("paired");
  const bot = await createBot("Ladder off fixture", {});
  expect((await api("POST", `/api/bots/${bot.id}/browser-extension`, { action: "connect" })).status).toBe(200);
  await selectOwnersBrowser(bot, "fixture_profile");
  const first = await runTurn(bot, "read my inbox page in my browser");
  // Control: with the grant not Off and the extension answering, the turn is on rung 2 and its binding is live.
  expect(first.servers.browser?.env?.MURAGE_BROWSER_TRANSPORT).toBe("extension");
  expect(first.routeLine).toBeUndefined();
  expect(await liveBindings(bot)).toHaveLength(1);
  await api("PATCH", `/api/bots/${bot.id}`, { chrome: "off" });
  // Off takes effect at the write: the owner's Stop (not a pause) ran for the bot's live binding in that request.
  expect((await botBindings(bot)).filter((b) => b.state !== "stopped")).toEqual([]);
  expect((await liveBot(bot.id)).chrome).toBe("off");
  const second = await runTurn(bot, "read the same page again");
  expect(second.servers.browser, "no browser route was mounted").toBeDefined();
  // Off caps rung 2: nothing is bound in the owner's browser, the bot's own browser serves.
  expect(second.servers.browser.env?.MURAGE_BROWSER_TRANSPORT).toBeUndefined();
  expect(await liveBindings(bot)).toHaveLength(0);
  expect(second.system).not.toContain("OWNER'S BROWSER");
}, 90_000);

// 1.0.26 browserfix BF-B (Sean spec witness b, MAIN-RULING :19484): mode 3, the owner's Chrome through the extension, authorized and
// bound, on a bot whose screen is "This computer". Asked to use the browser, the turn's browser is the extension and the screen
// helper's own web tool is neither listed nor run: a call to it is refused by the browser rule before the driver.
// Entry points: POST /api/bots/:id/messages, then POST /api/internal/host-computer as the turn's host proxy calls it.
// Owners: fix + witness = q1026-browserfix; the ladder fixture = q1025 journey-ladder (shared, unchanged apart from the listed web tool).
it.runIf(LOCAL_MOUNTS)("BF-B mode 3 with the extension authorized: the browser is the extension, the screen helper's web tool is not offered or run", async () => {
  setEngine("ok"); setExtension("paired");
  const bot = await createBot("Ladder extension screen fixture", { computer: "local" });
  expect((await api("POST", `/api/bots/${bot.id}/browser-extension`, { action: "connect" })).status).toBe(200);
  await selectOwnersBrowser(bot, "fixture_profile");
  const held = await holdTurn(bot, "use my browser bfb");
  try {
    // Controls: the extension serves the turn, and the screen is mounted for steps outside the browser.
    expect(held.servers.browser?.env?.MURAGE_BROWSER_TRANSPORT).toBe("extension");
    expect(held.servers.computer, "this computer did not mount").toBeDefined();
    const names = (await callFixtureScreen(held.servers, { method: "tools/list" }) as { tools: { name: string }[] }).tools.map((tool) => tool.name);
    expect(names).toContain("health_report");
    expect.soft(names).not.toContain("browser_navigate");
    const web = await callFixtureScreen(held.servers, { method: "tools/call", params: { name: "browser_navigate", arguments: {} } });
    expect.soft(JSON.stringify(web)).not.toContain("host-did-browser_navigate");
    expect.soft(JSON.stringify(web)).toContain("do web pages with the agent_browser tools");
  } finally { await endHeldTurn(bot); }
}, 120_000);

// 1.0.26 browserfix BF-C3 (Sean spec witness c, mode 3): "My Chrome with the extension" chosen, the extension never paired. The turn
// leaves exactly ONE note, drawn by the chat's own row as one card whose one action opens the Browser tab (Install / Authorize
// connection live there), with no second chooser and no engine details. Entry points: PATCH /api/bots/:id, POST .../messages,
// GET /api/threads/:id/messages, then the chat row (src/components/BrowserUnavailableRow.tsx; the app's store holds the server's bot).
it("BF-C3 mode 3 not connected: exactly one card with its one action, no chooser, no details", async () => {
  setEngine("ok"); setExtension("none");
  try {
    const bot = await createBot("Ladder extension unpaired fixture", {});
    await selectOwnersBrowser(bot);
    // MAIN-RULING :32647: the card comes with the turn's first browser command, not at admission.
    const held = await holdTurn(bot, "open my orders page in my browser bfc3");
    try { await command(held.servers); await command(held.servers); } finally { await endHeldTurn(bot); }
    const notes = (await unavailableNotes(bot.threadId)).map((name) => browserUnavailableReason(name)!);
    expect(notes, JSON.stringify(notes)).toHaveLength(1);
    chatStore.bots = [await liveBot(bot.id)];
    const markup = await drawNote({ reason: notes[0], botId: bot.id, botName: bot.name });
    expect.soft((markup.match(/<button/gu) ?? []).length, markup).toBe(1);
    expect.soft(markup, markup).not.toMatch(/chrome:\/\/|--[a-z]|mcp|config|cua-driver|<details/iu);
  } finally { setExtension("paired"); }
}, 90_000);

it("L2b Off caps rung 2 at admission: the owner's browser is answering, the grant is Off -> the bot's own browser, nothing bound", async () => {
  setEngine("ok"); setExtension("paired");
  const bot = await createBot("Ladder off first fixture", {});
  expect((await api("POST", `/api/bots/${bot.id}/browser-extension`, { action: "connect" })).status).toBe(200);
  await selectOwnersBrowser(bot, "fixture_profile");
  await api("PATCH", `/api/bots/${bot.id}`, { chrome: "off" });
  const turn = await runTurn(bot, "read my orders page");
  expect(turn.servers.browser?.env?.MURAGE_BROWSER_TRANSPORT).toBeUndefined();
  expect(turn.servers.browser, "no browser route was mounted").toBeDefined();
  expect(await liveBindings(bot)).toHaveLength(0);
  expect(turn.system).toContain("This turn's browser: builtin");
}, 90_000);

it.runIf(LOCAL_MOUNTS)("L3 built-in browser unavailable with this computer mounted: the browser retry with or without Off", async () => {
  setEngine("hang"); setExtension("none");
  const bot = await createBot("Ladder screen cap fixture", { computer: "local" });
  await api("PATCH", `/api/bots/${bot.id}`, { chrome: "off" });
  const turn = await runTurn(bot, "book the table on the site");
  // Soft: a run without the ladder reports every assertion below, the route line included, not only the first that fails.
  expect.soft(turn.servers.computer, "this computer did not mount").toBeDefined();
  expect.soft(turn.servers.browser).toBeUndefined();
  // A failed browser check never sends web work to the screen.
  expect.soft(turn.system).not.toContain("BROWSER TO COMPUTER");
  expect.soft(turn.routeLine).toEqual({ state: "no-web", rung: 0, code: "builtin_restart", button: "try-again",
    text: "Ladder screen cap fixture's browser didn't start, so Ladder screen cap fixture answered without the web." });
  // MAIN-RULING :33019: a bot without Off also needs a browser retry.
  const control = await createBot("Ladder screen control fixture", { computer: "local" });
  const controlTurn = await runTurn(control, "book the table on the other site");
  expect(controlTurn.servers.computer, "this computer did not mount").toBeDefined();
  expect(controlTurn.system).not.toContain("Switching to the computer:");
  expect(controlTurn.routeLine).toEqual({ state: "no-web", rung: 0, code: "builtin_restart", button: "try-again",
    text: "Ladder screen control fixture's browser didn't start, so Ladder screen control fixture answered without the web." });
}, 120_000);

it("L4 the grant is written by the bot PATCH on the desktop app; the phone cannot reach it", async () => {
  const bot = await createBot("Ladder grant fixture", {});
  await api("PATCH", `/api/bots/${bot.id}`, { chrome: "on" });
  expect((await liveBot(bot.id)).chrome).toBe("on");
  await api("PATCH", `/api/bots/${bot.id}`, { chrome: "off" });
  expect((await liveBot(bot.id)).chrome).toBe("off");
  expect((await api("PATCH", `/api/bots/${bot.id}`, { chrome: "sometimes" })).status).toBe(400);
  // PIN (green on base too): the paired phone has no way to lift an Off through this route (route-policy.ts: desktop class).
  expect((await api("PATCH", `/api/bots/${bot.id}`, { chrome: "on" }, pairedPhone)).status).not.toBe(200);
  expect((await liveBot(bot.id)).chrome).toBe("off");
}, 60_000);

it("L5 an owner pause is not a technical failure: the ladder does not move around it", async () => {
  setEngine("ok"); setExtension("paired");
  const bot = await createBot("Ladder pause fixture", {});
  expect((await api("POST", `/api/bots/${bot.id}/browser-extension`, { action: "connect" })).status).toBe(200);
  await selectOwnersBrowser(bot, "fixture_profile");
  const first = await runTurn(bot, "open my dashboard in my browser");
  expect(first.servers.browser?.env?.MURAGE_BROWSER_TRANSPORT).toBe("extension");
  const [binding] = await liveBindings(bot);
  const paused = await api("POST", `/api/bots/${bot.id}/browser-extension`, { action: "pause", bindingId: binding.bindingId });
  expect(paused.status, JSON.stringify(paused.body)).toBe(200);
  const second = await runTurn(bot, "open the dashboard again");
  // The owner paused the bot in their browser: no other browser route is mounted behind their back.
  expect(second.servers.browser).toBeUndefined();
  expect(second.routeLine).toBeUndefined();
}, 90_000);

it("L6 Off caps the legacy direct route too: the bot attached to the owner's Chrome, Off -> the bot's own browser", async () => {
  setEngine("ok"); setExtension("none");
  const bot = await createBot("Ladder direct fixture", {});
  const direct = await api("PATCH", `/api/bots/${bot.id}`, { useMyChrome: true });
  expect(direct.status, JSON.stringify(direct.body)).toBe(200);
  await api("PATCH", `/api/bots/${bot.id}`, { chrome: "off" });
  const turn = await runTurn(bot, "look up the opening hours");
  expect(turn.servers.browser, "no browser route was mounted").toBeDefined();
  expect(turn.system).toContain("This turn's browser: builtin");
}, 90_000);

it("L7 Off closes the bot's external browser client as well", async () => {
  setExtension("paired");
  const any = (await api("GET", "/api/bots?messages=0")).body.bots[0];
  expect((await api("POST", `/api/bots/${any.id}/browser-extension`, { action: "connect" })).status).toBe(200);
  expect((await api("POST", "/api/browser-extension/clients", { action: "enabled", enabled: true })).status).toBe(200);
  const preview = await api("POST", "/api/browser-extension/clients", { action: "preview", label: "Ladder external fixture", profileId: "fixture_profile" });
  const paired = await api("POST", "/api/browser-extension/clients", { action: "pair", label: "Ladder external fixture", profileId: "fixture_profile", disclosureKey: preview.body.disclosure?.disclosureKey });
  expect(paired.status, JSON.stringify(paired.body)).toBe(201);
  const saved = JSON.parse(readFileSync(paired.body.config.mcpServers["murage-browser"].env.MURAGE_BROWSER_MCP_CONFIG, "utf8"));
  const client = { authorization: `Bearer ${saved.token}`, "x-murage-browser-client": saved.clientId };
  // Control: the paired client is let in while the grant is not Off.
  expect((await api("POST", "/api/browser-extension/mcp", { method: "tools/list" }, client)).status).toBe(200);
  await api("PATCH", `/api/bots/${paired.body.botId}`, { chrome: "off" });
  const refused = await api("POST", "/api/browser-extension/mcp", { method: "tools/list" }, client);
  expect(refused.status).toBe(403);
  expect(refused.body.error).toBe("Browser client access was revoked.");
}, 90_000);

it("L8 Off written while the extension bind is in flight still wins: nothing stays bound, the bot's own browser serves", async () => {
  setEngine("ok"); setExtension("paired");
  const bot = await createBot("Ladder race fixture", {});
  expect((await api("POST", `/api/bots/${bot.id}/browser-extension`, { action: "connect" })).status).toBe(200);
  await selectOwnersBrowser(bot, "fixture_profile");
  const gate = join(fixture.info.dataDir, "extension-mode");
  rmSync(`${gate}.bind-started`, { force: true }); rmSync(`${gate}.bind-release`, { force: true });
  setExtension("gated");
  rmSync(fixture.fixtureDumpPath, { force: true });
  const text = "read my account page while the browser is still connecting";
  expect((await api("POST", `/api/bots/${bot.id}/messages`, { text, threadId: bot.threadId })).status).toBe(202);
  // The turn's bind has reached the extension and is waiting there.
  await expect.poll(() => existsSync(`${gate}.bind-started`), { timeout: 20_000 }).toBe(true);
  await api("PATCH", `/api/bots/${bot.id}`, { chrome: "off" });
  writeFileSync(`${gate}.bind-release`, "1");
  await expect.poll(() => JSON.stringify(dump()?.prompt ?? "").includes(text), { timeout: 20_000 }).toBe(true);
  await expect.poll(async () => (await liveBot(bot.id)).tasks.find((t: any) => t.threadId === bot.threadId)?.busy, { timeout: 20_000 }).toBe(false);
  setExtension("paired");
  const servers = (dump().mcpConfig?.mcpServers ?? {}) as Record<string, any>;
  expect(await liveBindings(bot)).toHaveLength(0);
  expect(servers.browser?.env?.MURAGE_BROWSER_TRANSPORT).toBeUndefined();
  expect(servers.browser, "no browser route was mounted").toBeDefined();
}, 90_000);

it("L9 Off written while a bind of an existing task is in flight: the sweep stops it, and the turn still gets the bot's own browser", async () => {
  setEngine("ok"); setExtension("paired");
  const bot = await createBot("Ladder race existing fixture", {});
  expect((await api("POST", `/api/bots/${bot.id}/browser-extension`, { action: "connect" })).status).toBe(200);
  await selectOwnersBrowser(bot, "fixture_profile");
  const first = await runTurn(bot, "open my calendar in my browser");
  expect(first.servers.browser?.env?.MURAGE_BROWSER_TRANSPORT).toBe("extension");
  expect(await liveBindings(bot)).toHaveLength(1);
  const gate = join(fixture.info.dataDir, "extension-mode");
  rmSync(`${gate}.bind-started`, { force: true }); rmSync(`${gate}.bind-release`, { force: true });
  setExtension("gated");
  rmSync(fixture.fixtureDumpPath, { force: true });
  const text = "open the calendar again while the browser reconnects";
  expect((await api("POST", `/api/bots/${bot.id}/messages`, { text, threadId: bot.threadId })).status).toBe(202);
  await expect.poll(() => existsSync(`${gate}.bind-started`), { timeout: 20_000 }).toBe(true);
  // The binding exists already, so this Off's own sweep stops it while the turn's bind is still waiting.
  await api("PATCH", `/api/bots/${bot.id}`, { chrome: "off" });
  writeFileSync(`${gate}.bind-release`, "1");
  await expect.poll(() => JSON.stringify(dump()?.prompt ?? "").includes(text), { timeout: 20_000 }).toBe(true);
  await expect.poll(async () => (await liveBot(bot.id)).tasks.find((t: any) => t.threadId === bot.threadId)?.busy, { timeout: 20_000 }).toBe(false);
  setExtension("paired");
  const servers = (dump().mcpConfig?.mcpServers ?? {}) as Record<string, any>;
  expect(await liveBindings(bot)).toHaveLength(0);
  expect(servers.browser?.env?.MURAGE_BROWSER_TRANSPORT).toBeUndefined();
  expect(servers.browser, "no browser route was mounted").toBeDefined();
  // Off stopped and forgot the one binding that ever existed: nothing of it is left to start again (MAIN-RULING :17654).
  expect(await botBindings(bot)).toEqual([]);
}, 120_000);

const offThenOn = async (bot: any) => {
  expect((await api("PATCH", `/api/bots/${bot.id}`, { chrome: "off" })).status).toBe(200);
  expect(await liveBindings(bot)).toHaveLength(0);
  expect((await api("PATCH", `/api/bots/${bot.id}`, { chrome: "on" })).status).toBe(200);
  // On by itself opens nothing in the owner's browser: there is no turn yet.
  expect(await liveBindings(bot)).toHaveLength(0);
};

it("L10 Off then On: the task that Off stopped is not stranded; the next turn is back in the owner's browser on a fresh binding", async () => {
  setEngine("ok"); setExtension("paired");
  const bot = await createBot("Ladder off on fixture", {});
  expect((await api("POST", `/api/bots/${bot.id}/browser-extension`, { action: "connect" })).status).toBe(200);
  await selectOwnersBrowser(bot, "fixture_profile");
  const first = await runTurn(bot, "read my orders page in my browser");
  expect(first.servers.browser?.env?.MURAGE_BROWSER_TRANSPORT).toBe("extension");
  const [before] = await liveBindings(bot);
  await offThenOn(bot);
  const second = await runTurn(bot, "read the orders page again");
  expect(second.servers.browser?.env?.MURAGE_BROWSER_TRANSPORT, "the turn after On did not get the owner's browser").toBe("extension");
  // A fresh binding serves; the one Off stopped is forgotten (nothing it held comes back).
  expect((await botBindings(bot)).map((b) => [b.bindingId === before.bindingId, b.state])).toEqual([[false, "active"]]);
  expect(second.routeLine).toBeUndefined();
  // The fresh binding is the task's binding from here on: a later turn makes no other one.
  const third = await runTurn(bot, "and once more");
  expect(third.servers.browser?.env?.MURAGE_BROWSER_TRANSPORT).toBe("extension");
  expect(await botBindings(bot)).toHaveLength(1);
}, 120_000);

// q1025-cut4 (MAIN-RULING :17654): Off stops the browser session and On starts it fresh, as a first start. Nothing about Off is kept, in
// memory or on disk, so a restart between Off and On changes nothing.
it("L10r Off, then the app restarts, then On: the next turn's browser task is served in the owner's browser on a fresh binding", async () => {
  setEngine("ok"); setExtension("paired");
  const bot = await createBot("Ladder off restart on fixture", {});
  expect((await api("POST", `/api/bots/${bot.id}/browser-extension`, { action: "connect" })).status).toBe(200);
  await selectOwnersBrowser(bot, "fixture_profile");
  const first = await runTurn(bot, "read my orders page in my browser");
  expect(first.servers.browser?.env?.MURAGE_BROWSER_TRANSPORT).toBe("extension");
  const [before] = await liveBindings(bot);
  expect((await api("PATCH", `/api/bots/${bot.id}`, { chrome: "off" })).status).toBe(200);
  expect(await liveBindings(bot)).toHaveLength(0);
  await fixture.restart();
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": ((await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json()) as { secret: string }).secret };
  setExtension("paired");
  expect((await api("POST", `/api/bots/${bot.id}/browser-extension`, { action: "connect" })).status).toBe(200);
  expect((await api("PATCH", `/api/bots/${bot.id}`, { chrome: "on" })).status).toBe(200);
  const second = await holdTurn(bot, "read the orders page again");
  try {
    expect(second.servers.browser?.env?.MURAGE_BROWSER_TRANSPORT, "Off then On across a restart left the owner's browser stopped").toBe("extension");
    await browserWorks(bot, second, before.bindingId);
  } finally { await endHeldTurn(bot); }
}, 300_000);

// ASTRA 0fb0b51c9f High (r85 precheck): the app's own restart of a task that only Off stopped (startAfterOff -> startNewTask) had the same
// window as C12: Off written while the restarted task saves its record must still leave no bind in the owner's Chrome.
it("L10b Off written while the admission's fresh task after Off then On is still saving its record: no bind reaches the owner's Chrome", async () => {
  setEngine("ok"); setExtension("paired");
  const bot = await createBot("Ladder off on saving fixture", {});
  expect((await api("POST", `/api/bots/${bot.id}/browser-extension`, { action: "connect" })).status).toBe(200);
  await selectOwnersBrowser(bot, "fixture_profile");
  expect((await runTurn(bot, "read my orders page in my browser")).servers.browser?.env?.MURAGE_BROWSER_TRANSPORT).toBe("extension");
  await offThenOn(bot);
  const hold = join(fixture.info.dataDir, "extension-mode.persist-hold");
  rmSync(`${hold}-started`, { force: true }); rmSync(`${hold}-release`, { force: true });
  writeFileSync(chromeRecord(), "");
  const unknownRefused = join(fixture.info.dataDir, "extension-mode.unknown-refused");
  try {
    writeFileSync(unknownRefused, "1");
    writeFileSync(hold, "1");
    rmSync(fixture.fixtureDumpPath, { force: true });
    const text = "read the orders page again while the browser task restarts";
    expect((await api("POST", `/api/bots/${bot.id}/messages`, { text, threadId: bot.threadId })).status).toBe(202);
    await expect.poll(() => existsSync(`${hold}-started`), { timeout: 20_000 }).toBe(true);
    const off = api("PATCH", `/api/bots/${bot.id}`, { chrome: "off" });
    await expect.poll(async () => (await liveBot(bot.id)).chrome, { timeout: 20_000 }).toBe("off");
    writeFileSync(`${hold}-release`, "1");
    expect((await off).status).toBe(200);
    await expect.poll(() => JSON.stringify(dump()?.prompt ?? "").includes(text), { timeout: 20_000 }).toBe(true);
    await expect.poll(async () => (await liveBot(bot.id)).tasks.find((t: any) => t.threadId === bot.threadId)?.busy, { timeout: 20_000 }).toBe(false);
    const sent = readFileSync(chromeRecord(), "utf8").split("\n").filter((line) => line.endsWith(" bind"));
    expect(sent, "the restarted task sent its bind to the owner's Chrome after Off").toEqual([]);
    expect(await liveBindings(bot)).toEqual([]);
    expect(dump()?.mcpConfig?.mcpServers?.browser?.env?.MURAGE_BROWSER_TRANSPORT).toBeUndefined();
    // ASTRA/OPUS f69aed776c High: the refused restart leaves no record Chrome cannot stop. After On the next turn is back in the
    // owner's browser on a fresh binding, and that bind reaches Chrome.
    expect((await api("PATCH", `/api/bots/${bot.id}`, { chrome: "on" })).status).toBe(200);
    const after = await runTurn(bot, "read the orders page once more");
    expect(after.servers.browser?.env?.MURAGE_BROWSER_TRANSPORT, "the turn after On was stranded off the owner's browser").toBe("extension");
    const live = await liveBindings(bot);
    expect(live.map((b) => b.state)).toEqual(["active"]);
    // Every bind Chrome got names that one fresh binding (the restart's own bind, then the admission's).
    expect([...new Set(readFileSync(chromeRecord(), "utf8").split("\n").filter((line) => line.endsWith(" bind")).map((line) => line.split(" ")[0]))]).toEqual([live[0].bindingId]);
  } finally { for (const end of ["", "-started", "-release"]) rmSync(hold + end, { force: true }); rmSync(chromeRecord(), { force: true }); rmSync(unknownRefused, { force: true }); }
}, 120_000);

// OPUS f69aed776c High, trigger (2): the restart's caller lost its authority with no Off at all (the owner interrupted the turn while the
// restarted task saved its record), so no sweep stops anything. The unsent record is dropped, and the next turn restarts the task Off stopped.
it("L10c the owner interrupts the turn while the fresh task after Off then On is still saving its record: the next turn is in the owner's browser", async () => {
  setEngine("ok"); setExtension("paired");
  const bot = await createBot("Ladder off on interrupt fixture", {});
  expect((await api("POST", `/api/bots/${bot.id}/browser-extension`, { action: "connect" })).status).toBe(200);
  await selectOwnersBrowser(bot, "fixture_profile");
  expect((await runTurn(bot, "read my orders page in my browser")).servers.browser?.env?.MURAGE_BROWSER_TRANSPORT).toBe("extension");
  await offThenOn(bot);
  const hold = join(fixture.info.dataDir, "extension-mode.persist-hold");
  const unknownRefused = join(fixture.info.dataDir, "extension-mode.unknown-refused");
  rmSync(`${hold}-started`, { force: true }); rmSync(`${hold}-release`, { force: true });
  writeFileSync(chromeRecord(), "");
  try {
    writeFileSync(unknownRefused, "1");
    writeFileSync(hold, "1");
    expect((await api("POST", `/api/bots/${bot.id}/messages`, { text: "read the orders page while the task restarts", threadId: bot.threadId })).status).toBe(202);
    await expect.poll(() => existsSync(`${hold}-started`), { timeout: 20_000 }).toBe(true);
    const stop = api("POST", `/api/bots/${bot.id}/interrupt`, { threadId: bot.threadId });
    await new Promise((r) => setTimeout(r, 500));
    writeFileSync(`${hold}-release`, "1");
    expect((await stop).status, "the owner's interrupt was not taken").toBe(200);
    await expect.poll(async () => (await liveBot(bot.id)).tasks.find((t: any) => t.threadId === bot.threadId)?.busy, { timeout: 20_000 }).toBe(false);
    expect(readFileSync(chromeRecord(), "utf8").split("\n").filter((line) => line.endsWith(" bind")), "the interrupted restart sent its bind").toEqual([]);
    const after = await runTurn(bot, "read the orders page once more");
    expect(after.servers.browser?.env?.MURAGE_BROWSER_TRANSPORT, "the turn after the interrupted restart was stranded off the owner's browser").toBe("extension");
    const live = await liveBindings(bot);
    expect(live.map((b) => b.state)).toEqual(["active"]);
    expect([...new Set(readFileSync(chromeRecord(), "utf8").split("\n").filter((line) => line.endsWith(" bind")).map((line) => line.split(" ")[0]))]).toEqual([live[0].bindingId]);
  } finally { for (const end of ["", "-started", "-release"]) rmSync(hold + end, { force: true }); rmSync(chromeRecord(), { force: true }); rmSync(unknownRefused, { force: true }); }
}, 120_000);

// ASTRA ec0b864bd4 High (n4:12839): the two client-access sweeps (index.ts, POST /api/browser-extension/clients "enabled" false and
// "revoke") list a binding that drops its never-sent record before the sweep reaches it; the sweep must skip that id, not fail
// with the rest unstopped. L10d: client access off, while a client's first request saves its fresh record (its bind is refused).
{
  const row = "L10d", take = "client access turned off";
  it(`${row} ${take} while the external client's first task is still saving its record: the sweep answers and no bind reaches the owner's Chrome`, async () => {
    setEngine("ok"); setExtension("paired");
    const connector = await createBot(`Ladder ${row} connect fixture`, {});
    expect((await api("POST", `/api/bots/${connector.id}/browser-extension`, { action: "connect" })).status).toBe(200);
    expect((await api("POST", "/api/browser-extension/clients", { action: "enabled", enabled: true })).status).toBe(200);
    const pair = async (label: string) => {
      const preview = await api("POST", "/api/browser-extension/clients", { action: "preview", label, profileId: "fixture_profile" });
      const paired = await api("POST", "/api/browser-extension/clients", { action: "pair", label, profileId: "fixture_profile", disclosureKey: preview.body.disclosure?.disclosureKey });
      expect(paired.status, JSON.stringify(paired.body)).toBe(201);
      const saved = JSON.parse(readFileSync(paired.body.config.mcpServers["murage-browser"].env.MURAGE_BROWSER_MCP_CONFIG, "utf8"));
      const call = () => fetch(fixture.info.url + "/api/browser-extension/mcp", { method: "POST",
        headers: { authorization: `Bearer ${saved.token}`, "x-murage-browser-client": saved.clientId, "content-type": "application/json" },
        body: JSON.stringify({ method: "tools/call", params: { name: "agent_browser_snapshot", arguments: {} } }) }).then(async (r) => ({ status: r.status, text: await r.text() }));
      return { clientId: saved.clientId as string, bot: { id: paired.body.botId as string, threadId: paired.body.threadId as string }, call };
    };
    // Client access off sweeps every client: a client whose task is bound already is listed first and must end stopped.
    const bound = await pair(`Ladder ${row} bound client fixture`);
    await bound.call(); expect((await liveBindings(bound.bot)).map((b) => b.clientId)).toEqual([bound.clientId]);
    const fresh = await pair(`Ladder ${row} client fixture`);
    const hold = join(fixture.info.dataDir, "extension-mode.persist-hold");
    const unknownRefused = join(fixture.info.dataDir, "extension-mode.unknown-refused");
    rmSync(`${hold}-started`, { force: true }); rmSync(`${hold}-release`, { force: true });
    writeFileSync(chromeRecord(), "");
    try {
      writeFileSync(unknownRefused, "1");
      writeFileSync(hold, "1");
      const call = fresh.call();
      await expect.poll(() => existsSync(`${hold}-started`), { timeout: 20_000 }).toBe(true);
      // Control: the sweep will list the client's in-flight binding (its record is in memory while the save is held).
      expect((await botBindings(fresh.bot)).filter((b) => b.clientId === fresh.clientId).map((b) => b.state)).toEqual(["active"]);
      const sweep = api("POST", "/api/browser-extension/clients", { action: "enabled", enabled: false });
      await new Promise((r) => setTimeout(r, 500));
      writeFileSync(`${hold}-release`, "1");
      const swept = await sweep;
      expect(swept.status, `the ${take} sweep failed on the dropped binding: ${JSON.stringify(swept.body)}`).toBe(200);
      expect((await botBindings(bound.bot)).map((b) => b.state), "client access off left the bound client's task live").toEqual(["stopped"]);
      const answer = await call;
      expect(answer.status, answer.text).toBe(403);
      expect(readFileSync(chromeRecord(), "utf8").split("\n").filter((line) => line.endsWith(" bind")), "the client's refused task sent its bind").toEqual([]);
      expect(await liveBindings(fresh.bot)).toEqual([]);
    } finally { for (const end of ["", "-started", "-release"]) rmSync(hold + end, { force: true }); rmSync(chromeRecord(), { force: true }); rmSync(unknownRefused, { force: true }); }
  }, 120_000);
}

// L10e: a client revoked. A client has one thread, so its only binding listed before a dropped one is a task the owner stopped; the
// dropped one is the owner's Start a new browser task for it, whose first save fails (the record is dropped, service freshBinding S3)
// while revoke's Stop of the stopped task waits on that same save.
it("L10e the client revoked while the owner's new task for it fails its first save: the revoke answers and nothing of the client stays live", async () => {
  setEngine("ok"); setExtension("paired");
  const connector = await createBot("Ladder L10e connect fixture", {});
  expect((await api("POST", `/api/bots/${connector.id}/browser-extension`, { action: "connect" })).status).toBe(200);
  expect((await api("POST", "/api/browser-extension/clients", { action: "enabled", enabled: true })).status).toBe(200);
  const label = "Ladder L10e client fixture";
  const preview = await api("POST", "/api/browser-extension/clients", { action: "preview", label, profileId: "fixture_profile" });
  const paired = await api("POST", "/api/browser-extension/clients", { action: "pair", label, profileId: "fixture_profile", disclosureKey: preview.body.disclosure?.disclosureKey });
  expect(paired.status, JSON.stringify(paired.body)).toBe(201);
  const saved = JSON.parse(readFileSync(paired.body.config.mcpServers["murage-browser"].env.MURAGE_BROWSER_MCP_CONFIG, "utf8"));
  const bot = { id: paired.body.botId as string, threadId: paired.body.threadId as string };
  await fetch(fixture.info.url + "/api/browser-extension/mcp", { method: "POST",
    headers: { authorization: `Bearer ${saved.token}`, "x-murage-browser-client": saved.clientId, "content-type": "application/json" },
    body: JSON.stringify({ method: "tools/call", params: { name: "agent_browser_snapshot", arguments: {} } }) });
  const [first] = await liveBindings(bot);
  expect(first?.clientId).toBe(saved.clientId);
  expect((await api("POST", `/api/bots/${bot.id}/browser-extension`, { action: "stop", bindingId: first.bindingId })).status).toBe(200);
  const hold = join(fixture.info.dataDir, "extension-mode.persist-hold");
  rmSync(`${hold}-started`, { force: true }); rmSync(`${hold}-release`, { force: true });
  writeFileSync(chromeRecord(), "");
  try {
    writeFileSync(hold, "1");
    const start = api("POST", `/api/bots/${bot.id}/browser-extension/start-task`, { bindingId: first.bindingId });
    await expect.poll(() => existsSync(`${hold}-started`), { timeout: 20_000 }).toBe(true);
    // Control: revoke will list both of the client's bindings, the stopped one first and the new task (in memory while its save is held).
    expect((await botBindings(bot)).map((b) => [b.bindingId === first.bindingId, b.clientId === saved.clientId, b.state])).toEqual([[true, true, "stopped"], [false, true, "active"]]);
    const sweep = api("POST", "/api/browser-extension/clients", { action: "revoke", clientId: saved.clientId });
    await new Promise((r) => setTimeout(r, 500));
    writeFileSync(`${hold}-release`, "fail");
    const swept = await sweep;
    expect(swept.status, `the revoke sweep failed on the dropped binding: ${JSON.stringify(swept.body)}`).toBe(200);
    expect((await start).status, "the owner's new task whose first save failed was reported started").toBe(409);
    expect(await liveBindings(bot)).toEqual([]);
    expect(readFileSync(chromeRecord(), "utf8").split("\n").filter((line) => line.endsWith(" bind")), "the dropped task sent its bind").toEqual([]);
  } finally { for (const end of ["", "-started", "-release"]) rmSync(hold + end, { force: true }); rmSync(chromeRecord(), { force: true }); }
}, 120_000);

// L10f (guard for L10e's null mutant: in L10e nothing of the client is live for revoke to stop): a client revoked while its task is live.
it("L10f the client revoked while its task is live in the owner's Chrome: revoke stops that task", async () => {
  setEngine("ok"); setExtension("paired");
  const connector = await createBot("Ladder L10f connect fixture", {});
  expect((await api("POST", `/api/bots/${connector.id}/browser-extension`, { action: "connect" })).status).toBe(200);
  expect((await api("POST", "/api/browser-extension/clients", { action: "enabled", enabled: true })).status).toBe(200);
  const label = "Ladder L10f client fixture";
  const preview = await api("POST", "/api/browser-extension/clients", { action: "preview", label, profileId: "fixture_profile" });
  const paired = await api("POST", "/api/browser-extension/clients", { action: "pair", label, profileId: "fixture_profile", disclosureKey: preview.body.disclosure?.disclosureKey });
  expect(paired.status, JSON.stringify(paired.body)).toBe(201);
  const saved = JSON.parse(readFileSync(paired.body.config.mcpServers["murage-browser"].env.MURAGE_BROWSER_MCP_CONFIG, "utf8"));
  const bot = { id: paired.body.botId as string, threadId: paired.body.threadId as string };
  await fetch(fixture.info.url + "/api/browser-extension/mcp", { method: "POST",
    headers: { authorization: `Bearer ${saved.token}`, "x-murage-browser-client": saved.clientId, "content-type": "application/json" },
    body: JSON.stringify({ method: "tools/call", params: { name: "agent_browser_snapshot", arguments: {} } }) });
  expect((await liveBindings(bot)).map((b) => b.clientId)).toEqual([saved.clientId]);
  expect((await api("POST", "/api/browser-extension/clients", { action: "revoke", clientId: saved.clientId })).status).toBe(200);
  expect((await botBindings(bot)).map((b) => b.state), "revoke left the client's task live").toEqual(["stopped"]);
}, 120_000);

// L10g (r90 NEXT 2, same class as L10d-L10f: releaseBot, browser-extension-integration.ts:407, index.ts:4731): the owner moves a
// client's bot to the built-in browser while the client's first request saves its fresh record (its bind is refused, so the
// record is dropped). The release lists that binding; it must skip it, not leave the move with an old-browser release pending.
it("L10g the owner moves a client's bot to the built-in browser while the client's first task is still saving its record: the release completes", async () => {
  setEngine("ok"); setExtension("paired");
  const connector = await createBot("Ladder L10g connect fixture", {});
  expect((await api("POST", `/api/bots/${connector.id}/browser-extension`, { action: "connect" })).status).toBe(200);
  expect((await api("POST", "/api/browser-extension/clients", { action: "enabled", enabled: true })).status).toBe(200);
  const label = "Ladder L10g client fixture";
  const preview = await api("POST", "/api/browser-extension/clients", { action: "preview", label, profileId: "fixture_profile" });
  const paired = await api("POST", "/api/browser-extension/clients", { action: "pair", label, profileId: "fixture_profile", disclosureKey: preview.body.disclosure?.disclosureKey });
  expect(paired.status, JSON.stringify(paired.body)).toBe(201);
  const saved = JSON.parse(readFileSync(paired.body.config.mcpServers["murage-browser"].env.MURAGE_BROWSER_MCP_CONFIG, "utf8"));
  const bot = { id: paired.body.botId as string, threadId: paired.body.threadId as string };
  const hold = join(fixture.info.dataDir, "extension-mode.persist-hold");
  const unknownRefused = join(fixture.info.dataDir, "extension-mode.unknown-refused");
  rmSync(`${hold}-started`, { force: true }); rmSync(`${hold}-release`, { force: true });
  writeFileSync(chromeRecord(), "");
  try {
    writeFileSync(unknownRefused, "1");
    writeFileSync(hold, "1");
    const call = fetch(fixture.info.url + "/api/browser-extension/mcp", { method: "POST",
      headers: { authorization: `Bearer ${saved.token}`, "x-murage-browser-client": saved.clientId, "content-type": "application/json" },
      body: JSON.stringify({ method: "tools/call", params: { name: "agent_browser_snapshot", arguments: {} } }) }).then(async (r) => ({ status: r.status, text: await r.text() }));
    await expect.poll(() => existsSync(`${hold}-started`), { timeout: 20_000 }).toBe(true);
    // Control: the release will list the client's in-flight binding (its record is in memory while the save is held).
    const inFlight = await botBindings(bot);
    expect(inFlight.map((b) => b.state)).toEqual(["active"]);
    const choice = await api("GET", `/api/bots/${bot.id}/browser-choice/preview?mode=builtin`);
    expect(choice.status, JSON.stringify(choice.body)).toBe(200);
    const move = api("PATCH", `/api/bots/${bot.id}`, { browserChoice: { mode: "builtin", baseRevision: choice.body.baseRevision, disclosureKey: choice.body.disclosure.disclosureKey } });
    // The save is let go only once the release's stop of the in-flight binding has reached Chrome (the race this row is about).
    await expect.poll(() => reachedChrome(inFlight[0].bindingId), { timeout: 20_000 }).toContain(`${inFlight[0].bindingId} stop`);
    writeFileSync(`${hold}-release`, "1");
    const moved = await move;
    expect(moved.status, JSON.stringify(moved.body)).toBe(200);
    expect((await liveBot(bot.id)).browserRelease, "the move left the old browser's release pending on the dropped binding").toBeUndefined();
    expect((await liveBot(bot.id)).browserMode).toBe("builtin");
    const answer = await call;
    expect(answer.status, answer.text).toBe(403);
    expect(readFileSync(chromeRecord(), "utf8").split("\n").filter((line) => line.endsWith(" bind")), "the client's refused task sent its bind").toEqual([]);
    expect(await liveBindings(bot)).toEqual([]);
  } finally { for (const end of ["", "-started", "-release"]) rmSync(hold + end, { force: true }); rmSync(chromeRecord(), { force: true }); rmSync(unknownRefused, { force: true }); }
}, 120_000);

// L10h / L10i (guards for L10g's null mutants: in L10g nothing of the bot is live, and the dropped binding is gone either way).
const pairClientBot = async (row: string) => {
  setEngine("ok"); setExtension("paired");
  const connector = await createBot(`Ladder ${row} connect fixture`, {});
  expect((await api("POST", `/api/bots/${connector.id}/browser-extension`, { action: "connect" })).status).toBe(200);
  expect((await api("POST", "/api/browser-extension/clients", { action: "enabled", enabled: true })).status).toBe(200);
  const label = `Ladder ${row} client fixture`;
  const preview = await api("POST", "/api/browser-extension/clients", { action: "preview", label, profileId: "fixture_profile" });
  const paired = await api("POST", "/api/browser-extension/clients", { action: "pair", label, profileId: "fixture_profile", disclosureKey: preview.body.disclosure?.disclosureKey });
  expect(paired.status, JSON.stringify(paired.body)).toBe(201);
  const saved = JSON.parse(readFileSync(paired.body.config.mcpServers["murage-browser"].env.MURAGE_BROWSER_MCP_CONFIG, "utf8"));
  const bot = { id: paired.body.botId as string, threadId: paired.body.threadId as string };
  await fetch(fixture.info.url + "/api/browser-extension/mcp", { method: "POST",
    headers: { authorization: `Bearer ${saved.token}`, "x-murage-browser-client": saved.clientId, "content-type": "application/json" },
    body: JSON.stringify({ method: "tools/call", params: { name: "agent_browser_snapshot", arguments: {} } }) });
  expect((await liveBindings(bot)).map((b) => b.clientId)).toEqual([saved.clientId]);
  return bot;
};
const moveToBuiltin = async (bot: { id: string }) => {
  const choice = await api("GET", `/api/bots/${bot.id}/browser-choice/preview?mode=builtin`);
  expect(choice.status, JSON.stringify(choice.body)).toBe(200);
  return api("PATCH", `/api/bots/${bot.id}`, { browserChoice: { mode: "builtin", baseRevision: choice.body.baseRevision, disclosureKey: choice.body.disclosure.disclosureKey } });
};
it("L10h the owner moves a client's bot to the built-in browser while its task is live: the release stops that task and completes", async () => {
  const bot = await pairClientBot("L10h");
  const moved = await moveToBuiltin(bot);
  expect(moved.status, JSON.stringify(moved.body)).toBe(200);
  expect((await botBindings(bot)).map((b) => b.state), "the release left the client's task live").toEqual(["stopped"]);
  expect((await liveBot(bot.id)).browserRelease).toBeUndefined();
}, 120_000);
it("L10i the owner moves a client's bot to the built-in browser while Chrome is away: the release stays pending until Chrome acknowledges the stop", async () => {
  const bot = await pairClientBot("L10i");
  try {
    setExtension("none");
    expect((await botBindings(bot)).map((b) => b.state)).toEqual(["offline"]);
    const moved = await moveToBuiltin(bot);
    expect(moved.status, JSON.stringify(moved.body)).toBe(200);
    expect((await liveBot(bot.id)).browserRelease, "the release was reported done though Chrome never acknowledged the stop").toBeDefined();
  } finally { setExtension("paired"); }
}, 120_000);

// B07 (LEDGER-1026, q1026-browser-ext): "old connection still closing" stuck forever. L10i's release waits while Chrome is away; when
// Chrome comes back (the extension's hello) the release must finish by itself: no turn, no Retry, no restart.
it("B07 the owner moves a client's bot to the built-in browser while Chrome is away, then Chrome comes back: the release clears on its own", async () => {
  const bot = await pairClientBot("B07");
  const hello = join(fixture.info.dataDir, "extension-mode.hello");
  try {
    setExtension("none");
    expect((await botBindings(bot)).map((b) => b.state)).toEqual(["offline"]);
    const moved = await moveToBuiltin(bot);
    expect(moved.status, JSON.stringify(moved.body)).toBe(200);
    expect((await liveBot(bot.id)).browserRelease, "the release was reported done though Chrome never acknowledged the stop").toBeDefined();
    const [client] = await botBindings(bot);
    writeFileSync(chromeRecord(), "");
    setExtension("paired");
    writeFileSync(hello, "1");
    await expect.poll(() => existsSync(hello), { timeout: 10_000 }).toBe(false);
    await expect.poll(async () => (await liveBot(bot.id)).browserRelease, { timeout: 15_000, message: "Chrome came back and acknowledged nothing: the release stayed pending" }).toBeUndefined();
    expect((await botBindings(bot)).map((b) => b.state), "the release cleared but the client's task was not stopped in Chrome").toEqual(["stopped"]);
    expect(readFileSync(chromeRecord(), "utf8").split("\n"), "the release cleared with no stop reaching Chrome after it came back").toContain(`${client.bindingId} stop`);
  } finally { setExtension("paired"); rmSync(hello, { force: true }); rmSync(chromeRecord(), { force: true }); }
}, 120_000);

// L10j (r92 Opus self-review High, same class as L10g: releaseBot lists every record of the bot, browser-extension-integration.ts:409):
// the client's bot also holds the owner's own task (an owner turn, clientId owner). The release stops that task first; while its
// stop waits, the client's first record is refused and dropped, before the release reaches it. The release must skip it.
it("L10j the owner moves a client's bot that also holds the owner's own task while the client's first task is still saving: the release completes", async () => {
  setEngine("ok"); setExtension("paired");
  const connector = await createBot("Ladder L10j connect fixture", {});
  expect((await api("POST", `/api/bots/${connector.id}/browser-extension`, { action: "connect" })).status).toBe(200);
  expect((await api("POST", "/api/browser-extension/clients", { action: "enabled", enabled: true })).status).toBe(200);
  const label = "Ladder L10j client fixture";
  const preview = await api("POST", "/api/browser-extension/clients", { action: "preview", label, profileId: "fixture_profile" });
  const paired = await api("POST", "/api/browser-extension/clients", { action: "pair", label, profileId: "fixture_profile", disclosureKey: preview.body.disclosure?.disclosureKey });
  expect(paired.status, JSON.stringify(paired.body)).toBe(201);
  const saved = JSON.parse(readFileSync(paired.body.config.mcpServers["murage-browser"].env.MURAGE_BROWSER_MCP_CONFIG, "utf8"));
  const bot = { id: paired.body.botId as string, threadId: paired.body.threadId as string };
  expect((await runTurn(bot, "open my statements in my browser")).servers.browser?.env?.MURAGE_BROWSER_TRANSPORT).toBe("extension");
  const [own] = await liveBindings(bot);
  expect(own?.clientId, "the owner's turn did not hold a task in the owner's browser").toBe("owner");
  const hold = join(fixture.info.dataDir, "extension-mode.persist-hold");
  const unknownRefused = join(fixture.info.dataDir, "extension-mode.unknown-refused");
  rmSync(`${hold}-started`, { force: true }); rmSync(`${hold}-release`, { force: true });
  writeFileSync(chromeRecord(), "");
  try {
    writeFileSync(unknownRefused, "1");
    writeFileSync(hold, "1");
    const call = fetch(fixture.info.url + "/api/browser-extension/mcp", { method: "POST",
      headers: { authorization: `Bearer ${saved.token}`, "x-murage-browser-client": saved.clientId, "content-type": "application/json" },
      body: JSON.stringify({ method: "tools/call", params: { name: "agent_browser_snapshot", arguments: {} } }) }).then(async (r) => ({ status: r.status, text: await r.text() }));
    await expect.poll(() => existsSync(`${hold}-started`), { timeout: 20_000 }).toBe(true);
    // Control: the release will list the owner's task first, then the client's in-flight record.
    expect((await botBindings(bot)).map((b) => [b.clientId, b.state])).toEqual([["owner", "active"], [saved.clientId, "active"]]);
    const moved = moveToBuiltin(bot);
    // The client's save is let go only once the release's stop of the owner's task has reached Chrome (it then waits on that save).
    await expect.poll(() => reachedChrome(own.bindingId), { timeout: 20_000 }).toContain(`${own.bindingId} stop`);
    writeFileSync(`${hold}-release`, "1");
    const done = await moved;
    expect(done.status, JSON.stringify(done.body)).toBe(200);
    expect((await liveBot(bot.id)).browserRelease, "the move left the old browser's release pending on the record dropped before its stop").toBeUndefined();
    expect((await liveBot(bot.id)).browserMode).toBe("builtin");
    expect((await call).status).toBe(403);
    expect((await botBindings(bot)).map((b) => [b.clientId, b.state])).toEqual([["owner", "stopped"]]);
  } finally { for (const end of ["", "-started", "-release"]) rmSync(hold + end, { force: true }); rmSync(chromeRecord(), { force: true }); rmSync(unknownRefused, { force: true }); }
}, 120_000);

// L10k (ASTRA r92 pass 1 Medium, sweepStop index.ts:5917): a settings change closes the browser connection (browserExtension.close(),
// here the built-in browser turned off) while Off's sweep waits on its Stop of the bot's first task. close() paused the second task and
// nothing of it is live in this process, so the sweep skips it and Off answers; it never fails after Off is stored.
it("L10k Off while a settings change closes the browser connection between the sweep's stops: Off answers and neither task is live", async () => {
  setEngine("ok"); setExtension("paired");
  const bot = await createBot("Ladder L10k close during off fixture", {});
  expect((await api("POST", `/api/bots/${bot.id}/browser-extension`, { action: "connect" })).status).toBe(200);
  await selectOwnersBrowser(bot, "fixture_profile");
  const made = await api("POST", `/api/bots/${bot.id}/tasks`, { title: "Second task" });
  expect(made.status, JSON.stringify(made.body)).toBe(201);
  const other = { ...bot, threadId: made.body.task.threadId as string };
  expect((await runTurn(bot, "open my orders in my browser")).servers.browser?.env?.MURAGE_BROWSER_TRANSPORT).toBe("extension");
  expect((await runTurn(other, "open my returns in my browser")).servers.browser?.env?.MURAGE_BROWSER_TRANSPORT).toBe("extension");
  const [a, b] = await botBindings(bot);
  // Control: two live tasks of one bot; Off's sweep lists both and meets the first one first.
  expect([a, b].map((x) => x?.state)).toEqual(["active", "active"]);
  const gate = join(fixture.info.dataDir, "extension-mode");
  for (const mark of ["stop-started", "stop-release", "panel-stop"]) rmSync(`${gate}.${mark}`, { force: true });
  let closed = false;
  try {
    setExtension("stop-gated");
    const off = api("PATCH", `/api/bots/${bot.id}`, { chrome: "off" });
    await expect.poll(() => existsSync(`${gate}.stop-started`), { timeout: 20_000 }).toBe(true);
    expect(readFileSync(`${gate}.stop-started`, "utf8")).toBe(a.bindingId);
    // The settings change lands while Chrome still holds that first stop: the connection is closed under the sweep.
    const cfg = api("PATCH", "/api/config", { features: { browser: false } });
    closed = true;
    // Control: the connection is closed (the app lists no binding) before the sweep can go on to the second task.
    await expect.poll(async () => (await api("GET", `/api/bots/${bot.id}/browser-extension`)).body.bindings?.length ?? 0, { timeout: 30_000 }).toBe(0);
    writeFileSync(`${gate}.stop-release`, "1");
    const done = await off;
    expect(done.status, `Off failed after it was stored, on the task the closed connection had already paused: ${JSON.stringify(done.body)}`).toBe(200);
    expect((await cfg).status).toBe(200);
    expect((await liveBot(bot.id)).chrome).toBe("off");
    setExtension("paired");
    expect((await api("PATCH", "/api/config", { features: { browser: true } })).status).toBe(200);
    closed = false;
    expect((await api("POST", `/api/bots/${bot.id}/browser-extension`, { action: "connect" })).status).toBe(200);
    expect((await botBindings(bot)).filter((x) => x.state === "active"), "a task stayed live after Off").toEqual([]);
    expect((await botBindings(bot)).find((x) => x.bindingId === a.bindingId), "Off's sweep did not stop and forget the task it reached first").toBeUndefined();
  } finally {
    for (const mark of ["stop-started", "stop-release", "panel-stop"]) rmSync(`${gate}.${mark}`, { force: true });
    setExtension("paired");
    if (closed) await api("PATCH", "/api/config", { features: { browser: true } });
  }
}, 180_000);

// L10l: the same for client access turned off (index.ts, POST /api/browser-extension/clients "enabled" false), whose sweep lists every client.
it("L10l client access off while a settings change closes the browser connection between the sweep's stops: the sweep answers and no client task is live", async () => {
  setEngine("ok"); setExtension("paired");
  const connector = await createBot("Ladder L10l connect fixture", {});
  expect((await api("POST", `/api/bots/${connector.id}/browser-extension`, { action: "connect" })).status).toBe(200);
  expect((await api("POST", "/api/browser-extension/clients", { action: "enabled", enabled: true })).status).toBe(200);
  const pair = async (label: string) => {
    const preview = await api("POST", "/api/browser-extension/clients", { action: "preview", label, profileId: "fixture_profile" });
    const paired = await api("POST", "/api/browser-extension/clients", { action: "pair", label, profileId: "fixture_profile", disclosureKey: preview.body.disclosure?.disclosureKey });
    expect(paired.status, JSON.stringify(paired.body)).toBe(201);
    const saved = JSON.parse(readFileSync(paired.body.config.mcpServers["murage-browser"].env.MURAGE_BROWSER_MCP_CONFIG, "utf8"));
    const call = () => fetch(fixture.info.url + "/api/browser-extension/mcp", { method: "POST",
      headers: { authorization: `Bearer ${saved.token}`, "x-murage-browser-client": saved.clientId, "content-type": "application/json" },
      body: JSON.stringify({ method: "tools/call", params: { name: "agent_browser_snapshot", arguments: {} } }) }).then(async (r) => ({ status: r.status, text: await r.text() }));
    return { clientId: saved.clientId as string, bot: { id: paired.body.botId as string, threadId: paired.body.threadId as string }, call };
  };
  const first = await pair("Ladder L10l first client fixture"), second = await pair("Ladder L10l second client fixture");
  await first.call(); await second.call();
  const clientBindings = async () => [...await botBindings(first.bot), ...await botBindings(second.bot)].filter((b: any) => b.clientId === first.clientId || b.clientId === second.clientId);
  // Control: both clients' tasks are live and the sweep lists them both. Chrome holds the sweep's Stop of the first client's task (r93 NEXT 6:
  // the sweep also stops older rows' client tasks, which pass): the sweep reaches the second client only after the connection is closed.
  const listed = await clientBindings();
  expect(listed.map((b: any) => [b.clientId, b.state])).toEqual([[first.clientId, "active"], [second.clientId, "active"]]);
  const gate = join(fixture.info.dataDir, "extension-mode");
  for (const mark of ["stop-started", "stop-release", "panel-stop"]) rmSync(`${gate}.${mark}`, { force: true });
  writeFileSync(`${gate}.stop-gate-id`, listed[0].bindingId);
  let closed = false;
  try {
    setExtension("stop-gated");
    const sweep = api("POST", "/api/browser-extension/clients", { action: "enabled", enabled: false });
    await expect.poll(() => existsSync(`${gate}.stop-started`), { timeout: 20_000, message: "the sweep sent no Stop to the first client's task" }).toBe(true);
    const cfg = api("PATCH", "/api/config", { features: { browser: false } });
    closed = true;
    await expect.poll(async () => (await clientBindings()).length, { timeout: 30_000 }).toBe(0);
    writeFileSync(`${gate}.stop-release`, "1");
    const swept = await sweep;
    expect(swept.status, `client access off failed after it was stored, on the task the closed connection had already paused: ${JSON.stringify(swept.body)}`).toBe(200);
    expect((await cfg).status).toBe(200);
    setExtension("paired");
    expect((await api("PATCH", "/api/config", { features: { browser: true } })).status).toBe(200);
    closed = false;
    expect((await api("POST", `/api/bots/${connector.id}/browser-extension`, { action: "connect" })).status).toBe(200);
    expect((await clientBindings()).filter((b: any) => b.state === "active"), "a client's task stayed live after client access off").toEqual([]);
    expect((await clientBindings()).find((b: any) => b.bindingId === listed[0].bindingId)?.state, "the sweep did not stop the first client's task").toBe("stopped");
    expect((await second.call()).status).toBe(403);
  } finally {
    for (const mark of ["stop-started", "stop-release", "panel-stop", "stop-gate-id"]) rmSync(`${gate}.${mark}`, { force: true });
    setExtension("paired");
    if (closed) await api("PATCH", "/api/config", { features: { browser: true } });
  }
}, 180_000);

// L10m (ASTRA d1178fa2f9 High, index.ts:33004): the same for a client revoked. Its sweep lists only that client: an older task the owner
// stopped while Chrome was away (Chrome never acknowledged it, so revoke sends its Stop again) and the owner's new task for the client.
it("L10m a client revoked while a settings change closes the browser connection between the sweep's stops: the revoke answers and no client task is live", async () => {
  const bot = await pairClientBot("L10m");
  const [old] = await liveBindings(bot);
  const clientId = old.clientId as string;
  try { setExtension("none"); expect((await api("POST", `/api/bots/${bot.id}/browser-extension`, { action: "stop", bindingId: old.bindingId })).status).toBe(200); }
  finally { setExtension("paired"); }
  const started = await api("POST", `/api/bots/${bot.id}/browser-extension/start-task`, { bindingId: old.bindingId });
  expect(started.status, JSON.stringify(started.body)).toBe(200);
  // Control: revoke lists both of the client's tasks, the unacknowledged stopped one first, then the new live one.
  const listed = await botBindings(bot);
  expect(listed.map((b) => [b.bindingId === old.bindingId, b.clientId, b.state])).toEqual([[true, clientId, "stopped"], [false, clientId, "active"]]);
  const gate = join(fixture.info.dataDir, "extension-mode");
  for (const mark of ["stop-started", "stop-release", "panel-stop"]) rmSync(`${gate}.${mark}`, { force: true });
  let closed = false;
  try {
    setExtension("stop-gated");
    const sweep = api("POST", "/api/browser-extension/clients", { action: "revoke", clientId });
    await expect.poll(() => existsSync(`${gate}.stop-started`), { timeout: 20_000 }).toBe(true);
    // Control: Chrome holds the sweep's Stop of the older task; the sweep reaches the new task only after the connection is closed.
    expect(readFileSync(`${gate}.stop-started`, "utf8")).toBe(old.bindingId);
    const cfg = api("PATCH", "/api/config", { features: { browser: false } });
    closed = true;
    await expect.poll(async () => (await botBindings(bot)).length, { timeout: 30_000 }).toBe(0);
    writeFileSync(`${gate}.stop-release`, "1");
    const swept = await sweep;
    expect(swept.status, `the revoke failed after it was stored, on the task the closed connection had already paused: ${JSON.stringify(swept.body)}`).toBe(200);
    expect((await cfg).status).toBe(200);
    setExtension("paired");
    expect((await api("PATCH", "/api/config", { features: { browser: true } })).status).toBe(200);
    closed = false;
    expect((await api("GET", "/api/browser-extension/clients")).body.clients.some((c: any) => c.clientId === clientId), "the revoked client is still listed").toBe(false);
    expect((await botBindings(bot)).filter((b) => b.state === "active"), "a task of the revoked client stayed live").toEqual([]);
  } finally {
    for (const mark of ["stop-started", "stop-release", "panel-stop"]) rmSync(`${gate}.${mark}`, { force: true });
    setExtension("paired");
    if (closed) await api("PATCH", "/api/config", { features: { browser: true } });
  }
}, 180_000);

// q1025-cut4 (MAIN-RULING :17654): Off stops the browser session and On starts it fresh. The owner's Stop holds until the owner's next act on
// the browser; turning the browser Off and On again is that act, and the next turn starts fresh exactly as a first start.
it("L11 the owner's own Stop holds for the bot's turns; the owner's Off then On starts the browser fresh, as a first start", async () => {
  setEngine("ok"); setExtension("paired");
  const bot = await createBot("Ladder owner stop fixture", {});
  expect((await api("POST", `/api/bots/${bot.id}/browser-extension`, { action: "connect" })).status).toBe(200);
  await selectOwnersBrowser(bot, "fixture_profile");
  expect((await api("PATCH", `/api/bots/${bot.id}`, { chrome: "on" })).status).toBe(200);
  const first = await runTurn(bot, "open my bookings in my browser");
  expect(first.servers.browser?.env?.MURAGE_BROWSER_TRANSPORT).toBe("extension");
  const [binding] = await liveBindings(bot);
  const stopped = await api("POST", `/api/bots/${bot.id}/browser-extension`, { action: "stop", bindingId: binding.bindingId });
  expect(stopped.status, JSON.stringify(stopped.body)).toBe(200);
  const second = await runTurn(bot, "open the bookings again");
  expect((await botBindings(bot)).map((b) => b.state), "the owner's Stop was undone by a turn").toEqual(["stopped"]);
  expect(second.servers.browser).toBeUndefined();
  await offThenOn(bot);
  const third = await holdTurn(bot, "open the bookings a third time");
  try {
    expect(third.servers.browser?.env?.MURAGE_BROWSER_TRANSPORT, "Off then On did not start the browser fresh").toBe("extension");
    await browserWorks(bot, third, binding.bindingId);
  } finally { await endHeldTurn(bot); }
}, 150_000);

it("L12 Off then On after an Off whose sweep stopped a binding that was still being bound: the next turn gets a fresh one", async () => {
  setEngine("ok"); setExtension("paired");
  const bot = await createBot("Ladder race on fixture", {});
  expect((await api("POST", `/api/bots/${bot.id}/browser-extension`, { action: "connect" })).status).toBe(200);
  await selectOwnersBrowser(bot, "fixture_profile");
  const gate = join(fixture.info.dataDir, "extension-mode");
  rmSync(`${gate}.bind-started`, { force: true }); rmSync(`${gate}.bind-release`, { force: true });
  setExtension("gated");
  rmSync(fixture.fixtureDumpPath, { force: true });
  const text = "read my invoices page while the browser is still connecting";
  expect((await api("POST", `/api/bots/${bot.id}/messages`, { text, threadId: bot.threadId })).status).toBe(202);
  await expect.poll(() => existsSync(`${gate}.bind-started`), { timeout: 20_000 }).toBe(true);
  await api("PATCH", `/api/bots/${bot.id}`, { chrome: "off" });
  writeFileSync(`${gate}.bind-release`, "1");
  await expect.poll(() => JSON.stringify(dump()?.prompt ?? "").includes(text), { timeout: 20_000 }).toBe(true);
  await expect.poll(async () => (await liveBot(bot.id)).tasks.find((t: any) => t.threadId === bot.threadId)?.busy, { timeout: 20_000 }).toBe(false);
  setExtension("paired");
  // Control: Off stopped and forgot the half-made binding (its sweep found it; V16 has the case where it did not) and nothing else was bound.
  expect(await botBindings(bot)).toEqual([]);
  expect((await api("PATCH", `/api/bots/${bot.id}`, { chrome: "on" })).status).toBe(200);
  const second = await runTurn(bot, "read the invoices page again");
  expect(second.servers.browser?.env?.MURAGE_BROWSER_TRANSPORT, "the turn after On did not get the owner's browser").toBe("extension");
  expect((await botBindings(bot)).map((b) => b.state)).toEqual(["active"]);
}, 150_000);

/** A turn the fake engine keeps open, so its browser mount can be driven while it is live. */
const holdTurn = async (bot: any, label: string) => {
  rmSync(fixture.fixtureDumpPath, { force: true });
  expect((await api("POST", `/api/bots/${bot.id}/messages`, { text: `__fixture_hold_authority__ ${label}`, threadId: bot.threadId })).status).toBe(202);
  await expect.poll(() => JSON.stringify(dump()?.prompt ?? "").includes(label), { timeout: 20_000 }).toBe(true);
  return { servers: (dump()?.mcpConfig?.mcpServers ?? {}) as Record<string, any> };
};
/** One browser command of the live turn, sent the way its mounted proxy sends it. */
const command = async (servers: Record<string, any>) => {
  const response = await fetch(fixture.info.url + "/api/internal/unified-browser", { method: "POST",
    headers: { authorization: `Bearer ${turnSecret("MURAGE_CONTROL_TOKEN", servers.browser.env)}`, "content-type": "application/json" },
    body: JSON.stringify({ method: "tools/call", params: { name: "agent_browser_snapshot", arguments: {} } }) });
  return { status: response.status, text: await response.text() };
};
const endHeldTurn = async (bot: any) => {
  expect((await api("POST", `/api/bots/${bot.id}/interrupt`, { threadId: bot.threadId })).status).toBeLessThan(300);
  await expect.poll(async () => (await liveBot(bot.id)).tasks.find((t: any) => t.threadId === bot.threadId)?.busy, { timeout: 20_000 }).toBe(false);
};
/** q1025-cut4: the held turn's browser works on a fresh binding: its mounted proxy lists the browser tools, and a browser command reaches
 * the owner's Chrome as its CDP request on that binding (the fake's CDP answer is not a page document, so what Chrome was sent is the proof). */
const browserWorks = async (bot: any, held: { servers: Record<string, any> }, old: string) => {
  const [fresh] = await liveBindings(bot);
  expect(fresh?.bindingId, "no live binding after On").toBeDefined();
  expect(fresh.bindingId).not.toBe(old);
  const listed = await fetch(fixture.info.url + "/api/internal/unified-browser", { method: "POST",
    headers: { authorization: `Bearer ${turnSecret("MURAGE_CONTROL_TOKEN", held.servers.browser.env)}`, "content-type": "application/json" },
    body: JSON.stringify({ method: "tools/list", params: {} }) });
  const tools = await listed.text();
  expect(listed.status, tools).toBe(200);
  expect(tools, "the turn's browser lists no browser tools").toContain("agent_browser_snapshot");
  const record = join(fixture.info.dataDir, "extension-mode.record");
  writeFileSync(record, "");
  try {
    const reply = await command(held.servers);
    expect(readFileSync(record, "utf8").split("\n"), "the browser command never reached the owner's Chrome").toContain(`${fresh.bindingId} cdp`);
    // The reply is Chrome's own answer, checked by the app after every gate let the command through: the fake answers CDP with its task
    // record, not a page document, so the app rejects that answer's content (service.ts invalid_runtime_document). A refusal by the app
    // (stopped, paused, not connected) never reaches Chrome. A fake that answers a real snapshot is fixture work (see DECISIONS D9).
    expect(reply.text, "the browser command was refused before Chrome answered it").toBe('{"error":"invalid_runtime_document"}');
  } finally { rmSync(record, { force: true }); }
};

it("L24 Off cuts off a bot command already in flight on the owner's browser: the command that started before Off sends nothing more to Chrome once Off is stored", async () => {
  setEngine("ok"); setExtension("paired");
  const bot = await createBot("Ladder in flight off fixture", {});
  expect((await api("POST", `/api/bots/${bot.id}/browser-extension`, { action: "connect" })).status).toBe(200);
  await selectOwnersBrowser(bot, "fixture_profile");
  const made = await api("POST", `/api/bots/${bot.id}/tasks`, { title: "Second task" });
  expect(made.status, JSON.stringify(made.body)).toBe(201);
  const other = { ...bot, threadId: made.body.task.threadId as string };
  // The bot's other task is bound first, so Off's sweep stops it first; its stop is held, and the live turn's binding is still active.
  expect((await runTurn(other, "open my tax page in my browser")).servers.browser?.env?.MURAGE_BROWSER_TRANSPORT).toBe("extension");
  const held = await holdTurn(bot, "keep my bank page open in my browser");
  expect(held.servers.browser?.env?.MURAGE_BROWSER_TRANSPORT).toBe("extension");
  const [binding] = (await botBindings(bot)).filter((b) => b.threadId === bot.threadId);
  const gate = join(fixture.info.dataDir, "extension-mode");
  // Older rows leave their marks behind (they clear them when they start); a stale .stop-started would let Off's sweep run unheld.
  for (const mark of ["record", "hold", "hold-started", "hold-release", "stop-started", "stop-release"]) rmSync(`${gate}.${mark}`, { force: true });
  const sent = () => (existsSync(`${gate}.record`) ? readFileSync(`${gate}.record`, "utf8") : "").split("\n")
    .filter((line) => line.startsWith(`${binding.bindingId} `)).map((line) => line.slice(binding.bindingId.length + 1));
  try {
    // Control: before Off the live turn's command reaches Chrome as its CDP request (the fake's answer to it is not a page document,
    // so the bot is answered with an error; what Chrome was sent is the witness here).
    writeFileSync(`${gate}.record`, "");
    await command(held.servers);
    expect(sent(), "the command never reached Chrome before Off").toContain("cdp");
    // The next command is in flight: its status read is held inside Chrome.
    writeFileSync(`${gate}.hold`, `${binding.bindingId} status`);
    const inFlight = command(held.servers);
    await expect.poll(() => existsSync(`${gate}.hold-started`), { timeout: 20_000 }).toBe(true);
    // Off is written while it is in flight. Off's sweep is held on the other task's stop, so this binding is not stopped yet.
    setExtension("stop-gated");
    let settled = false;
    const off = api("PATCH", `/api/bots/${bot.id}`, { chrome: "off" }).finally(() => { settled = true; });
    await expect.poll(() => existsSync(`${gate}.stop-started`) || settled, { timeout: 20_000 }).toBe(true);
    // Control: where Off's sweep is held, it is held on the other task's stop, never on this binding's (whose stop would fence the command itself).
    if (existsSync(`${gate}.stop-started`)) expect(readFileSync(`${gate}.stop-started`, "utf8")).not.toBe(binding.bindingId);
    writeFileSync(`${gate}.record`, "");
    writeFileSync(`${gate}.hold-release`, "1");
    const answer = await inFlight;
    // The owner's Off is stored before the read returned: nothing but that read reached Chrome for this command.
    expect(sent().filter((op) => op !== "status"), `the in-flight command still drove the owner's Chrome after Off: ${answer.text}`).toEqual([]);
    writeFileSync(`${gate}.stop-release`, "1");
    expect((await off).status).toBe(200);
    expect((await liveBot(bot.id)).chrome).toBe("off");
    await endHeldTurn(bot);
  } finally {
    for (const mark of ["record", "hold", "hold-started", "hold-release", "stop-started", "stop-release"]) rmSync(`${gate}.${mark}`, { force: true });
    setExtension("paired");
  }
}, 180_000);

it("L24b the same for the bot's external browser client: its command already in flight sends nothing more to Chrome once Off is stored", async () => {
  setEngine("ok"); setExtension("paired");
  expect((await api("POST", "/api/browser-extension/clients", { action: "enabled", enabled: true })).status).toBe(200);
  const label = "Ladder in flight client fixture";
  const preview = await api("POST", "/api/browser-extension/clients", { action: "preview", label, profileId: "fixture_profile" });
  const paired = await api("POST", "/api/browser-extension/clients", { action: "pair", label, profileId: "fixture_profile", disclosureKey: preview.body.disclosure?.disclosureKey });
  expect(paired.status, JSON.stringify(paired.body)).toBe(201);
  const saved = JSON.parse(readFileSync(paired.body.config.mcpServers["murage-browser"].env.MURAGE_BROWSER_MCP_CONFIG, "utf8"));
  const client = { authorization: `Bearer ${saved.token}`, "x-murage-browser-client": saved.clientId };
  const bot = { id: paired.body.botId as string, threadId: paired.body.threadId as string };
  // The client's bot also has a task bound first, so Off's sweep stops that one first; its stop is held, the client's binding is still active.
  expect((await api("PATCH", `/api/bots/${bot.id}`, { modelSelection: { instanceId: "verification", model } })).status).toBe(200);
  const made = await api("POST", `/api/bots/${bot.id}/tasks`, { title: "Second task" });
  expect(made.status, JSON.stringify(made.body)).toBe(201);
  const other = { ...bot, threadId: made.body.task.threadId as string };
  expect((await runTurn(other, "open my council tax page in my browser")).servers.browser?.env?.MURAGE_BROWSER_TRANSPORT).toBe("extension");
  // The client is paired to the bot's first task: make it the bot's current task again (the client is let in only there).
  expect((await api("POST", `/api/bots/${bot.id}/tasks/${bot.threadId}`)).status).toBe(200);
  const call = () => fetch(fixture.info.url + "/api/browser-extension/mcp", { method: "POST", headers: { ...client, "content-type": "application/json" },
    body: JSON.stringify({ method: "tools/call", params: { name: "agent_browser_snapshot", arguments: {} } }) }).then(async (r) => ({ status: r.status, text: await r.text() }));
  const gate = join(fixture.info.dataDir, "extension-mode");
  // Older rows leave their marks behind (they clear them when they start); a stale .stop-started would let Off's sweep run unheld.
  for (const mark of ["record", "hold", "hold-started", "hold-release", "stop-started", "stop-release"]) rmSync(`${gate}.${mark}`, { force: true });
  const clientBinding = async () => (await botBindings(bot)).find((b) => b.clientId === saved.clientId);
  const sent = (bindingId: string) => (existsSync(`${gate}.record`) ? readFileSync(`${gate}.record`, "utf8") : "").split("\n")
    .filter((line) => line.startsWith(`${bindingId} `)).map((line) => line.slice(bindingId.length + 1));
  try {
    // Control: before Off the client's command reaches Chrome as its CDP request.
    const first = await call();
    const binding = await clientBinding();
    expect(binding, `the client was never bound in the owner's browser: ${first.status} ${first.text}`).toBeDefined();
    writeFileSync(`${gate}.record`, "");
    await call();
    const before = sent(binding.bindingId);
    expect(before, "the client's command never reached Chrome before Off").toContain("cdp");
    // Each client request re-reads its binding first (externalBind, covered by V7) and then the command's own status read
    // (service dispatch) precedes its CDP request: the hold is on that last read, so the command itself is what is in flight.
    const reads = before.slice(0, before.indexOf("cdp")).filter((op) => op === "status").length;
    expect(reads, `no status read before the command: ${before}`).toBeGreaterThan(0);
    writeFileSync(`${gate}.hold`, `${binding.bindingId} status ${reads - 1}`);
    const inFlight = call();
    await expect.poll(() => existsSync(`${gate}.hold-started`), { timeout: 20_000 }).toBe(true);
    setExtension("stop-gated");
    let settled = false;
    const off = api("PATCH", `/api/bots/${bot.id}`, { chrome: "off" }).finally(() => { settled = true; });
    await expect.poll(() => existsSync(`${gate}.stop-started`) || settled, { timeout: 20_000 }).toBe(true);
    // Control: where Off's sweep is held, it is held on the other task's stop, never on this binding's (whose stop would fence the command itself).
    if (existsSync(`${gate}.stop-started`)) expect(readFileSync(`${gate}.stop-started`, "utf8")).not.toBe(binding.bindingId);
    writeFileSync(`${gate}.record`, "");
    writeFileSync(`${gate}.hold-release`, "1");
    const answer = await inFlight;
    expect(sent(binding.bindingId).filter((op) => op !== "status"), `the client's in-flight command still drove the owner's Chrome after Off: ${answer.text}`).toEqual([]);
    writeFileSync(`${gate}.stop-release`, "1");
    expect((await off).status).toBe(200);
  } finally {
    for (const mark of ["record", "hold", "hold-started", "hold-release", "stop-started", "stop-release"]) rmSync(`${gate}.${mark}`, { force: true });
    setExtension("paired");
  }
}, 180_000);

for (const [row, heldOp, what] of [
  ["L25", "status", "the resume's own status read is held inside Chrome: no resume (and no bind) reaches Chrome after Off"],
  ["L25b", "resume", "the resume request itself is held inside Chrome (Chrome then makes the task live): no bind reaches Chrome after Off"],
] as const) it(`${row} Off stored while a bot command is resuming, at No limits, a hand-off from an earlier level: ${what}`, async () => {
  setEngine("ok"); setExtension("paired");
  const bot = await createBot("Ladder handoff resume off fixture", {});
  expect((await api("POST", `/api/bots/${bot.id}/browser-extension`, { action: "connect" })).status).toBe(200);
  await selectOwnersBrowser(bot, "fixture_profile");
  const made = await api("POST", `/api/bots/${bot.id}/tasks`, { title: "Second task" });
  expect(made.status, JSON.stringify(made.body)).toBe(201);
  const other = { ...bot, threadId: made.body.task.threadId as string };
  // The bot's other task is bound first, so Off's sweep stops it first; its stop is held, and this task is not stopped yet.
  expect((await runTurn(other, "open my tax page in my browser")).servers.browser?.env?.MURAGE_BROWSER_TRANSPORT).toBe("extension");
  const held = await holdTurn(bot, "look at my pension page in my browser");
  expect(held.servers.browser?.env?.MURAGE_BROWSER_TRANSPORT).toBe("extension");
  const [binding] = (await botBindings(bot)).filter((b) => b.threadId === bot.threadId);
  const gate = join(fixture.info.dataDir, "extension-mode");
  const marks = ["record", "hold", "hold-started", "hold-release", "stop-started", "stop-release", "fail-bind", "resume-activates"];
  for (const mark of marks) rmSync(`${gate}.${mark}`, { force: true });
  const sent = () => (existsSync(`${gate}.record`) ? readFileSync(`${gate}.record`, "utf8") : "").split("\n")
    .filter((line) => line.startsWith(`${binding.bindingId} `)).map((line) => line.slice(binding.bindingId.length + 1));
  const ours = async () => (await botBindings(bot)).find((b) => b.bindingId === binding.bindingId);
  const call = (name: string, args: Record<string, unknown>) => fetch(fixture.info.url + "/api/internal/unified-browser", { method: "POST",
    headers: { authorization: `Bearer ${turnSecret("MURAGE_CONTROL_TOKEN", held.servers.browser.env)}`, "content-type": "application/json" },
    body: JSON.stringify({ method: "tools/call", params: { name, arguments: args } }) }).then(async (r) => ({ status: r.status, text: await r.text() }));
  try {
    // At Ask the bot opens a new site and the owner allows it on the card, but Chrome refuses the bind that carries the grant: the task
    // fails closed for the owner (a hand-off from this earlier level, rule site-grant).
    writeFileSync(`${gate}.fail-bind`, binding.bindingId);
    const opening = call("agent_browser_open", { url: "https://ladder-handoff.test/" });
    let card: any;
    await expect.poll(async () => {
      card = ((await api("GET", `/api/threads/${bot.threadId}/messages?limit=200`)).body.messages as any[])
        .findLast((m) => m.card?.tool === "browser_extension_action" && !m.card.answered)?.card;
      return !!card;
    }, { timeout: 20_000 }).toBe(true);
    const answered = await api("POST", `/api/threads/${bot.threadId}/respond`, { requestHandle: card.requestHandle, action: "allow" });
    expect(answered.status, JSON.stringify({ answered: answered.body, card })).toBe(200);
    await opening;
    rmSync(`${gate}.fail-bind`, { force: true });
    expect(await ours(), "the failed grant did not hand the task to the owner").toMatchObject({ state: "paused", pausedReason: "handoff" });
    // The owner raises the bot to No limits while the turn is still live: its next command resumes that hand-off by itself (dispatch ->
    // resumeNoLimitsHandoff); L25 holds its status read inside Chrome, L25b the resume request that follows it.
    expect((await raiseLevel(api, bot.id, { noLimits: true, acknowledgeNoLimits: true })).status).toBe(200);
    writeFileSync(`${gate}.record`, "");
    if (heldOp === "resume") writeFileSync(`${gate}.resume-activates`, "1");
    writeFileSync(`${gate}.hold`, `${binding.bindingId} ${heldOp}`);
    const inFlight = call("agent_browser_snapshot", {});
    // Where the read is never held, the poll reports what reached Chrome and the task as the app holds it.
    await expect.poll(async () => existsSync(`${gate}.hold-started`) ? "held"
      : JSON.stringify({ sent: sent(), hold: existsSync(`${gate}.hold`) ? readFileSync(`${gate}.hold`, "utf8") : null, binding: await ours() }), { timeout: 20_000 }).toBe("held");
    // Off is stored while that read is in flight. Off's sweep is held on the other task's stop, so this task is not stopped yet.
    setExtension("stop-gated");
    let settled = false;
    const off = api("PATCH", `/api/bots/${bot.id}`, { chrome: "off" }).finally(() => { settled = true; });
    await expect.poll(() => existsSync(`${gate}.stop-started`) || settled, { timeout: 20_000 }).toBe(true);
    // Control: where Off's sweep is held, it is held on the other task's stop, never on this binding's.
    if (existsSync(`${gate}.stop-started`)) expect(readFileSync(`${gate}.stop-started`, "utf8")).not.toBe(binding.bindingId);
    writeFileSync(`${gate}.record`, "");
    writeFileSync(`${gate}.hold-release`, "1");
    const answer = await inFlight;
    // The owner's Off is stored before the held request returned: nothing but that request reached Chrome for this command after it
    // (L25: no resume and no bind; L25b: no bind of the task Chrome has just made live).
    expect(sent().filter((op) => op !== heldOp), `the hand-off was resumed in the owner's Chrome after Off: ${answer.status} ${answer.text}`).toEqual([]);
    writeFileSync(`${gate}.stop-release`, "1");
    expect((await off).status).toBe(200);
    expect((await liveBot(bot.id)).chrome).toBe("off");
    await endHeldTurn(bot);
  } finally {
    for (const mark of marks) rmSync(`${gate}.${mark}`, { force: true });
    setExtension("paired");
  }
}, 180_000);

it("L26 Off stored while a turn's admission is reading an existing task in Chrome: the admission sends no bind to Chrome after Off", async () => {
  setEngine("ok"); setExtension("paired");
  const bot = await createBot("Ladder admission read off fixture", {});
  expect((await api("POST", `/api/bots/${bot.id}/browser-extension`, { action: "connect" })).status).toBe(200);
  await selectOwnersBrowser(bot, "fixture_profile");
  const made = await api("POST", `/api/bots/${bot.id}/tasks`, { title: "Second task" });
  expect(made.status, JSON.stringify(made.body)).toBe(201);
  const other = { ...bot, threadId: made.body.task.threadId as string };
  // The bot's other task is bound first, so Off's sweep stops it first; its stop is held, and this task is not stopped yet.
  expect((await runTurn(other, "open my tax page in my browser")).servers.browser?.env?.MURAGE_BROWSER_TRANSPORT).toBe("extension");
  expect((await runTurn(bot, "open my calendar in my browser")).servers.browser?.env?.MURAGE_BROWSER_TRANSPORT).toBe("extension");
  const [binding] = (await botBindings(bot)).filter((b) => b.threadId === bot.threadId);
  const gate = join(fixture.info.dataDir, "extension-mode");
  const marks = ["record", "hold", "hold-started", "hold-release", "stop-started", "stop-release"];
  for (const mark of marks) rmSync(`${gate}.${mark}`, { force: true });
  const sent = () => (existsSync(`${gate}.record`) ? readFileSync(`${gate}.record`, "utf8") : "").split("\n")
    .filter((line) => line.startsWith(`${binding.bindingId} `)).map((line) => line.slice(binding.bindingId.length + 1));
  try {
    // The next turn's admission finds the existing task and reads it in Chrome first (ensureBinding's refresh): that read is held.
    writeFileSync(`${gate}.record`, "");
    writeFileSync(`${gate}.hold`, `${binding.bindingId} status`);
    rmSync(fixture.fixtureDumpPath, { force: true });
    const text = "open the calendar again in my browser";
    expect((await api("POST", `/api/bots/${bot.id}/messages`, { text, threadId: bot.threadId })).status).toBe(202);
    await expect.poll(async () => existsSync(`${gate}.hold-started`) ? "held"
      : JSON.stringify({ sent: sent(), hold: existsSync(`${gate}.hold`) ? readFileSync(`${gate}.hold`, "utf8") : null }), { timeout: 20_000 }).toBe("held");
    // Off is stored while that read is in flight. Off's sweep is held on the other task's stop, so this task is not stopped yet.
    setExtension("stop-gated");
    let settled = false;
    const off = api("PATCH", `/api/bots/${bot.id}`, { chrome: "off" }).finally(() => { settled = true; });
    await expect.poll(() => existsSync(`${gate}.stop-started`) || settled, { timeout: 20_000 }).toBe(true);
    if (existsSync(`${gate}.stop-started`)) expect(readFileSync(`${gate}.stop-started`, "utf8")).not.toBe(binding.bindingId);
    writeFileSync(`${gate}.record`, "");
    writeFileSync(`${gate}.hold-release`, "1");
    // The admission takes its next step before Off's sweep reaches this task (the sweep is still held on the other task's stop):
    // up to 3 s for a bind of this task to reach Chrome, then the sweep goes on. Released together, the sweep could stop this task first.
    for (let i = 0; i < 60 && !sent().includes("bind"); i++) await new Promise((r) => setTimeout(r, 50));
    writeFileSync(`${gate}.stop-release`, "1");
    expect((await off).status).toBe(200);
    await expect.poll(() => JSON.stringify(dump()?.prompt ?? "").includes(text), { timeout: 20_000 }).toBe(true);
    await expect.poll(async () => (await liveBot(bot.id)).tasks.find((t: any) => t.threadId === bot.threadId)?.busy, { timeout: 20_000 }).toBe(false);
    // The owner's Off is stored before the read returned: the admission sent no bind of this task to Chrome after it.
    expect(sent().filter((op) => op === "bind"), "the admission bound the owner's Chrome after Off").toEqual([]);
    expect((dump()?.mcpConfig?.mcpServers ?? {}).browser?.env?.MURAGE_BROWSER_TRANSPORT).not.toBe("extension");
  } finally {
    for (const mark of marks) rmSync(`${gate}.${mark}`, { force: true });
    setExtension("paired");
  }
}, 180_000);

it("L27 Off stored while the bot's external browser client is reading its existing task in Chrome: that client request sends no bind to Chrome after Off", async () => {
  setEngine("ok"); setExtension("paired");
  // The browser profile is connected first (pairing needs it; the row runs alone under -t too).
  const connector = await createBot("Ladder client read connect fixture", {});
  expect((await api("POST", `/api/bots/${connector.id}/browser-extension`, { action: "connect" })).status).toBe(200);
  expect((await api("POST", "/api/browser-extension/clients", { action: "enabled", enabled: true })).status).toBe(200);
  const label = "Ladder client read off fixture";
  const preview = await api("POST", "/api/browser-extension/clients", { action: "preview", label, profileId: "fixture_profile" });
  const paired = await api("POST", "/api/browser-extension/clients", { action: "pair", label, profileId: "fixture_profile", disclosureKey: preview.body.disclosure?.disclosureKey });
  expect(paired.status, JSON.stringify(paired.body)).toBe(201);
  const saved = JSON.parse(readFileSync(paired.body.config.mcpServers["murage-browser"].env.MURAGE_BROWSER_MCP_CONFIG, "utf8"));
  const client = { authorization: `Bearer ${saved.token}`, "x-murage-browser-client": saved.clientId };
  const bot = { id: paired.body.botId as string, threadId: paired.body.threadId as string };
  // The client's bot also has a task bound first, so Off's sweep stops that one first; its stop is held, the client's binding is still active.
  expect((await api("PATCH", `/api/bots/${bot.id}`, { modelSelection: { instanceId: "verification", model } })).status).toBe(200);
  const made = await api("POST", `/api/bots/${bot.id}/tasks`, { title: "Second task" });
  expect(made.status, JSON.stringify(made.body)).toBe(201);
  const other = { ...bot, threadId: made.body.task.threadId as string };
  expect((await runTurn(other, "open my council tax page in my browser")).servers.browser?.env?.MURAGE_BROWSER_TRANSPORT).toBe("extension");
  expect((await api("POST", `/api/bots/${bot.id}/tasks/${bot.threadId}`)).status).toBe(200);
  const call = () => fetch(fixture.info.url + "/api/browser-extension/mcp", { method: "POST", headers: { ...client, "content-type": "application/json" },
    body: JSON.stringify({ method: "tools/call", params: { name: "agent_browser_snapshot", arguments: {} } }) }).then(async (r) => ({ status: r.status, text: await r.text() }));
  const gate = join(fixture.info.dataDir, "extension-mode");
  const marks = ["record", "hold", "hold-started", "hold-release", "stop-started", "stop-release"];
  for (const mark of marks) rmSync(`${gate}.${mark}`, { force: true });
  const sent = (bindingId: string) => (existsSync(`${gate}.record`) ? readFileSync(`${gate}.record`, "utf8") : "").split("\n")
    .filter((line) => line.startsWith(`${bindingId} `)).map((line) => line.slice(bindingId.length + 1));
  try {
    // Control: the first request binds the client's task; the next one re-reads it in Chrome (externalBind -> ensureBinding's
    // refresh, the first status read of the request) and binds it again before its command.
    const first = await call();
    const binding = (await botBindings(bot)).find((b) => b.clientId === saved.clientId);
    expect(binding, `the client was never bound in the owner's browser: ${first.status} ${first.text}`).toBeDefined();
    writeFileSync(`${gate}.record`, "");
    await call();
    const before = sent(binding.bindingId);
    expect(before.slice(0, 2), `the client request did not read and then bind its task: ${before}`).toEqual(["status", "bind"]);
    // That first read is held inside Chrome; Off is stored while it is in flight (the sweep is held on the other task's stop).
    writeFileSync(`${gate}.record`, "");
    writeFileSync(`${gate}.hold`, `${binding.bindingId} status`);
    const inFlight = call();
    await expect.poll(() => existsSync(`${gate}.hold-started`) ? "held" : JSON.stringify({ sent: sent(binding.bindingId) }), { timeout: 20_000 }).toBe("held");
    setExtension("stop-gated");
    let settled = false;
    const off = api("PATCH", `/api/bots/${bot.id}`, { chrome: "off" }).finally(() => { settled = true; });
    await expect.poll(() => existsSync(`${gate}.stop-started`) || settled, { timeout: 20_000 }).toBe(true);
    // Control: where Off's sweep is held, it is held on the other task's stop, never on this binding's.
    if (existsSync(`${gate}.stop-started`)) expect(readFileSync(`${gate}.stop-started`, "utf8")).not.toBe(binding.bindingId);
    writeFileSync(`${gate}.record`, "");
    writeFileSync(`${gate}.hold-release`, "1");
    // The client request takes its next step before Off's sweep reaches this task (the sweep is still held on the other task's stop):
    // up to 3 s for a bind of this task to reach Chrome, then the sweep goes on (the route's own stop of its task may queue behind it).
    for (let i = 0; i < 60 && !sent(binding.bindingId).includes("bind"); i++) await new Promise((r) => setTimeout(r, 50));
    writeFileSync(`${gate}.stop-release`, "1");
    expect((await off).status).toBe(200);
    const answer = await inFlight;
    expect(answer.status, answer.text).toBe(403);
    // The owner's Off is stored before the read returned: the client request sent no bind of its task to Chrome after it.
    expect(sent(binding.bindingId).filter((op) => op === "bind"), `the external client bound the owner's Chrome after Off: ${sent(binding.bindingId)}`).toEqual([]);
  } finally {
    for (const mark of marks) rmSync(`${gate}.${mark}`, { force: true });
    setExtension("paired");
  }
}, 180_000);

it("L28 Off stored, and the level lowered from No limits, while a bot command's No-limits resume request is in Chrome: the grants made under No limits are dropped without a bind to Chrome", async () => {
  setEngine("ok"); setExtension("paired");
  const bot = await createBot("Ladder handoff lowered off fixture", {});
  expect((await api("POST", `/api/bots/${bot.id}/browser-extension`, { action: "connect" })).status).toBe(200);
  await selectOwnersBrowser(bot, "fixture_profile");
  const made = await api("POST", `/api/bots/${bot.id}/tasks`, { title: "Second task" });
  expect(made.status, JSON.stringify(made.body)).toBe(201);
  const other = { ...bot, threadId: made.body.task.threadId as string };
  // The bot's other task is bound first, so Off's sweep stops it first; its stop is held, and this task is not stopped yet.
  expect((await runTurn(other, "open my tax page in my browser")).servers.browser?.env?.MURAGE_BROWSER_TRANSPORT).toBe("extension");
  const held = await holdTurn(bot, "look at my pension page in my browser");
  expect(held.servers.browser?.env?.MURAGE_BROWSER_TRANSPORT).toBe("extension");
  const [binding] = (await botBindings(bot)).filter((b) => b.threadId === bot.threadId);
  const gate = join(fixture.info.dataDir, "extension-mode");
  const marks = ["record", "hold", "hold-started", "hold-release", "stop-started", "stop-release", "fail-bind", "resume-activates"];
  for (const mark of marks) rmSync(`${gate}.${mark}`, { force: true });
  const sent = () => (existsSync(`${gate}.record`) ? readFileSync(`${gate}.record`, "utf8") : "").split("\n")
    .filter((line) => line.startsWith(`${binding.bindingId} `)).map((line) => line.slice(binding.bindingId.length + 1));
  const ours = async () => (await botBindings(bot)).find((b) => b.bindingId === binding.bindingId);
  const call = (name: string, args: Record<string, unknown>) => fetch(fixture.info.url + "/api/internal/unified-browser", { method: "POST",
    headers: { authorization: `Bearer ${turnSecret("MURAGE_CONTROL_TOKEN", held.servers.browser.env)}`, "content-type": "application/json" },
    body: JSON.stringify({ method: "tools/call", params: { name, arguments: args } }) }).then(async (r) => ({ status: r.status, text: await r.text() }));
  const allowCard = async (opening: Promise<unknown>) => {
    let card: any;
    await expect.poll(async () => {
      card = ((await api("GET", `/api/threads/${bot.threadId}/messages?limit=200`)).body.messages as any[])
        .findLast((m) => m.card?.tool === "browser_extension_action" && !m.card.answered)?.card;
      return !!card;
    }, { timeout: 20_000 }).toBe(true);
    const answered = await api("POST", `/api/threads/${bot.threadId}/respond`, { requestHandle: card.requestHandle, action: "allow" });
    expect(answered.status, JSON.stringify({ answered: answered.body, card })).toBe(200);
    return opening;
  };
  const granted = "https://ladder-granted.test";
  try {
    // At Ask the owner allows one site for this task on its card (a task grant), then a second site whose bind Chrome refuses:
    // the task fails closed for the owner (a hand-off from this earlier level, rule site-grant).
    await allowCard(call("agent_browser_open", { url: `${granted}/` }));
    writeFileSync(`${gate}.fail-bind`, binding.bindingId);
    await allowCard(call("agent_browser_open", { url: "https://ladder-handoff.test/" }));
    rmSync(`${gate}.fail-bind`, { force: true });
    expect(await ours(), "the failed grant did not hand the task to the owner").toMatchObject({ state: "paused", pausedReason: "handoff" });
    // The owner raises the bot to No limits while the turn is live, then sets the granted site back to Ask: under No limits the
    // task keeps its grant, held as one made under No limits (service setSiteAccess), to be dropped when the level falls.
    expect((await raiseLevel(api, bot.id, { noLimits: true, acknowledgeNoLimits: true })).status).toBe(200);
    expect((await api("POST", `/api/bots/${bot.id}/browser-extension`, { action: "site", bindingId: binding.bindingId, origin: granted, access: "ask" })).status).toBe(200);
    // The bot's next command resumes the hand-off by itself (dispatch -> resumeNoLimitsHandoff); the resume request is held inside
    // Chrome, which then makes the task live.
    writeFileSync(`${gate}.record`, "");
    writeFileSync(`${gate}.resume-activates`, "1");
    writeFileSync(`${gate}.hold`, `${binding.bindingId} resume`);
    const inFlight = call("agent_browser_snapshot", {});
    await expect.poll(async () => existsSync(`${gate}.hold-started`) ? "held"
      : JSON.stringify({ sent: sent(), hold: existsSync(`${gate}.hold`) ? readFileSync(`${gate}.hold`, "utf8") : null, binding: await ours() }), { timeout: 20_000 }).toBe("held");
    // While it is in Chrome the owner lowers the level from No limits and stores Off (Off's sweep is held on the other task's stop).
    const lowered = await api("PATCH", `/api/bots/${bot.id}`, { settingsScope: "defaults", noLimits: false });
    expect(lowered.status, JSON.stringify(lowered.body)).toBe(200);
    setExtension("stop-gated");
    let settled = false;
    const off = api("PATCH", `/api/bots/${bot.id}`, { chrome: "off" }).finally(() => { settled = true; });
    await expect.poll(() => existsSync(`${gate}.stop-started`) || settled, { timeout: 20_000 }).toBe(true);
    if (existsSync(`${gate}.stop-started`)) expect(readFileSync(`${gate}.stop-started`, "utf8")).not.toBe(binding.bindingId);
    writeFileSync(`${gate}.record`, "");
    writeFileSync(`${gate}.hold-release`, "1");
    const answer = await inFlight;
    // Control: the task Chrome made live is the app's again, so the command went past the hand-off to the grants made under No limits.
    expect(await ours(), `the resumed task is not live: ${answer.status} ${answer.text}`).toMatchObject({ state: "active" });
    // The owner's Off is stored before the resume returned: nothing but that request reached Chrome for this command after it.
    expect(sent().filter((op) => op !== "resume"), `the command bound the owner's Chrome after Off: ${answer.status} ${answer.text}`).toEqual([]);
    writeFileSync(`${gate}.stop-release`, "1");
    expect((await off).status).toBe(200);
    expect((await liveBot(bot.id)).chrome).toBe("off");
    await endHeldTurn(bot);
  } finally {
    for (const mark of marks) rmSync(`${gate}.${mark}`, { force: true });
    setExtension("paired");
  }
}, 180_000);

it("L29 Off stored while a bot command's No-limits site ask is in the approval queue: the grant it returns sends no bind to the owner's Chrome", async () => {
  setEngine("ok"); setExtension("paired");
  const bot = await createBot("Ladder no limits site off fixture", {});
  expect((await api("POST", `/api/bots/${bot.id}/browser-extension`, { action: "connect" })).status).toBe(200);
  await selectOwnersBrowser(bot, "fixture_profile");
  const made = await api("POST", `/api/bots/${bot.id}/tasks`, { title: "Second task" });
  expect(made.status, JSON.stringify(made.body)).toBe(201);
  const other = { ...bot, threadId: made.body.task.threadId as string };
  // The bot's other task is bound first, so Off's sweep stops it first; its stop is held, and this task is not stopped yet.
  expect((await runTurn(other, "open my tax page in my browser")).servers.browser?.env?.MURAGE_BROWSER_TRANSPORT).toBe("extension");
  expect((await raiseLevel(api, bot.id, { noLimits: true, acknowledgeNoLimits: true })).status).toBe(200);
  const held = await holdTurn(bot, "look at my savings page in my browser");
  expect(held.servers.browser?.env?.MURAGE_BROWSER_TRANSPORT).toBe("extension");
  const [binding] = (await botBindings(bot)).filter((b) => b.threadId === bot.threadId);
  const gate = join(fixture.info.dataDir, "extension-mode");
  const marks = ["record", "ask-hold", "ask-hold-started", "ask-hold-release", "stop-started", "stop-release"];
  for (const mark of marks) rmSync(`${gate}.${mark}`, { force: true });
  const sent = () => (existsSync(`${gate}.record`) ? readFileSync(`${gate}.record`, "utf8") : "").split("\n")
    .filter((line) => line.startsWith(`${binding.bindingId} `)).map((line) => line.slice(binding.bindingId.length + 1));
  const ours = async () => (await botBindings(bot)).find((b) => b.bindingId === binding.bindingId);
  const call = (name: string, args: Record<string, unknown>) => fetch(fixture.info.url + "/api/internal/unified-browser", { method: "POST",
    headers: { authorization: `Bearer ${turnSecret("MURAGE_CONTROL_TOKEN", held.servers.browser.env)}`, "content-type": "application/json" },
    body: JSON.stringify({ method: "tools/call", params: { name, arguments: args } }) }).then(async (r) => ({ status: r.status, text: await r.text() }));
  try {
    // At No limits the bot opens a site the task has no grant for: the service asks the queue, which allows it by itself; the ask
    // is held at the queue's entry.
    writeFileSync(`${gate}.record`, "");
    writeFileSync(`${gate}.ask-hold`, binding.bindingId);
    const inFlight = call("agent_browser_open", { url: "https://ladder-nolimits-site.test/" });
    await expect.poll(async () => existsSync(`${gate}.ask-hold-started`) ? "held"
      : JSON.stringify({ sent: sent(), binding: await ours() }), { timeout: 20_000 }).toBe("held");
    expect(await ours(), "the task is live while the site ask waits").toMatchObject({ state: "active" });
    // While the ask waits the owner stores Off (Off's sweep is held on the other task's stop, so this task is not stopped yet).
    setExtension("stop-gated");
    let settled = false;
    const off = api("PATCH", `/api/bots/${bot.id}`, { chrome: "off" }).finally(() => { settled = true; });
    await expect.poll(() => existsSync(`${gate}.stop-started`) || settled, { timeout: 20_000 }).toBe(true);
    if (existsSync(`${gate}.stop-started`)) expect(readFileSync(`${gate}.stop-started`, "utf8")).not.toBe(binding.bindingId);
    writeFileSync(`${gate}.record`, "");
    writeFileSync(`${gate}.ask-hold-release`, "1");
    const answer = await inFlight;
    // The owner's Off is stored before the ask returned: the grant it carries reaches Chrome as no bind for this task.
    expect(sent(), `the No-limits site grant bound the owner's Chrome after Off: ${answer.status} ${answer.text}`).toEqual([]);
    // And the call itself is refused as stale (not let through on a grant kept without its bind, and not some other refusal).
    expect({ status: answer.status, code: JSON.parse(answer.text).code }, answer.text).toEqual({ status: 409, code: "browser_extension_stale_binding" });
    writeFileSync(`${gate}.stop-release`, "1");
    expect((await off).status).toBe(200);
    expect((await liveBot(bot.id)).chrome).toBe("off");
    await endHeldTurn(bot);
  } finally {
    for (const mark of marks) rmSync(`${gate}.${mark}`, { force: true });
    setExtension("paired");
  }
}, 180_000);

it("L30 control for L29: with no Off stored, the same held No-limits site ask grants the site and binds it in the owner's Chrome", async () => {
  setEngine("ok"); setExtension("paired");
  const bot = await createBot("Ladder no limits site on fixture", {});
  expect((await api("POST", `/api/bots/${bot.id}/browser-extension`, { action: "connect" })).status).toBe(200);
  await selectOwnersBrowser(bot, "fixture_profile");
  expect((await raiseLevel(api, bot.id, { noLimits: true, acknowledgeNoLimits: true })).status).toBe(200);
  const held = await holdTurn(bot, "look at my savings page in my browser");
  expect(held.servers.browser?.env?.MURAGE_BROWSER_TRANSPORT).toBe("extension");
  const [binding] = (await botBindings(bot)).filter((b) => b.threadId === bot.threadId);
  const gate = join(fixture.info.dataDir, "extension-mode");
  const marks = ["record", "ask-hold", "ask-hold-started", "ask-hold-release"];
  for (const mark of marks) rmSync(`${gate}.${mark}`, { force: true });
  const sent = () => (existsSync(`${gate}.record`) ? readFileSync(`${gate}.record`, "utf8") : "").split("\n")
    .filter((line) => line.startsWith(`${binding.bindingId} `)).map((line) => line.slice(binding.bindingId.length + 1));
  const ours = async () => (await botBindings(bot)).find((b) => b.bindingId === binding.bindingId);
  const call = (name: string, args: Record<string, unknown>) => fetch(fixture.info.url + "/api/internal/unified-browser", { method: "POST",
    headers: { authorization: `Bearer ${turnSecret("MURAGE_CONTROL_TOKEN", held.servers.browser.env)}`, "content-type": "application/json" },
    body: JSON.stringify({ method: "tools/call", params: { name, arguments: args } }) }).then(async (r) => ({ status: r.status, text: await r.text() }));
  try {
    writeFileSync(`${gate}.record`, "");
    writeFileSync(`${gate}.ask-hold`, binding.bindingId);
    const inFlight = call("agent_browser_open", { url: "https://ladder-nolimits-site.test/" });
    await expect.poll(async () => existsSync(`${gate}.ask-hold-started`) ? "held"
      : JSON.stringify({ sent: sent(), binding: await ours() }), { timeout: 20_000 }).toBe("held");
    writeFileSync(`${gate}.record`, "");
    writeFileSync(`${gate}.ask-hold-release`, "1");
    const answer = await inFlight;
    // The grant reaches Chrome as a bind first, then the navigation goes out (the fake page load fails after that; not asserted).
    expect(sent().slice(0, 1), `the No-limits site grant did not bind with no Off: ${answer.status} ${answer.text}`).toEqual(["bind"]);
    expect(sent(), answer.text).toContain("cdp");
    expect(await ours()).toMatchObject({ state: "active" });
    await endHeldTurn(bot);
  } finally {
    for (const mark of marks) rmSync(`${gate}.${mark}`, { force: true });
    setExtension("paired");
  }
}, 180_000);

// The workspace keeps at most 100 bots (POST /api/bots answers 409 past it). Each carry-on row ("Ladder sticky ...", S1m to Q3r) makes its own
// bot and needs nothing of it after the row; deleting it then keeps this file's later rows (L24 on) under that cap. Placed last so no row moves.
afterEach(async () => {
  const listed = await api("GET", "/api/bots");
  for (const bot of (listed.body?.bots ?? []) as Array<{ id: string; name?: string }>) {
    if (String(bot.name ?? "").startsWith("Ladder sticky")) await api("DELETE", `/api/bots/${bot.id}`);
  }
});

// E3 for the S, K and Q rows (ASTRA d7e9ef4c10 n4:13988): one real spawned proxy (realProxy) per held turn, behind a forwarder that records
// what the proxy sent and what the server answered. The proxy decides by itself whether it asks the sticky read (once per turn token, before
// its first command); the row reads that answer from the forwarder. Proxies close after their row.
type TurnProxy = { proxy: Awaited<ReturnType<typeof realProxy>>; fwd: Awaited<ReturnType<typeof forwarder>> };
const turnProxies = new Map<Record<string, any>, Promise<TurnProxy>>();
const turnProxy = (servers: Record<string, any>) => {
  let open = turnProxies.get(servers);
  if (!open) { open = forwarder().then(async (fwd) => ({ fwd, proxy: await realProxy(servers, fwd.url) })); turnProxies.set(servers, open); }
  return open;
};
/** One browser command of the live turn through its real proxy: the sticky read the proxy asked for it (if any) and the command's HTTP status. */
const proxyCommand = async (servers: Record<string, any>) => {
  const { proxy, fwd } = await turnProxy(servers);
  const from = fwd.seen.length;
  await proxy.call("agent_browser_snapshot");
  const sent = fwd.seen.slice(from);
  return { sticky: sent.find((c) => c.method === "murage/floor-read" && c.trigger === "sticky"), status: sent.find((c) => c.method === "tools/call")?.status };
};
afterEach(async () => {
  for (const open of turnProxies.values()) { const { proxy, fwd } = await open; await proxy.close(); await fwd.close(); }
  turnProxies.clear();
});
/** A routine run the scheduler starts (a one-off slot set to now), not the Run now button; returns once its prompt reached the engine. */
const scheduledRun = async (bot: any, routineId: string) => {
  rmSync(fixture.fixtureDumpPath, { force: true });
  const before = new Set(((await api("GET", "/api/routines")).body.runs as any[]).map((run) => run.id));
  const patched = await api("PATCH", `/api/routines/${routineId}`, { enabled: true, schedule: { type: "once", at: Date.now() - 1_000 } });
  expect(patched.status, `the routine was not scheduled: ${JSON.stringify(patched.body)}`).toBe(200);
  let run: any;
  await expect.poll(async () => (run = ((await api("GET", "/api/routines")).body.runs as any[]).find((r) => !before.has(r.id) && r.threadId))?.threadId ?? "", { timeout: 80_000 }).not.toBe("");
  expect(run.triggerSource, "the run was not started by the schedule").toBe("schedule");
  await expect.poll(() => JSON.stringify(dump()?.prompt ?? "").includes("the routine's reviews"), { timeout: 20_000 }).toBe(true);
  return { run: { ...bot, threadId: run.threadId as string }, servers: (dump()?.mcpConfig?.mcpServers ?? {}) as Record<string, any> };
};

// The scheduled tool call runs after the ladder tests that require an unmarked shared workspace.
it("browsermode extension routine: an unattended extension refusal reaches the run without a Connect card", async () => {
  setEngine("ok"); setExtension("none");
  const made = await api("POST", "/api/bots", { name: "Extension routine fixture", modelSelection: { instanceId: "routineBrowser", model } });
  expect(made.status).toBe(201);
  const bot = made.body.bot;
  await selectOwnersBrowser(bot);
  const created = await api("POST", "/api/routines", { name: "Extension check fixture", prompt: "Look up the routine's reviews", botId: bot.id,
    enabled: false, schedule: { type: "once", at: Date.now() + 60_000 }, runOn: "ember" });
  expect(created.status).toBe(201);
  try {
    const routineId = created.body.routine.id;
    await scheduledRun(bot, routineId);
    const readRun = async () => ((await api("GET", "/api/routines")).body.runs as any[]).find(row => row.routineId === routineId);
    await expect.poll(async () => (await readRun())?.status, { timeout: 20_000 }).toBe("completed");
    const run = await readRun();
    const messages = ((await api("GET", `/api/threads/${run.threadId}/messages?limit=200`)).body.messages as any[]);
    expect(messages.some(row => row.role === "bot" && row.text?.includes("The owner's browser is not connected right now."))).toBe(true);
    expect(await unavailableNotes(run.threadId), "the unattended extension run has no Connect card").toEqual([]);
  } finally { setExtension("paired"); }
}, 120_000);
