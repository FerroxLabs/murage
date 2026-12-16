// SPDX-License-Identifier: AGPL-3.0-or-later
// F32 browser ladder (1.0.25, DESIGN-JOURNEY-1024 sections 2, 3, 5), the admission half, at the real entry points: the owner
// message route (POST /api/bots/:id/messages) and the bot PATCH route, on a real server over HTTP with the isolated fake
// Claude CLI. Declared fakes, none of them the thing under test: the agent-browser binary and its native relay (so the bot's
// own browser can mount in a container), the extension broker (a profile that said hello, or none) and the "this computer"
// host descriptor. What the engine was given (its MCP mounts and system prompt), the stored task route line and the
// extension binding state are the witnesses.
// Owners: ladder + witnesses = q1025-browserladder; the stored grant = q1024-journeybuild; rulings = MAIN.
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { AGENT_BROWSER_VERSION } from "./browser-engine-release.ts";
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
const chatStore = vi.hoisted(() => ({ bots: [] as unknown[] }));
vi.mock("../src/state/store", () => ({ api: async () => ({}), useStore: () => ({ state: { bots: chatStore.bots, config: { browserProfiles: [] } }, dispatch: () => undefined }) }));
import { withTurnSecrets } from "./testing/fixture-dump.ts";
import { turnSecret } from "./turn-credential.ts";
import { boundProxyState, spawnBoundProxy } from "./testing/bound-proxy-fixture.ts";
import { raiseLevel } from "./testing/raise-level.ts";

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
  else if (rpc.method === 'tools/list') result = { tools: ['fixture_ping', 'browser_navigate'].map(name => ({ name, description: 'No computer action', inputSchema: { type: 'object', properties: {} } })) };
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
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'node:fs/promises' && String(context.parentURL ?? '').endsWith('/browser-extension-service.ts')) return { url: 'file:///ladder-fixture-held-fs.mjs', shortCircuit: true };
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url !== 'file:///ladder-fixture-held-fs.mjs') return nextLoad(url, context);
    return { format: 'module', shortCircuit: true, source: "import real from 'node:fs/promises'; import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'; const hold = globalThis.__ladderExtensionMode + '.persist-hold'; export default { ...real, async rename(...args) { if (existsSync(hold)) { rmSync(hold); writeFileSync(hold + '-started', '1'); while (!existsSync(hold + '-release')) await new Promise(r => setTimeout(r, 25)); if (readFileSync(hold + '-release', 'utf8') === 'fail') throw Object.assign(new Error('fixture: the state save failed'), { code: 'EIO' }); } return real.rename(...args); } };" };
  },
});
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
process.env.FAKE_CLAUDE_DUMP_EACH_TURN = '1';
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
    const patched = source.replace(anchors[0], 'AGENT_BROWSER_VERIFY_TIMEOUT_MS = 750')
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
  appendFileSync(join(fixture.info.dataDir, "fake-agent-browser"), `# ${mode} ${Date.now()}\n`);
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
  const patched = await api("PATCH", `/api/bots/${bot.id}`, { composio: false, ...patch });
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
const floorRead = async (servers: Record<string, any>, trigger: string, host: string) => {
  const response = await fetch(fixture.info.url + "/api/internal/unified-browser", { method: "POST",
    headers: { authorization: `Bearer ${turnSecret("MURAGE_CONTROL_TOKEN", servers.browser.env)}`, "content-type": "application/json" },
    body: JSON.stringify({ method: "murage/floor-read", params: { trigger, host } }) });
  return { status: response.status, text: await response.text() };
};
const routeLineOf = async (bot: any) => (await liveBot(bot.id)).tasks.find((t: any) => t.threadId === bot.threadId)?.routeLine;
const chromeRecord = () => join(fixture.info.dataDir, "extension-mode.record");
const reachedChrome = (bindingId: string) => (existsSync(chromeRecord()) ? readFileSync(chromeRecord(), "utf8") : "").split("\n").filter((line) => line.startsWith(`${bindingId} `));

it("C1 T1 climb: a bot check on a rung-1 read moves the turn to the owner's browser; the next command reaches Chrome and the line names the site", async () => {
  const { bot, held } = await climbFixture("Ladder climb check fixture", "on");
  try {
    await floorRead(held.servers, "challenge", "ladder-check.test");
    const bound = await botBindings(bot);
    expect(bound.map((b) => [b.threadId, b.state]), "the turn did not climb to the owner's browser").toEqual([[bot.threadId, "active"]]);
    writeFileSync(chromeRecord(), "");
    const next = await command(held.servers);
    expect(reachedChrome(bound[0].bindingId).length, `the bot's next command did not reach the owner's browser (${next.status})`).toBeGreaterThan(0);
    expect(await routeLineOf(bot)).toEqual({ state: "climbed", rung: 2, text: "Used your browser: ladder-check.test blocks bot browsers." });
    // The climb never rewrites the stored selection.
    expect((await liveBot(bot.id)).useMyChrome).not.toBe(true);
  } finally { rmSync(chromeRecord(), { force: true }); await endHeldTurn(bot); }
}, 120_000);

// ASTRA :16137 on q1026-browserbatch d0143d38b2 (owners: fix + witness = q1026-browserlaunch; ladder = q1025-browserladder; ruling = MAIN).
// A batch's next step reaches the route while the turn's running step is still in the bot's own browser, so it waits there (board :16068).
// The turn climbs to the owner's browser during that wait. The waiting step chose its transport before it waited; it must never run in
// the bot's own browser after the climb.
it("BB1026-W4 a batch step waiting behind the running step while the turn climbs to the owner's browser never runs in the bot's own browser", async () => {
  const { bot, held } = await climbFixture("Ladder batch climb fixture", "on");
  const mark = join(fixture.info.dataDir, "extension-mode");
  let first: ReturnType<typeof command> | undefined, queued: ReturnType<typeof command> | undefined;
  try {
    writeFileSync(`${mark}.native-hold`, "");
    first = command(held.servers);
    await expect.poll(() => existsSync(`${mark}.native-hold-started`), { timeout: 10_000, message: "setup: the first step never reached the bot's own browser" }).toBe(true);
    writeFileSync(`${mark}.native-record`, "");
    queued = command(held.servers);
    // The queued step reaches the route and waits behind the running one.
    await new Promise((resolve) => setTimeout(resolve, 300));
    const read = await floorRead(held.servers, "challenge", "ladder-check.test");
    expect(JSON.parse(read.text), `setup: floor-read ${read.status}`).toEqual({ climb: true });
    writeFileSync(`${mark}.native-hold-release`, "");
    expect((await first).status, "setup: the running step answered").toBe(200);
    const answer = await queued;
    expect(readFileSync(`${mark}.native-record`, "utf8"), `the queued step ran in the bot's own browser after the climb (${answer.status} ${answer.text})`).toBe("");
    expect({ status: answer.status, code: JSON.parse(answer.text).code }).toEqual({ status: 409, code: "browser_not_authorized" });
  } finally {
    writeFileSync(`${mark}.native-hold-release`, "");
    await first; await queued;
    for (const suffix of [".native-hold", ".native-hold-started", ".native-hold-release", ".native-record"]) rmSync(mark + suffix, { force: true });
    await endHeldTurn(bot);
  }
}, 120_000);

it("C2 T2 climb: a login wall on a rung-1 read moves the turn to the owner's browser with the login line", async () => {
  const { bot, held } = await climbFixture("Ladder climb login fixture", "on");
  try {
    await floorRead(held.servers, "login", "ladder-login.test");
    expect((await botBindings(bot)).map((b) => b.state), "the turn did not climb to the owner's browser").toEqual(["active"]);
    expect(await routeLineOf(bot)).toEqual({ state: "climbed", rung: 2, text: "Used your browser: ladder-login.test needs your login." });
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

it("C5 Off stored after a climb: the turn's next command is refused and nothing more reaches Chrome", async () => {
  const { bot, held } = await climbFixture("Ladder climb off fixture", "on");
  try {
    await floorRead(held.servers, "challenge", "ladder-check.test");
    const [binding] = await botBindings(bot);
    expect(binding?.state, "the turn did not climb to the owner's browser").toBe("active");
    expect((await api("PATCH", `/api/bots/${bot.id}`, { chrome: "off" })).status).toBe(200);
    writeFileSync(chromeRecord(), "");
    const next = await command(held.servers);
    expect(reachedChrome(binding.bindingId), "a command of the climbed turn reached Chrome after Off").toEqual([]);
    expect(next.status).toBe(403);
  } finally { rmSync(chromeRecord(), { force: true }); await endHeldTurn(bot); }
}, 120_000);

it("C6 a turn marked by anything but its own browsing (here another own route of the turn) does not climb on the same bot check", async () => {
  const { bot, held } = await climbFixture("Ladder climb edge fixture", "on");
  try {
    await command(held.servers);
    // Another own route of the same turn: its call marks the turn (outside tool, at that route's site), as an email read or a peer reply would.
    await fetch(fixture.info.url + "/api/internal/host-computer", { method: "POST",
      headers: { authorization: `Bearer ${turnSecret("MURAGE_CONTROL_TOKEN", held.servers.browser.env)}`, "content-type": "application/json" },
      body: JSON.stringify({ method: "tools/call", params: { name: "fixture_ping", arguments: {} } }) });
    await floorRead(held.servers, "challenge", "ladder-check.test");
    expect(await botBindings(bot), "a turn marked by another source climbed into the owner's browser").toEqual([]);
    // no climb line; the allowed computer call of this browser-mounted turn is the mid-turn move to the screen, whose line (words pending,
    // COPY-PENDING-SEAN) the host route now writes (arb-rung3a B1, q1025-rung3 r5; was toBeUndefined before that writer existed)
    expect(await routeLineOf(bot)).toEqual({ state: "screen", rung: 3, code: "midturn_screen", text: "" });
  } finally { await endHeldTurn(bot); }
}, 120_000);

it("C7 the turn's own rung-1 browser commands before the read do not stop the climb", async () => {
  const { bot, held } = await climbFixture("Ladder climb after reads fixture", "on");
  try {
    await command(held.servers); await command(held.servers);
    await floorRead(held.servers, "challenge", "ladder-check.test");
    expect((await botBindings(bot)).map((b) => b.state), "the turn's own browsing stopped the climb").toEqual(["active"]);
  } finally { await endHeldTurn(bot); }
}, 120_000);

it("C8 a climbed turn whose task in the owner's browser the owner replaced (Stop, then New task in the panel) is refused, never served by the bot's own browser", async () => {
  const { bot, held } = await climbFixture("Ladder climb dropped fixture", "on");
  try {
    await floorRead(held.servers, "challenge", "ladder-check.test");
    const [binding] = await botBindings(bot);
    expect(binding?.state, "the turn did not climb to the owner's browser").toBe("active");
    expect((await api("POST", `/api/bots/${bot.id}/browser-extension`, { action: "stop", bindingId: binding.bindingId })).status).toBe(200);
    expect((await api("POST", `/api/bots/${bot.id}/browser-extension`, { action: "newtask", bindingId: binding.bindingId })).status).toBe(200);
    const next = await command(held.servers);
    // The bot's own browser (the fake engine answers "Fixture page") must not serve it: the proxy dropped the built-in floor at the climb.
    expect(next.text, "a climbed turn fell back to the bot's own browser").not.toContain("Fixture page");
    expect(next.status).toBe(409);
  } finally { await endHeldTurn(bot); }
}, 120_000);

// Opus 32e11cd144 H1: ownerSteer is re-read on every command after a climb (index.ts ladderClimbStillAllowed), not only at the climb.
it("C9 a climbed turn that another route then marks (as an email read or a peer reply would) is refused at its next command; nothing more reaches Chrome", async () => {
  const { bot, held } = await climbFixture("Ladder climb marked after fixture", "on");
  try {
    await floorRead(held.servers, "challenge", "ladder-check.test");
    const [binding] = await botBindings(bot);
    expect(binding?.state, "the turn did not climb to the owner's browser").toBe("active");
    const marked = await fetch(fixture.info.url + "/api/internal/host-computer", { method: "POST",
      headers: { authorization: `Bearer ${turnSecret("MURAGE_CONTROL_TOKEN", held.servers.browser.env)}`, "content-type": "application/json" },
      body: JSON.stringify({ method: "tools/call", params: { name: "fixture_ping", arguments: {} } }) });
    // The other route really ran for this turn (so it marked it), rather than refusing before its mark.
    expect(marked.status, "the other route did not run for the turn").toBe(200);
    writeFileSync(chromeRecord(), "");
    const next = await command(held.servers);
    expect(reachedChrome(binding.bindingId), "a climbed turn marked by another route still reached the owner's Chrome").toEqual([]);
    expect(next.status).toBe(403);
  } finally { rmSync(chromeRecord(), { force: true }); await endHeldTurn(bot); }
}, 120_000);

// OPUS :12428 M2: the floor-read used to run before the route listened for the request closing, so a proxy that had given up (its deadline,
// or its engine gone) still got a climbed turn it never learned of. Entry point: the same route; the proxy's request is dropped while the
// climb's bind waits in Chrome.
it("C10 a floor-read the proxy drops while the climb's bind waits in Chrome climbs nothing: what was bound is stopped and the next command never reaches Chrome", async () => {
  const { bot, held } = await climbFixture("Ladder climb dropped read fixture", "on");
  const gate = join(fixture.info.dataDir, "extension-mode");
  rmSync(`${gate}.bind-started`, { force: true }); rmSync(`${gate}.bind-release`, { force: true });
  try {
    setExtension("gated");
    const dropped = new AbortController();
    const read = fetch(fixture.info.url + "/api/internal/unified-browser", { method: "POST", signal: dropped.signal,
      headers: { authorization: `Bearer ${turnSecret("MURAGE_CONTROL_TOKEN", held.servers.browser.env)}`, "content-type": "application/json" },
      body: JSON.stringify({ method: "murage/floor-read", params: { trigger: "challenge", host: "ladder-check.test" } }) }).then(() => "answered", () => "dropped");
    await expect.poll(() => existsSync(`${gate}.bind-started`), { timeout: 20_000 }).toBe(true);
    // The climb's fresh binding exists while Chrome holds its bind.
    const [binding] = await botBindings(bot);
    expect(binding?.state).toBe("active");
    dropped.abort();
    expect(await read).toBe("dropped");
    setExtension("paired");
    writeFileSync(`${gate}.bind-release`, "1");
    // What the climb bound is stopped and forgotten (MAIN-RULING :17654: what the app alone stopped leaves nothing behind).
    await expect.poll(async () => (await botBindings(bot)).map((b) => b.state), { timeout: 20_000, message: "a dropped floor-read still climbed the turn" }).toEqual([]);
    writeFileSync(chromeRecord(), "");
    await command(held.servers);
    expect(reachedChrome(binding.bindingId), "the turn's next command reached the owner's Chrome").toEqual([]);
    expect((await routeLineOf(bot))?.state).not.toBe("climbed");
  } finally { setExtension("paired"); rmSync(`${gate}.bind-release`, { force: true }); rmSync(chromeRecord(), { force: true }); await endHeldTurn(bot); }
}, 120_000);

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
it("C12 Off written while the climb's fresh bind is still saving its record: no bind reaches the owner's Chrome and nothing is bound", async () => {
  const { bot, held } = await climbFixture("Ladder climb off while saving fixture", "on");
  const hold = join(fixture.info.dataDir, "extension-mode.persist-hold");
  rmSync(`${hold}-started`, { force: true }); rmSync(`${hold}-release`, { force: true });
  writeFileSync(chromeRecord(), "");
  try {
    writeFileSync(hold, "1");
    const read = floorRead(held.servers, "challenge", "ladder-check.test");
    await expect.poll(() => existsSync(`${hold}-started`), { timeout: 20_000 }).toBe(true);
    // Off's own sweep saves behind the held save, so the write is not awaited until the release; the stored grant is read instead.
    const off = api("PATCH", `/api/bots/${bot.id}`, { chrome: "off" });
    await expect.poll(async () => (await liveBot(bot.id)).chrome, { timeout: 20_000 }).toBe("off");
    writeFileSync(`${hold}-release`, "1");
    const answered = await read;
    expect((await off).status).toBe(200);
    const sent = readFileSync(chromeRecord(), "utf8").split("\n").filter((line) => line.endsWith(" bind"));
    expect(sent, "the climb sent its bind to the owner's Chrome after Off").toEqual([]);
    expect(await liveBindings(bot)).toEqual([]);
    expect(JSON.parse(answered.text), `floor-read ${answered.status}`).toEqual({ climb: false });
    expect(await routeLineOf(bot)).toBeUndefined();
    // The refused bind leaves nothing behind for the thread: after On the same bot check climbs on a fresh binding that reaches Chrome.
    expect((await api("PATCH", `/api/bots/${bot.id}`, { chrome: "on" })).status).toBe(200);
    expect(JSON.parse((await floorRead(held.servers, "challenge", "ladder-check.test")).text)).toEqual({ climb: true });
    const [fresh] = await liveBindings(bot);
    await command(held.servers);
    expect(reachedChrome(fresh?.bindingId ?? "none").length, "after On the climb's binding did not reach the owner's Chrome").toBeGreaterThan(0);
  } finally { for (const end of ["", "-started", "-release"]) rmSync(hold + end, { force: true }); rmSync(chromeRecord(), { force: true }); await endHeldTurn(bot); }
}, 120_000);

// q1026-browser-offer (B1 of MAIN-RULING BROWSER SWARM, n4:13493; DESIGN-JOURNEY-1024 sections 0C, 2 "Stickiness", 3, 5). Owners: offer line,
// one-click OK, Undo, stickiness and these witnesses = q1026-browser-offer; the climb itself = q1025-browserladder; rulings = MAIN.
// Entry points: the live turn's browser route (murage/floor-read, then a command), the bot PATCH on the desktop app, the next owner
// message of the same thread (POST /api/bots/:id/messages, mounted servers read from the fake engine's dump).
const OFFER_HELPER = "Includes your screen as a last resort.";
it("O1 grant never set: a bot check on a rung-1 read climbs nothing and the request's line offers the one-click OK with the screen helper", async () => {
  const { bot, held } = await climbFixture("Ladder offer fixture");
  try {
    expect(JSON.parse((await floorRead(held.servers, "challenge", "ladder-offer.test")).text)).toEqual({ climb: false });
    expect(await botBindings(bot), "an unset grant climbed into the owner's browser").toEqual([]);
    expect(await routeLineOf(bot), "O1 no offer on the line").toEqual({ state: "blocked", rung: 1, text: "ladder-offer.test blocks Ladder offer fixture's browser.", button: "let-use-browser", helper: OFFER_HELPER });
    // Off offers nothing: an Off stored from Settings takes the offer off the line (one desktop click must not lift that Off).
    expect((await api("PATCH", `/api/bots/${bot.id}`, { chrome: "off" })).status).toBe(200);
    expect(await routeLineOf(bot), "O1 Off kept the offer").toBeUndefined();
  } finally { await endHeldTurn(bot); }
}, 120_000);

it("O1b grant never set: a login wall offers the same OK with the login words", async () => {
  const { bot, held } = await climbFixture("Ladder offer login fixture");
  try {
    await floorRead(held.servers, "login", "ladder-login.test");
    expect(await routeLineOf(bot), "O1b no offer on the line").toEqual({ state: "blocked", rung: 1, text: "ladder-login.test needs your login.", button: "let-use-browser", helper: OFFER_HELPER });
  } finally { await endHeldTurn(bot); }
}, 120_000);

it("O1c a turn marked by another source (not steered by the owner) gets no offer on the same bot check", async () => {
  const { bot, held } = await climbFixture("Ladder offer edge fixture");
  try {
    await command(held.servers);
    await fetch(fixture.info.url + "/api/internal/host-computer", { method: "POST",
      headers: { authorization: `Bearer ${turnSecret("MURAGE_CONTROL_TOKEN", held.servers.browser.env)}`, "content-type": "application/json" },
      body: JSON.stringify({ method: "tools/call", params: { name: "fixture_ping", arguments: {} } }) });
    await floorRead(held.servers, "challenge", "ladder-offer.test");
    // no offer; the allowed computer call of this browser-mounted turn writes the mid-turn screen line (F5 arb-rung3a B1, as F5's C6;
    // was toBeUndefined before that writer existed, q1026-basemerge)
    expect(await routeLineOf(bot), "O1c an edge turn offered the owner's browser").toEqual({ state: "screen", rung: 3, code: "midturn_screen", text: "" });
  } finally { await endHeldTurn(bot); }
}, 120_000);

it("O2 one click: the offer's PATCH stores On with the screen half, the line becomes the confirmation, the same bot check then climbs; Undo clears both and stops the task", async () => {
  const { bot, held } = await climbFixture("Ladder ok fixture");
  try {
    await floorRead(held.servers, "challenge", "ladder-offer.test");
    expect((await api("PATCH", `/api/bots/${bot.id}`, { chrome: "on", via: "offer" })).status).toBe(200);
    const granted = await liveBot(bot.id);
    expect(granted.chrome).toBe("on");
    expect(granted.screenWithBrowser, "O2 the OK that named the screen did not store the screen half").toBe(true);
    expect(await routeLineOf(bot), "O2 the offer did not become the confirmation").toEqual({ state: "granted", rung: 1, text: "Ladder ok fixture can now use your browser, and your screen as a last resort.", button: "undo" });
    // Always on: the same turn's next bot check climbs without another question.
    expect(JSON.parse((await floorRead(held.servers, "challenge", "ladder-offer.test")).text), "O2 the OK did not let the next bot check climb").toEqual({ climb: true });
    const [binding] = await botBindings(bot);
    expect(binding?.state).toBe("active");
    // Undo (the confirmation's button): not decided again, the screen half gone, the task it allowed stopped and forgotten (MAIN-RULING
    // :17654, kept by the q1026-basemerge merge: Off or an Undo of On leaves no binding behind), the confirmation gone.
    expect((await api("PATCH", `/api/bots/${bot.id}`, { chrome: null })).status, "O2 Undo refused").toBe(200);
    const undone = await liveBot(bot.id);
    expect([undone.chrome, undone.screenWithBrowser], "O2 Undo left a grant").toEqual([undefined, undefined]);
    expect((await botBindings(bot)).map((b) => b.state), "O2 Undo left the allowed task running").toEqual([]);
    writeFileSync(chromeRecord(), "");
    await command(held.servers);
    expect(reachedChrome(binding.bindingId), "O2 a command after Undo reached the owner's Chrome").toEqual([]);
  } finally { rmSync(chromeRecord(), { force: true }); await endHeldTurn(bot); }
}, 120_000);

it("O2b a bot whose screen consent was declined: the same click stores On only, and the confirmation does not mention the screen", async () => {
  const { bot, held } = await climbFixture("Ladder ok declined fixture");
  try {
    expect((await api("PATCH", `/api/bots/${bot.id}`, { hostComputerConsent: "declined" })).status).toBe(200);
    await floorRead(held.servers, "challenge", "ladder-offer.test");
    expect((await api("PATCH", `/api/bots/${bot.id}`, { chrome: "on", via: "offer" })).status).toBe(200);
    const granted = await liveBot(bot.id);
    expect([granted.chrome, granted.screenWithBrowser], "O2b a declined screen consent was lifted by a browser click").toEqual(["on", undefined]);
    expect(await routeLineOf(bot), "O2b confirmation").toEqual({ state: "granted", rung: 1, text: "Ladder ok declined fixture can now use your browser.", button: "undo" });
    // Off clears the confirmation as well (the line never says more than what is stored).
    expect((await api("PATCH", `/api/bots/${bot.id}`, { chrome: "off" })).status).toBe(200);
    expect(await routeLineOf(bot), "O2b Off kept the confirmation").toBeUndefined();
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
  const { bot, held } = await climbFixture("Ladder phone off fixture");
  try {
    await floorRead(held.servers, "challenge", "ladder-offer.test");
    expect((await api("PATCH", `/api/bots/${bot.id}`, { chrome: "on", via: "offer" })).status).toBe(200);
    expect(JSON.parse((await floorRead(held.servers, "challenge", "ladder-offer.test")).text)).toEqual({ climb: true });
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

// Stickiness (section 2): where the thread's last request ended, written when its turn ends, and the next owner turn's rung-2 start that
// reads it (MAIN-RULING n4:13577 (2)): the turn after a climbed one is a resumed session whose earlier turn marked it, so the start holds only
// because the session's carried sources were all own browsing. Entry point: the owner message route's admission (what the engine was given)
// and the live turn's browser route (the next command reaches the owner's Chrome).
/** A request that climbed on a bot check, then ran one command in the owner's browser (its own browser route marks the turn), then ended. */
const climbedRequest = async (name: string, beforeEnd?: (held: { servers: Record<string, any> }) => Promise<void>, beforeFirst?: (bot: any) => Promise<void>, beforeClimb?: (held: { servers: Record<string, any> }) => Promise<void>) => {
  const { bot, held } = await climbFixture(name, "on", beforeFirst);
  try { await beforeClimb?.(held);
    expect(JSON.parse((await floorRead(held.servers, "challenge", "ladder-sticky.test")).text)).toEqual({ climb: true });
    const [binding] = await botBindings(bot);
    writeFileSync(chromeRecord(), "");
    await command(held.servers);
    expect(reachedChrome(binding.bindingId).length, "the climbed command did not reach the owner's Chrome").toBeGreaterThan(0);
    await beforeEnd?.(held);
  } finally { rmSync(chromeRecord(), { force: true }); await endHeldTurn(bot); }
  return bot;
};
const ladderClock = () => join(fixture.info.dataDir, "extension-mode.ladder-clock");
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
it("S1m a request that ended climbed: the next owner request (memory on, resumed session) carries on in the owner's browser at its first command, with the same line; the third request too", async () => {
  const bot = await climbedRequest("Ladder sticky fixture");
  const line = await routeLineOf(bot);
  expect(line?.state, "S1m setup: request 1 did not climb").toBe("climbed");
  for (const label of ["and now the second page of reviews", "and the third page of reviews"]) {
    const next = await holdTurn(bot, label);
    try {
      expect(await carryOn(bot, next.servers), `S1m ${label}: did not carry on in the owner's browser`).toEqual({ climb: true, reached: true, ownServed: false, refused: false });
      expect(await routeLineOf(bot), "S1m the carried-on request does not show the previous request's line").toEqual(line);
    } finally { await endHeldTurn(bot); }
  }
}, 240_000);

it("K14 a carried-on request that another route then marks (as an email read would): its next command is refused and nothing more reaches Chrome; the request after does not carry on", async () => {
  const bot = await climbedRequest("Ladder sticky reread fixture");
  const next = await holdTurn(bot, "and now the second page of reviews");
  try {
    expect(await carryOn(bot, next.servers), "K14 positive control: request 2 did not carry on").toEqual({ climb: true, reached: true, ownServed: false, refused: false });
    const [binding] = await liveBindings(bot);
    const marked = await fetch(fixture.info.url + "/api/internal/host-computer", { method: "POST",
      headers: { authorization: `Bearer ${turnSecret("MURAGE_CONTROL_TOKEN", next.servers.browser.env)}`, "content-type": "application/json" },
      body: JSON.stringify({ method: "tools/call", params: { name: "fixture_ping", arguments: {} } }) });
    expect(marked.status, "the other route did not run for the turn").toBe(200);
    writeFileSync(chromeRecord(), "");
    const refused = await proxyCommand(next.servers);
    expect([refused.status, reachedChrome(binding.bindingId).length], "K14 a marked carried-on request still reached the owner's Chrome").toEqual([403, 0]);
  } finally { rmSync(chromeRecord(), { force: true }); await endHeldTurn(bot); }
  const third = await holdTurn(bot, "and the third page of reviews");
  try { expect((await carryOn(bot, third.servers)).climb, "K14 the record survived the mark").toBe(false); }
  finally { await endHeldTurn(bot); }
}, 240_000);

it("K6 a climbed request that another route then marked (an email read or a peer reply would) before it ended: the next request does not carry on; its command is served by the bot's own browser", async () => {
  const bot = await climbedRequest("Ladder sticky foreign fixture", async (held) => {
    const marked = await fetch(fixture.info.url + "/api/internal/host-computer", { method: "POST",
      headers: { authorization: `Bearer ${turnSecret("MURAGE_CONTROL_TOKEN", held.servers.browser.env)}`, "content-type": "application/json" },
      body: JSON.stringify({ method: "tools/call", params: { name: "fixture_ping", arguments: {} } }) });
    expect(marked.status, "the other route did not run for the turn").toBe(200);
  });
  const next = await holdTurn(bot, "and now the second page of reviews");
  try {
    expect(await carryOn(bot, next.servers), "K6 a request marked by another source carried on").toEqual({ climb: false, reached: false, ownServed: true, refused: false });
  } finally { await endHeldTurn(bot); }
}, 240_000);

it("K13 Off stored between the climbed request and the next: that request does not carry on and binds nothing; On again in Settings, the next one carries on", async () => {
  const bot = await climbedRequest("Ladder sticky off fixture");
  expect((await api("POST", `/api/bots/${bot.id}/browser-off`, {})).status).toBe(200);
  expect((await liveBot(bot.id)).chrome).toBe("off");
  const next = await holdTurn(bot, "and now the second page of reviews");
  try { expect(await carryOn(bot, next.servers), "K13 an Off grant carried on").toEqual({ climb: false, reached: false, ownServed: true, refused: false }); }
  finally { await endHeldTurn(bot); }
  expect((await api("PATCH", `/api/bots/${bot.id}`, { chrome: "on" })).status).toBe(200);
  const again = await holdTurn(bot, "and the third page of reviews");
  try { expect(await carryOn(bot, again.servers), "K13 On again did not carry on").toEqual({ climb: true, reached: true, ownServed: false, refused: false }); }
  finally { await endHeldTurn(bot); }
}, 240_000);

it("K15 the climbed request ended 31 min ago: the next request does not carry on; at 29 min it does", async () => {
  const bot = await climbedRequest("Ladder sticky window fixture");
  try {
    writeFileSync(ladderClock(), String(31 * 60_000));
    const late = await holdTurn(bot, "and now the second page of reviews");
    try { expect(await carryOn(bot, late.servers), "K15 a 31 min old request carried on").toEqual({ climb: false, reached: false, ownServed: true, refused: false }); }
    finally { await endHeldTurn(bot); }
  } finally { rmSync(ladderClock(), { force: true }); }
  const again = await climbedRequest("Ladder sticky window fixture two");
  try {
    writeFileSync(ladderClock(), String(29 * 60_000));
    const inside = await holdTurn(again, "and now the second page of reviews");
    try { expect(await carryOn(again, inside.servers), "K15 a 29 min old request did not carry on").toEqual({ climb: true, reached: true, ownServed: false, refused: false }); }
    finally { await endHeldTurn(again); }
  } finally { rmSync(ladderClock(), { force: true }); }
}, 240_000);

it("O6 Off works while the bot runs two threads: the paired phone's Off is stored and stops the allowed task, never 409 'stop this bot's threads' (ASTRA n4:13669)", async () => {
  const { bot, held } = await climbFixture("Ladder phone off busy fixture", "on");
  const sibling = (await api("POST", `/api/bots/${bot.id}/tasks`, { title: "Second thread" })).body.task;
  const other = { ...bot, threadId: sibling.threadId };
  try {
    expect(JSON.parse((await floorRead(held.servers, "challenge", "ladder-busy.test")).text)).toEqual({ climb: true });
    expect((await api("POST", `/api/bots/${bot.id}/messages`, { text: "__fixture_hold_authority__ and the other thread's question", threadId: other.threadId })).status).toBe(202);
    // Control: once both threads hold a direct run, a shared-settings write is refused (index.ts "Stop this bot's threads").
    await expect.poll(async () => (await api("PATCH", `/api/bots/${bot.id}`, { composio: false })).status, { timeout: 20_000 }).toBe(409);
    const off = await api("POST", `/api/bots/${bot.id}/browser-off`, {}, pairedPhone);
    expect([off.status, (await liveBot(bot.id)).chrome], "O6 the phone's Off was refused while two threads ran").toEqual([200, "off"]);
    expect((await botBindings(bot)).map((b) => b.state), "O6 the Off left the allowed task running (stopped and forgotten, :17654)").toEqual([]);
  } finally { await endHeldTurn(other); await endHeldTurn(bot); }
}, 120_000);

it("S2 a climbed request whose gates were lost (another route marked it, its next command refused): the next request does not carry on", async () => {
  const { bot, held } = await climbFixture("Ladder sticky edge fixture", "on");
  try {
    expect(JSON.parse((await floorRead(held.servers, "challenge", "ladder-sticky.test")).text)).toEqual({ climb: true });
    await fetch(fixture.info.url + "/api/internal/host-computer", { method: "POST",
      headers: { authorization: `Bearer ${turnSecret("MURAGE_CONTROL_TOKEN", held.servers.browser.env)}`, "content-type": "application/json" },
      body: JSON.stringify({ method: "tools/call", params: { name: "fixture_ping", arguments: {} } }) });
    expect((await command(held.servers)).status, "the marked climbed turn's command was not refused").toBe(403);
  } finally { await endHeldTurn(bot); }
  const next = await holdTurn(bot, "and now the second page of reviews");
  try { expect((await carryOn(bot, next.servers)).climb, "S2 a request that lost its climb's gates was carried on").toBe(false); }
  finally { await endHeldTurn(bot); }
}, 240_000);

it("S2b a climbed request whose grant went Off before its turn ended (no command after): the next request does not carry on", async () => {
  const { bot, held } = await climbFixture("Ladder sticky off end fixture", "on");
  try {
    expect(JSON.parse((await floorRead(held.servers, "challenge", "ladder-sticky.test")).text)).toEqual({ climb: true });
    expect((await api("PATCH", `/api/bots/${bot.id}`, { chrome: "off" })).status).toBe(200);
  } finally { await endHeldTurn(bot); }
  expect((await api("PATCH", `/api/bots/${bot.id}`, { chrome: "on" })).status).toBe(200);
  const next = await holdTurn(bot, "and now the second page of reviews");
  try { expect((await carryOn(bot, next.servers)).climb, "S2b a request whose grant went Off was carried on").toBe(false); }
  finally { await endHeldTurn(bot); }
}, 240_000);

it("K16 a request with no browser command (\"thanks\") between two browser requests inside 30 min: the third request still carries on", async () => {
  const bot = await climbedRequest("Ladder sticky thanks fixture");
  await holdTurn(bot, "thanks");
  await endHeldTurn(bot);
  const third = await holdTurn(bot, "and now the second page of reviews");
  try { expect(await carryOn(bot, third.servers), "K16 the no-browser request lost the carry-on").toEqual({ climb: true, reached: true, ownServed: false, refused: false }); }
  finally { await endHeldTurn(bot); }
}, 240_000);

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

it("X1 the real proxy asks ONE sticky read per turn token (two commands in a turn, then the next turn), and none on the extension transport", async () => {
  const bot = await climbedRequest("Ladder sticky proxy fixture");
  const fwd = await forwarder();
  const next = await holdTurn(bot, "and now the second page of reviews");
  const proxy = await realProxy(next.servers, fwd.url);
  try {
    writeFileSync(chromeRecord(), "");
    await proxy.call("agent_browser_snapshot");
    await proxy.call("agent_browser_snapshot");
    expect(fwd.sticky(), "X1 the proxy did not ask exactly one sticky read for the turn's two commands").toBe(1);
    expect([fwd.commands(), await reachedAny(bot)], "X1 the turn's commands did not carry on in the owner's browser").toEqual([2, true]);
    await endHeldTurn(bot);
    const third = await holdTurn(bot, "and the third page of reviews");
    proxy.nextTurn(third.servers);
    await proxy.call("agent_browser_snapshot");
    expect(fwd.sticky(), "X1 the next turn token was not asked once more").toBe(2);
    expect(boundProxyState(proxy.child), "X1 the mount sealed").toEqual({ sealed: false, refusals: 0 });
  } finally { rmSync(chromeRecord(), { force: true }); await proxy.close(); await endHeldTurn(bot); }
  // The extension transport never asks: the owner's browser is already its executor.
  const ext = await forwarder();
  const held = await holdTurn(bot, "and the fourth page of reviews");
  const extension = await realProxy(held.servers, ext.url, { MURAGE_BROWSER_TRANSPORT: "extension" });
  try {
    await extension.call("agent_browser_snapshot");
    expect([ext.sticky(), ext.commands()], "X1 the extension transport sent a sticky read").toEqual([0, 1]);
  } finally { await extension.close(); await ext.close(); await fwd.close(); await endHeldTurn(bot); }
}, 240_000);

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

it("X2 the sticky read's answer lost after the server bound the task: the proxy asks again, never sends on a guess, the mount stays up, the command reaches the owner's Chrome once", async () => {
  const bot = await climbedRequest("Ladder sticky lost answer fixture");
  const fwd = await forwarder((call, nth) => (call.trigger === "sticky" && nth === 1 ? "after" : undefined));
  const next = await holdTurn(bot, "and now the second page of reviews");
  const proxy = await realProxy(next.servers, fwd.url);
  try {
    writeFileSync(chromeRecord(), "");
    // A click: a proxy that took the repeated answer as climbed sends it as is; on rung 1 its built-in floor first reads the target (get_html).
    await proxy.call("agent_browser_click", { selector: "@e1" });
    expect(fwd.sticky(), "X2 the proxy did not ask the sticky read again after its answer was lost").toBe(2);
    expect(boundProxyState(proxy.child), "X2 a lost sticky answer sealed the mount").toEqual({ sealed: false, refusals: 0 });
    expect(fwd.seen.map((c) => c.trigger ?? c.name ?? c.method), "X2 the proxy did not ask again before its one command, or did not take the repeated answer as climbed").toEqual(["sticky", "sticky", "agent_browser_click"]);
    expect(await reachedAny(bot), "X2 the repeated read did not answer climb, so the command missed the owner's Chrome").toBe(true);
  } finally { rmSync(chromeRecord(), { force: true }); await proxy.close(); await fwd.close(); await endHeldTurn(bot); }
}, 240_000);

it("X2b both sticky reads lost before the server: one tool error, nothing sent to any browser, the mount stays up; the next call asks again and carries on", async () => {
  const bot = await climbedRequest("Ladder sticky lost both fixture");
  const fwd = await forwarder((call, nth) => (call.trigger === "sticky" && nth <= 2 ? "before" : undefined));
  const next = await holdTurn(bot, "and now the second page of reviews");
  const proxy = await realProxy(next.servers, fwd.url);
  try {
    writeFileSync(chromeRecord(), "");
    const lost = await proxy.call("agent_browser_snapshot");
    expect(fwd.sticky(), "X2b the proxy did not ask the sticky read a second time").toBe(2);
    expect([lost?.result?.isError, textOf(lost)], "X2b both lost reads did not answer the one tool error").toEqual([true, "The browser did not answer. Try again."]);
    expect([fwd.commands(), await reachedAny(bot)], "X2b a command was sent on a guess").toEqual([0, false]);
    expect(boundProxyState(proxy.child), "X2b the lost reads sealed the mount").toEqual({ sealed: false, refusals: 0 });
    await proxy.call("agent_browser_snapshot");
    expect([fwd.sticky(), fwd.commands(), await reachedAny(bot)], "X2b the next call did not ask again and carry on").toEqual([3, 1, true]);
  } finally { rmSync(chromeRecord(), { force: true }); await proxy.close(); await fwd.close(); await endHeldTurn(bot); }
}, 240_000);

// Q3 design section 4 (rows Q3r, K17): a recall tool's release labels its `memory` mark memory:own-thread only when EVERY row it hands the
// model is from the reading conversation (external-marks.ts recallRowsOutside). Entry point: the turn's memory mount route for the tool
// (POST /api/internal/memory/<route>, as the memory proxy sends it), then the turn's next browser command.
const recall = async (servers: Record<string, any>, route: string, body: object) => {
  const env = Object.values(servers).map((server: any) => server?.env).find((entry: any) => entry?.MURAGE_MEMORY_TOKEN);
  expect(env, "the turn was given the memory mount").toBeTruthy();
  const response = await fetch(`${env.MURAGE_HARNESS_URL}/api/internal/memory/${route}`, { method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${env.MURAGE_MEMORY_TOKEN}` }, body: JSON.stringify(body) });
  return { status: response.status, body: await response.json().catch(() => null) as any };
};
const RECALLS: Array<[string, string, (bot: any) => Promise<object>]> = [
  ["thread_search", "thread-search", async () => ({ query: "reviews" })],
  ["thread_list", "thread-list", async () => ({})],
];
for (const [tool, route, args] of RECALLS) it(`Q3r ${tool} of this conversation's own rows on a carried-on request: the next command still reaches the owner's Chrome`, async () => {
  const bot = await climbedRequest(`Ladder sticky recall ${tool} fixture`);
  const next = await holdTurn(bot, "and now the second page of reviews");
  try {
    expect(await carryOn(bot, next.servers), `Q3r ${tool} positive control: request 2 did not carry on`).toEqual({ climb: true, reached: true, ownServed: false, refused: false });
    const read = await recall(next.servers, route, await args(bot));
    expect(read.status, `Q3r ${tool} the recall did not answer`).toBe(200);
    writeFileSync(chromeRecord(), "");
    const after = await proxyCommand(next.servers);
    expect([after.status === 403, await reachedAny(bot)], `Q3r ${tool} recalling its own conversation took the owner's browser away`).toEqual([false, true]);
  } finally { rmSync(chromeRecord(), { force: true }); await endHeldTurn(bot); }
}, 240_000);

const K17: Array<[string, string, object]> = [["thread_search", "thread-search", { query: "reviews" }], ["thread_list", "thread-list", {}]];
for (const [tool, route, body] of K17) it(`K17 ${tool} mixing this conversation's rows with another conversation's clean row: the turn is marked as today, its next command is refused`, async () => {
  // The other conversation's clean turn runs before this conversation's first request (a turn there in between would start this one's next
  // request on a fresh engine session, whose replay mark deletes the record: K17 needs the carry-on to hold up to the recall).
  let other = "";
  const bot = await climbedRequest(`Ladder sticky mixed ${tool} fixture`, undefined, async (created) => {
    other = (await api("POST", `/api/bots/${created.id}/tasks`, { title: "Other reviews" })).body.task.threadId as string;
    await holdTurn({ ...created, threadId: other }, "the reviews of the other shop");
    await endHeldTurn({ ...created, threadId: other });
  });
  const next = await holdTurn(bot, "and now the second page of reviews");
  try {
    expect(await carryOn(bot, next.servers), `K17 ${tool} positive control: request 2 did not carry on`).toEqual({ climb: true, reached: true, ownServed: false, refused: false });
    const read = await recall(next.servers, route, body);
    expect(read.status, `K17 ${tool} the recall did not answer`).toBe(200);
    expect(JSON.stringify(read.body), `K17 ${tool} precondition: the release did not carry the other conversation`).toContain(other);
    writeFileSync(chromeRecord(), "");
    const after = await proxyCommand(next.servers);
    expect([after.status, await reachedAny(bot)], `K17 ${tool} a mixed release kept the owner's browser`).toEqual([403, false]);
  } finally { rmSync(chromeRecord(), { force: true }); await endHeldTurn(bot); }
}, 240_000);

// Q3 design section 4, the other four recall tools (Fable + Astra 2752b2587f High-3). Each reads only this conversation, so its `memory` mark
// carries the own-thread site and the next command still reaches the owner's Chrome. Entry points: thread_read through the memory mount
// (POST thread-read from a message a search released, index.ts:34094), tool_result_read through GET /api/internal/tool-result (index.ts:34895)
// on a result the climbed request saved, memory_search / memory_get through POST search / get (memory/routes.ts:111/:129) on a record this
// conversation saved before the climb. Each row first proves request 2 carried on, so a refusal at the last line is the read's own mark.
const internal = async (servers: Record<string, any>, key: string, method: string, path: string, body?: object) => {
  const env = Object.values(servers).map((server: any) => server?.env).find((entry: any) => entry && turnSecret(key, entry));
  expect(env, `the turn was given ${key}`).toBeTruthy();
  const response = await fetch(fixture.info.url + path, { method, headers: { ...(body ? { "content-type": "application/json" } : {}),
    authorization: `Bearer ${turnSecret(key, env)}` }, ...(body ? { body: JSON.stringify(body) } : {}) });
  return { status: response.status, body: await response.json().catch(() => null) as any };
};
it("Q3r thread_read of this conversation's own rows on a carried-on request: the next command still reaches the owner's Chrome", async () => {
  const bot = await climbedRequest("Ladder sticky recall thread_read fixture");
  const next = await holdTurn(bot, "and now the second page of reviews");
  try {
    expect(await carryOn(bot, next.servers), "Q3r thread_read positive control: request 2 did not carry on").toEqual({ climb: true, reached: true, ownServed: false, refused: false });
    const found = await recall(next.servers, "thread-search", { query: "look up the reviews" });
    const hit = (found.body?.hits ?? []).find((row: any) => String(row.snippet ?? "").includes("look up the reviews"));
    expect([found.status, Boolean(hit?.messageId)], "Q3r thread_read setup: the search did not release request 1's line").toEqual([200, true]);
    writeFileSync(chromeRecord(), "");
    const between = await proxyCommand(next.servers);
    expect([between.status === 403, await reachedAny(bot)], "Q3r thread_read setup: the search alone took the owner's browser away").toEqual([false, true]);
    const read = await recall(next.servers, "thread-read", { message_id: hit.messageId, direction: "after", limit: 40 });
    expect([read.status, (read.body?.rows ?? []).length > 0], "Q3r thread_read the read did not release request 1's rows").toEqual([200, true]);
    writeFileSync(chromeRecord(), "");
    const after = await proxyCommand(next.servers);
    expect([after.status === 403, await reachedAny(bot)], "Q3r thread_read reading its own conversation took the owner's browser away").toEqual([false, true]);
  } finally { rmSync(chromeRecord(), { force: true }); await endHeldTurn(bot); }
}, 240_000);

it("Q3r tool_result_read of a result the climbed request saved: the next command still reaches the owner's Chrome", async () => {
  let id = "";
  const bot = await climbedRequest("Ladder sticky recall tool_result_read fixture", async (held) => {
    const saved = await internal(held.servers, "MURAGE_COMMS_TOKEN", "POST", "/api/internal/tool-result", { text: "the first page of reviews, parked" });
    expect(saved.status, "Q3r tool_result_read setup: the climbed request did not park its result").toBe(201);
    id = String(saved.body?.id);
  });
  const next = await holdTurn(bot, "and now the second page of reviews");
  try {
    expect(await carryOn(bot, next.servers), "Q3r tool_result_read positive control: request 2 did not carry on").toEqual({ climb: true, reached: true, ownServed: false, refused: false });
    const read = await internal(next.servers, "MURAGE_COMMS_TOKEN", "GET", `/api/internal/tool-result?id=${id}&offset=0`);
    expect(read.status, "Q3r tool_result_read the read did not answer").toBe(200);
    writeFileSync(chromeRecord(), "");
    const after = await proxyCommand(next.servers);
    expect([after.status === 403, await reachedAny(bot)], "Q3r tool_result_read reading its own saved result took the owner's browser away").toEqual([false, true]);
  } finally { rmSync(chromeRecord(), { force: true }); await endHeldTurn(bot); }
}, 240_000);

// memory_*: a record saved on a marked turn carries the outside origin (F2) and is "outside", never own-thread (fail closed, outside-derived.ts
// memoryRecordsVerdict). The climbed request is marked from its climb on, and a carried-on request resumes its session, so it is a marked turn
// from its start. The own-thread record is the one request 1 saved from its own line BEFORE it climbed: no outside origin, and its line is
// not proven clean only because this conversation's own turn was then marked (test T). Request 2 carries on and recalls it.
const MEMORY_READS: Array<[string, (record: { id: string; version: number }) => [string, object]]> = [
  ["memory_search", () => ["/api/internal/memory/search", { query: "reviews" }]],
  ["memory_get", (record) => ["/api/internal/memory/get", { handles: [record] }]],
];
for (const [tool, call] of MEMORY_READS) it(`Q3r ${tool} of a record this conversation saved before the climb: the next command still reaches the owner's Chrome`, async () => {
  const name = `Ladder sticky recall ${tool} fixture`;
  let record = { id: "", version: 1 };
  const bot = await climbedRequest(name, undefined, undefined, async (held) => {
    const body = { text: `The owner reads the reviews for ${name}.`, evidence: [{ quote: `look up the reviews for ${name}` }], idempotencyKey: `q3r-${tool}` };
    let saved = await internal(held.servers, "MURAGE_MEMORY_TOKEN", "POST", "/api/internal/memory/save", body);
    for (let tries = 0; saved.status === 409 && tries < 40; tries++) {
      await new Promise((resolve) => setTimeout(resolve, 250));
      saved = await internal(held.servers, "MURAGE_MEMORY_TOKEN", "POST", "/api/internal/memory/save", body);
    }
    expect([saved.status, Boolean(saved.body?.candidateId)], `Q3r ${tool} setup: request 1 did not save its record`).toEqual([200, true]);
    record = { id: String(saved.body.candidateId), version: 1 };
    if (saved.body.remembered !== true) {
      const kept = await api("POST", "/api/memory/action", { action: "approve", id: record.id, version: 1 });
      expect(kept.status, `Q3r ${tool} setup: the owner could not keep the held record`).toBe(200);
      record = { id: record.id, version: Number(kept.body?.version ?? 1) };
    }
  });
  const next = await holdTurn(bot, "and now the second page of reviews");
  try {
    expect(await carryOn(bot, next.servers), `Q3r ${tool} positive control: request 2 did not carry on`).toEqual({ climb: true, reached: true, ownServed: false, refused: false });
    const [path, args] = call(record);
    const read = await internal(next.servers, "MURAGE_MEMORY_TOKEN", "POST", path, args);
    expect([read.status, JSON.stringify(read.body).includes(record.id)], `Q3r ${tool} the read did not hand back this conversation's record`).toEqual([200, true]);
    writeFileSync(chromeRecord(), "");
    const after = await proxyCommand(next.servers);
    expect([after.status === 403, await reachedAny(bot)], `Q3r ${tool} reading its own conversation's record took the owner's browser away`).toEqual([false, true]);
  } finally { rmSync(chromeRecord(), { force: true }); await endHeldTurn(bot); }
}, 240_000); appendedCarryOnRows(); // P1 and S1p (end of file) run here, before the L rows, as every carry-on row must.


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
it("T3a the bot's own browser didn't start: On + paired -> this turn runs in the owner's browser, its command reaches Chrome, with the one line", async () => {
  const bot = await ownBrowserBrokenFixture("Ladder own broken fixture", "on");
  const held = await holdTurn(bot, "find the opening hours of the museum");
  try {
    expect(held.servers.browser, "no browser route was mounted").toBeDefined();
    expect(held.servers.browser.env?.MURAGE_BROWSER_TRANSPORT, "the turn did not get the owner's browser").toBe("extension");
    const bound = await botBindings(bot);
    expect(bound.map((b) => [b.threadId, b.state])).toEqual([[bot.threadId, "active"]]);
    expect(await routeLineOf(bot)).toEqual({ state: "climbed", rung: 2, code: "builtin_restart", text: "Used your browser: Ladder own broken fixture's browser didn't start." });
    expect(String(dump()?.systemPrompt ?? ""), "the bot was told it has its own browser").not.toContain("This turn's browser: builtin");
    writeFileSync(chromeRecord(), "");
    const next = await command(held.servers);
    expect(reachedChrome(bound[0].bindingId).length, `the bot's command did not reach the owner's browser (${next.status} ${next.text.slice(0, 120)})`).toBeGreaterThan(0);
    // The stored selection stays the bot's own browser: the next turn tries it first again.
    expect((await liveBot(bot.id)).useMyChrome).not.toBe(true);
  } finally { rmSync(chromeRecord(), { force: true }); await endHeldTurn(bot); }
}, 120_000);
it("T3a-m a T3a turn that another route then marks (as an email read would) is refused at its next command; nothing more reaches Chrome", async () => {
  const bot = await ownBrowserBrokenFixture("Ladder own broken marked fixture", "on");
  const held = await holdTurn(bot, "find the opening hours of the library");
  try {
    const [binding] = await botBindings(bot);
    expect(binding?.state, "the turn did not get the owner's browser").toBe("active");
    expect(held.servers.browser, "no browser route was mounted").toBeDefined();
    const marked = await fetch(fixture.info.url + "/api/internal/host-computer", { method: "POST",
      headers: { authorization: `Bearer ${turnSecret("MURAGE_CONTROL_TOKEN", held.servers.browser.env)}`, "content-type": "application/json" },
      body: JSON.stringify({ method: "tools/call", params: { name: "fixture_ping", arguments: {} } }) });
    expect(marked.status, "the other route did not run for the turn").toBe(200);
    writeFileSync(chromeRecord(), "");
    const next = await command(held.servers);
    expect(reachedChrome(binding.bindingId), "a marked T3a turn still reached the owner's Chrome").toEqual([]);
    expect(next.status).toBe(403);
  } finally { rmSync(chromeRecord(), { force: true }); await endHeldTurn(bot); }
}, 120_000);
// r99 NEXT 9 (Astra db6aafb5d6 pass 2): T3a on a second own-start code. The engine path the app points at is a folder, not a file,
// so the engine check fails at admission on every platform (browser-engine.ts resolveAgentBrowserBinary -> index.ts ownBrowserIntegration
// 'builtin_check_failed'). Not a chmod: win32 checks R_OK only, so a chmod would not fail it there (Astra e50a703b89).
// builtin_missing is packaged-only and browser_sandbox_enable needs a Linux sandbox refusal: neither is reachable in this fixture.
// Before T3a-g: a completed turn leaves a download span, so a later new bot's workspace starts its turn marked (D8) and never climbs.
it("T3a-cf the bot's own engine check failed: On + paired -> this turn runs in the owner's browser, with the check-failed line", async () => {
  const bot = await ownBrowserBrokenFixture("Ladder own check failed fixture", "on");
  const binary = join(fixture.info.dataDir, "fake-agent-browser");
  renameSync(binary, binary + ".away");
  mkdirSync(binary);
  try {
    const held = await holdTurn(bot, "find the opening hours of the aquarium");
    try {
      expect(held.servers.browser?.env?.MURAGE_BROWSER_TRANSPORT, "the turn did not get the owner's browser").toBe("extension");
      expect((await botBindings(bot)).map((b) => [b.threadId, b.state])).toEqual([[bot.threadId, "active"]]);
      expect(await routeLineOf(bot)).toEqual({ state: "climbed", rung: 2, code: "builtin_check_failed", text: "Used your browser: Ladder own check failed fixture's browser didn't start." });
      const [bound] = await botBindings(bot);
      writeFileSync(chromeRecord(), "");
      const next = await command(held.servers);
      expect(reachedChrome(bound.bindingId).length, `the bot's command did not reach the owner's browser (${next.status} ${next.text.slice(0, 120)})`).toBeGreaterThan(0);
    } finally { rmSync(chromeRecord(), { force: true }); await endHeldTurn(bot); }
  } finally { rmSync(binary, { recursive: true, force: true }); renameSync(binary + ".away", binary); }
}, 120_000); appendedUnprovenRows(); // K8 (end of file) runs here, after the T3a rows that need an unmarked turn.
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
it("T3a-room the same broken browser in a room: the owner's room message runs in the owner's browser and its command reaches Chrome", async () => {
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
    expect(servers.browser, "no browser route was mounted").toBeDefined();
    expect(servers.browser.env?.MURAGE_BROWSER_TRANSPORT, "the room turn did not get the owner's browser").toBe("extension");
    const bound = (await botBindings(bot)).filter((b) => b.threadId === room.threadId);
    expect(bound.map((b) => b.state)).toEqual(["active"]);
    writeFileSync(chromeRecord(), "");
    const next = await command(servers);
    expect(reachedChrome(bound[0].bindingId).length, `the room turn's command did not reach the owner's browser (${next.status} ${next.text.slice(0, 120)})`).toBeGreaterThan(0);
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

it("L1 T3 step-down: the owner's browser never set up -> the turn runs in the bot's own browser, with the one line", async () => {
  setEngine("ok"); setExtension("none");
  const bot = await createBot("Ladder stepdown fixture", {});
  await selectOwnersBrowser(bot);
  const turn = await runTurn(bot, "check my order on the shop site");
  // Soft: a run without the ladder reports every assertion below, the route line included, not only the first that fails.
  // The bot's own browser is mounted for this turn (base: no browser at all).
  expect.soft(turn.servers.browser, "no browser route was mounted").toBeDefined();
  expect.soft(turn.servers.browser?.env?.MURAGE_BROWSER_TRANSPORT).toBeUndefined();
  // The bot hears the truth about which browser it has: its own, not the owner's.
  expect.soft(turn.system).not.toContain("OWNER'S BROWSER");
  expect.soft(turn.system).toContain("This turn's browser: builtin");
  // Until the chat renders the route line, the quiet note about the owner's browser (and its setup button) is still left.
  expect.soft(await unavailableNotes(bot.threadId)).toEqual([expect.stringContaining("browser-cause:browser_extension_setup_required")]);
  expect.soft(turn.routeLine).toEqual({ state: "stepped-down", rung: 1, code: "browser_extension_setup_required", button: "set-up-browser",
    text: "Used Ladder stepdown fixture's browser: your browser isn't set up, so Ladder stepdown fixture isn't signed in as you." });
}, 60_000);

// LEDGER B06 / ASTRA 039de9df21 H1 (q1026-browser-ui r5): Install, then Authorize connection. One Chrome profile said hello and the
// extension is connected, but the owner never authorized it (no stored profile): the owner's message is admitted without binding it.
it("UI-T1 an owner message on the owner's-browser mode with one Chrome profile online but never authorized: nothing is bound, setup is asked", async () => {
  setEngine("ok"); setExtension("paired");
  const bot = await createBot("Ladder unauthorized profile fixture", {});
  expect((await api("POST", `/api/bots/${bot.id}/browser-extension`, { action: "connect" })).status).toBe(200);
  expect(((await api("GET", `/api/bots/${bot.id}/browser-extension`)).body.profiles as any[]).map((p) => p.browser)).toEqual(["chrome"]);
  await selectOwnersBrowser(bot);
  expect((await liveBot(bot.id)).browserExtensionProfileId, "setup: a profile was stored before the turn").toBeFalsy();
  const turn = await runTurn(bot, "read my inbox page in my browser");
  expect(await botBindings(bot), "UI-T1 the turn bound a Chrome profile the owner never authorized").toEqual([]);
  expect(turn.servers.browser?.env?.MURAGE_BROWSER_TRANSPORT, "UI-T1 the turn was given the owner's browser").toBeUndefined();
  expect(await unavailableNotes(bot.threadId)).toEqual([expect.stringContaining("browser-cause:browser_extension_setup_required")]);
  expect((await liveBot(bot.id)).browserExtensionProfileId, "UI-T1 the turn stored the lone profile as the pairing").toBeFalsy();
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
    const host = async (body: object) => (await fetch(fixture.info.url + "/api/internal/host-computer", { method: "POST",
      headers: { authorization: `Bearer ${turnSecret("MURAGE_CONTROL_TOKEN", held.servers.computer.env)}`, "content-type": "application/json" },
      body: JSON.stringify(body) })).json() as Promise<any>;
    const names = ((await host({ method: "tools/list" })).tools as { name: string }[]).map((tool) => tool.name);
    expect(names).toContain("fixture_ping");
    expect.soft(names).not.toContain("browser_navigate");
    const web = await host({ method: "tools/call", params: { name: "browser_navigate", arguments: {} } });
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
    await runTurn(bot, "open my orders page in my browser bfc3");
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

it.runIf(LOCAL_MOUNTS)("L3 Off caps the screen: the bot's browser broken, this computer mounted, Off -> no handover, the no-web line", async () => {
  setEngine("hang"); setExtension("none");
  const bot = await createBot("Ladder screen cap fixture", { computer: "local" });
  await api("PATCH", `/api/bots/${bot.id}`, { chrome: "off" });
  const turn = await runTurn(bot, "book the table on the site");
  // Soft: a run without the ladder reports every assertion below, the route line included, not only the first that fails.
  expect.soft(turn.servers.computer, "this computer did not mount").toBeDefined();
  expect.soft(turn.servers.browser).toBeUndefined();
  // The owner's Off holds on the screen too: the bot is not told to carry on there.
  expect.soft(turn.system).not.toContain("BROWSER TO COMPUTER");
  expect.soft(turn.routeLine).toEqual({ state: "no-web", rung: 0, code: "builtin_restart", button: "try-again",
    text: "Ladder screen cap fixture's browser didn't start, so Ladder screen cap fixture answered without the web." });
  // Control: the same broken browser on a bot without Off still gets the handover, so the cap above is the Off and nothing else.
  const control = await createBot("Ladder screen control fixture", { computer: "local" });
  const controlTurn = await runTurn(control, "book the table on the other site");
  expect(controlTurn.servers.computer, "this computer did not mount").toBeDefined();
  expect(controlTurn.system).toContain("BROWSER TO COMPUTER: the browser route cannot serve this turn");
  // q1025-rung3 (MAIN-RULING n4:15728 (3a)): rung 3 now writes its one server line (it had none, so this row pinned undefined).
  expect(controlTurn.routeLine).toEqual({ state: "screen", rung: 3, code: "builtin_restart",
    text: "Switching to the computer: the browser is not available this turn, so I'll use the screen instead." });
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
function appendedCarryOnRows() {
// P1 (design section 6, item 7 "the memory label could lift the pay floor"): the own-thread memory label is own browsing for the LADDER only.
// The owner's carried-on request at No limits recalls this conversation's own rows (thread_search, Q3r's labelled mark); the ladder accepts
// that turn (its next command still reaches the owner's Chrome), yet the pay floor stays down: builtinFloorLift counts every mark, the label
// included. Entry point: the turn's browser route as its proxy's built-in floor gate asks it (POST /api/internal/unified-browser
// murage/floor-lift, index.ts), with that turn's token. Every turn that holds a record with a line resumes the climbed session, so its
// `earlier turn` carry mark (own browsing for the ladder) is on the turn too: the row holds only while the floor counts marks the ladder accepts.
it("P1 a carried-on request at No limits that recalls this conversation's own rows: the ladder keeps the owner's browser, the pay floor is not lifted", async () => {
  const bot = await climbedRequest("Ladder sticky floor fixture");
  expect((await raiseLevel(api, bot.id, { noLimits: true, acknowledgeNoLimits: true })).status, "P1 setup: the bot was not raised to No limits").toBe(200);
  const next = await holdTurn(bot, "and now the second page of reviews");
  try {
    expect(await carryOn(bot, next.servers), "P1 positive control: request 2 did not carry on").toEqual({ climb: true, reached: true, ownServed: false, refused: false });
    const read = await recall(next.servers, "thread-search", { query: "reviews" });
    expect(read.status, "P1 the recall did not answer").toBe(200);
    writeFileSync(chromeRecord(), "");
    const after = await proxyCommand(next.servers);
    expect([after.status === 403, await reachedAny(bot)], "P1 setup: the ladder did not accept the turn's own-thread recall").toEqual([false, true]);
    const lift = await fetch(fixture.info.url + "/api/internal/unified-browser", { method: "POST",
      headers: { authorization: `Bearer ${turnSecret("MURAGE_CONTROL_TOKEN", next.servers.browser.env)}`, "content-type": "application/json" },
      body: JSON.stringify({ method: "murage/floor-lift", params: {} }) });
    expect([lift.status, await lift.json()], "P1 the own-thread label (a mark the ladder accepts) lifted the pay floor").toEqual([200, { lift: false }]);
  } finally { rmSync(chromeRecord(), { force: true }); await endHeldTurn(bot); }
}, 240_000);

// S1p (Astra 236688e074 pass 1): on a carried-on request the proxy itself takes the climb (climbedFor), so the owner's browser's executor
// holds the floor and the proxy's built-in floor gate steps aside: a click goes straight to Chrome. A proxy that kept its rung-1 gate would
// first read the target (agent_browser_get_html), as X2's comment notes. Entry point: the real spawned proxy (E3).
it("S1p a carried-on request's click: the proxy asks the sticky read, then sends the click alone (no rung-1 floor read), and it reaches the owner's Chrome", async () => {
  const bot = await climbedRequest("Ladder sticky proxy click fixture");
  const next = await holdTurn(bot, "and now the second page of reviews");
  try {
    const { proxy, fwd } = await turnProxy(next.servers);
    writeFileSync(chromeRecord(), "");
    await proxy.call("agent_browser_click", { selector: "@e1" });
    expect(fwd.seen.map((c) => c.trigger ?? c.name ?? c.method), "S1p the proxy kept its own rung-1 floor on a carried-on request").toEqual(["sticky", "agent_browser_click"]);
    expect(await reachedAny(bot), "S1p the click missed the owner's Chrome").toBe(true);
  } finally { rmSync(chromeRecord(), { force: true }); await endHeldTurn(bot); }
}, 240_000);

// S1f (design section 6 base-RED row): as S1m, but the frame also carries a record another conversation saved on a marked turn (not clean).
// The frame marks request 2 `memory` without the own-thread label (memory/bundle.ts:762), so it does not carry on: its first command is
// served by the bot's own browser, nothing reaches the owner's. Base fa25dc5f62 started such a request in the owner's browser at admission
// and then refused it (403, no browser at all). The other conversation's marked turn runs after request 1 ended (a record held for the
// owner is in every frame, so before request 1 it would stop request 1's own climb), and the owner keeps the record.
it("S1f a carried-on request whose frame also holds another conversation's not-clean record: its first command is served by the bot's own browser, none reaches the owner's", async () => {
  const name = "Ladder sticky foreign record fixture";
  const text = `The owner compares the reviews for ${name} with the other shop.`;
  const bot = await climbedRequest(name);
  const other = { ...bot, threadId: (await api("POST", `/api/bots/${bot.id}/tasks`, { title: "Other shop" })).body.task.threadId as string };
  const held = await holdTurn(other, "the reviews of the other shop");
  try {
    const marked = await fetch(fixture.info.url + "/api/internal/host-computer", { method: "POST",
      headers: { authorization: `Bearer ${turnSecret("MURAGE_CONTROL_TOKEN", held.servers.browser.env)}`, "content-type": "application/json" },
      body: JSON.stringify({ method: "tools/call", params: { name: "fixture_ping", arguments: {} } }) });
    expect(marked.status, "S1f setup: the other conversation's turn was not marked").toBe(200);
    const body = { text, evidence: [{ quote: "the reviews of the other shop" }], idempotencyKey: "s1f-foreign" };
    let saved = await internal(held.servers, "MURAGE_MEMORY_TOKEN", "POST", "/api/internal/memory/save", body);
    for (let tries = 0; saved.status === 409 && tries < 40; tries++) {
      await new Promise((resolve) => setTimeout(resolve, 250));
      saved = await internal(held.servers, "MURAGE_MEMORY_TOKEN", "POST", "/api/internal/memory/save", body);
    }
    expect([saved.status, Boolean(saved.body?.candidateId)], "S1f setup: the other conversation did not save its record").toEqual([200, true]);
    if (saved.body.remembered !== true) expect((await api("POST", "/api/memory/action", { action: "approve", id: String(saved.body.candidateId), version: 1 })).status, "S1f setup: the owner could not keep the record").toBe(200);
  } finally { await endHeldTurn(other); }
  const next = await holdTurn(bot, "and now compare the reviews with the other shop");
  try {
    expect(JSON.stringify(dump() ?? {}), "S1f setup: request 2's frame does not carry the other conversation's record").toContain(text);
    const carried = await carryOn(bot, next.servers);
    expect([carried.refused, carried.reached, carried.ownServed], "S1f the first command was not served by the bot's own browser").toEqual([false, false, true]);
    expect(carried.climb, "S1f a frame with another conversation's record carried on").toBe(false);
  } finally { await endHeldTurn(bot); }
}, 240_000);

// K9r (FABLE n4:14071: "a scheduled routine carries on"): an owner routine's runs share the routine's own conversation (routines.ts adopts the
// first run's task as routine.threadId and later runs reuse it). Its first turn is the routine's, not the owner's typing (owner-routine-*,
// never owner-direct), so no record is born (rule 2, browser-floor-lift.ts:40-44), although the ladder lets an owner routine climb
// (ladderSteersAsOwner). Each run starts a fresh engine session, whose replay mark would delete a record too (rule 3; DECISIONS D48).
// Entry point: POST /api/routines/:id/run (the Run now button), the run's turn browser route for the climb, then the second run's first
// command through the real spawned proxy (E3).
const routineRun = async (bot: any, routineId: string) => {
  rmSync(fixture.fixtureDumpPath, { force: true });
  const started = await api("POST", `/api/routines/${routineId}/run`);
  expect(started.status, `the routine did not run: ${JSON.stringify(started.body)}`).toBeLessThan(300);
  const runId = started.body.run.id as string;
  let threadId = "";
  await expect.poll(async () => (threadId = ((await api("GET", "/api/routines")).body.runs as any[]).find((run) => run.id === runId)?.threadId ?? ""), { timeout: 20_000 }).not.toBe("");
  await expect.poll(() => JSON.stringify(dump()?.prompt ?? "").includes("the routine's reviews"), { timeout: 20_000 }).toBe(true);
  return { run: { ...bot, threadId }, servers: (dump()?.mcpConfig?.mcpServers ?? {}) as Record<string, any> };
};
it("K9r an owner routine whose first run climbed: its next run (same conversation) does not carry on; no record is born on a turn that is not the owner's typing", async () => {
  const { bot } = await climbFixture("Ladder sticky routine fixture", "on");
  await endHeldTurn(bot);
  const created = await api("POST", "/api/routines", { name: "Reviews round", prompt: "__fixture_hold_authority__ look up the routine's reviews", botId: bot.id, enabled: false,
    schedule: { type: "interval", everyMinutes: 30, anchorAt: Date.now() }, timeoutMinutes: 20, permissionMode: "ask" });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  const routineId = created.body.routine.id as string;
  const first = await routineRun(bot, routineId);
  try {
    expect(JSON.parse((await floorRead(first.servers, "challenge", "ladder-sticky.test")).text), "K9r setup: the owner's routine did not climb").toEqual({ climb: true });
    writeFileSync(chromeRecord(), "");
    await command(first.servers);
    expect(await reachedAny(bot), "K9r setup: the routine's climbed command did not reach the owner's Chrome").toBe(true);
  } finally { rmSync(chromeRecord(), { force: true }); await endHeldTurn(first.run); }
  const second = await routineRun(bot, routineId);
  try {
    expect(second.run.threadId, "K9r setup: the second run did not reuse the routine's conversation").toBe(first.run.threadId);
    const carried = await carryOn(bot, second.servers);
    expect([carried.reached, carried.ownServed, carried.climb], "K9r the routine's next run carried on in the owner's browser").toEqual([false, true, false]);
  } finally { await endHeldTurn(second.run); }
}, 240_000);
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
/** An owner routine (as K9r) whose first run, started by `start`, climbed and reached the owner's Chrome; the run has ended. */
const climbedRoutine = async (name: string, start: (bot: any, routineId: string) => Promise<{ run: any; servers: Record<string, any> }>) => {
  const { bot } = await climbFixture(name, "on");
  await endHeldTurn(bot);
  const created = await api("POST", "/api/routines", { name: "Reviews round", prompt: "__fixture_hold_authority__ look up the routine's reviews", botId: bot.id, enabled: false,
    schedule: { type: "interval", everyMinutes: 30, anchorAt: Date.now() + 3_600_000 }, timeoutMinutes: 20, permissionMode: "ask" });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  const routineId = created.body.routine.id as string;
  const first = await start(bot, routineId);
  try {
    expect(JSON.parse((await floorRead(first.servers, "challenge", "ladder-sticky.test")).text), "setup: the owner's routine did not climb").toEqual({ climb: true });
    writeFileSync(chromeRecord(), "");
    await command(first.servers);
    expect(await reachedAny(bot), "setup: the routine's climbed command did not reach the owner's Chrome").toBe(true);
  } finally { rmSync(chromeRecord(), { force: true }); await endHeldTurn(first.run); }
  return { bot, routineId, threadId: first.run.threadId as string };
};
// K9o (design K9 shape, FABLE n4:14143): the conversation's FIRST turn is not the owner's typing (an owner routine's run, which may climb), then
// the owner types the next request into that same conversation (owner-direct, POST /api/bots/:id/messages). No record was born on the routine's
// turn (rule 2, born only on an owner-direct first turn, browser-floor-lift.ts:44), so the owner's request does not carry on. Unlike design K9's
// unproven first turn (D49), a routine's climb is allowed, so the request after it is a real candidate for the carry-on.
it("K9o an owner routine's first run climbed, then the owner types into that conversation: the request does not carry on and is served by the bot's own browser", async () => {
  const { bot, threadId } = await climbedRoutine("Ladder sticky routine owner fixture", routineRun);
  const owner = { ...bot, threadId };
  const next = await holdTurn(owner, "and now the second page of the routine's reviews");
  try {
    const carried = await carryOn(owner, next.servers);
    expect([carried.reached, carried.ownServed, carried.climb], "K9o a conversation the routine began carried on for the owner").toEqual([false, true, false]);
  } finally { await endHeldTurn(owner); }
}, 240_000);
// K9s (OPUS/FABLE/ASTRA: the SCHEDULED trigger): K9r with both runs started by the scheduler (routines.ts, triggerSource "schedule"), not Run now.
it("K9s a scheduled owner routine whose first run climbed: its next scheduled run (same conversation) does not carry on", async () => {
  const { bot, routineId, threadId } = await climbedRoutine("Ladder sticky scheduled routine fixture", scheduledRun);
  const second = await scheduledRun(bot, routineId);
  try {
    expect(second.run.threadId, "K9s setup: the second run did not reuse the routine's conversation").toBe(threadId);
    const carried = await carryOn(bot, second.servers);
    expect([carried.reached, carried.ownServed, carried.climb], "K9s the routine's next scheduled run carried on in the owner's browser").toEqual([false, true, false]);
  } finally { await endHeldTurn(second.run); }
}, 300_000); }
// K8 runs after the T3a rows that need an unmarked turn (registered on T3a-cf's last line): an unproven turn is a marked turn whose writes
// open a download span (outside-wire.ts spanTurn), which marks every later turn's folder `downloaded file` (as the L rows' downloads).
function appendedUnprovenRows() {
// K8 (design section 3 rules 1-2, owner-only carry-on; ASTRA 2e0399ee64 n4:14070, FABLE/OPUS n4:14068/:14071). Entry point: the owner
// message route POST /api/bots/:id/messages with no desktop or phone proof (requestOrigin -> "unproven", index.ts:32327). Such a turn begins
// (rule 1 holds the record) and vouches as not owner-direct (index.ts:18806, browser-floor-lift.ts:40), and, being under another audience,
// starts a fresh engine session whose replay marks it `earlier turn` (index.ts:18580), which deletes the record (rule 3). The decisive
// command goes through the real spawned proxy (E3), as in S1m, whose owner-first control is GREEN in this file. The design's K9 (an
// unproven FIRST turn, then the owner climbs) cannot be set up: after such a turn the owner's own climb is refused (DECISIONS D49); K9r
// above is the reachable first-turn row.
/** One turn of words nobody proved were the owner's, sent on the bot's conversation and answered with no tool; returns once it settled. */
const unprovenTurn = async (bot: any, text: string) => {
  rmSync(fixture.fixtureDumpPath, { force: true });
  const sent = await api("POST", `/api/bots/${bot.id}/messages`, { text, threadId: bot.threadId }, { "content-type": "application/json" });
  expect(sent.status, `the unproven send was not taken: ${JSON.stringify(sent.body)}`).toBe(202);
  await expect.poll(() => JSON.stringify(dump()?.prompt ?? "").includes(text), { timeout: 20_000 }).toBe(true);
  await expect.poll(async () => (await liveBot(bot.id)).tasks.find((t: any) => t.threadId === bot.threadId)?.busy, { timeout: 20_000 }).toBe(false);
};
it("K8 an unproven send answered with no tool between two owner requests: the record is gone, the next request does not carry on and is served by the bot's own browser", async () => {
  const bot = await climbedRequest("Ladder sticky unproven between fixture");
  await unprovenTurn(bot, "what did the second page of reviews say");
  const next = await holdTurn(bot, "and now the second page of reviews");
  try {
    const carried = await carryOn(bot, next.servers);
    expect([carried.reached, carried.ownServed, carried.climb], "K8 a turn the owner did not type left the carry-on in place").toEqual([false, true, false]);
  } finally { await endHeldTurn(bot); }
}, 240_000);
}
