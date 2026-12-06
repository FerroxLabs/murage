// SPDX-License-Identifier: AGPL-3.0-or-later
// F32 browser ladder (1.0.25, DESIGN-JOURNEY-1024 sections 2, 3, 5), the admission half, at the real entry points: the owner
// message route (POST /api/bots/:id/messages) and the bot PATCH route, on a real server over HTTP with the isolated fake
// Claude CLI. Declared fakes, none of them the thing under test: the agent-browser binary and its native relay (so the bot's
// own browser can mount in a container), the extension broker (a profile that said hello, or none) and the "this computer"
// host descriptor. What the engine was given (its MCP mounts and system prompt), the stored task route line and the
// extension binding state are the witnesses.
// Owners: ladder + witnesses = q1025-browserladder; the stored grant = q1024-journeybuild; rulings = MAIN.
import { appendFileSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { AGENT_BROWSER_VERSION } from "./browser-engine-release.ts";
import { BROWSER_UNAVAILABLE_PREFIX } from "../shared/browser-unavailable.ts";
import { shouldMountLocalComputer } from "./local-routing.ts";
import { confirmedBrowserFields } from "./testing/browser-choice.ts";
import { fakeHostDescriptorSource } from "./testing/fake-host-descriptor.ts";
import { withTurnSecrets } from "./testing/fixture-dump.ts";
import { turnSecret } from "./turn-credential.ts";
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
      return { configPath: '/fixture-only/no-native-registration',
        profiles: () => paired() ? [{ version: 1, type: 'hello', profileId: 'fixture_profile', browser: readFileSync(globalThis.__ladderExtensionMode, 'utf8').trim() === 'edge-only' ? 'edge' : 'chrome', extensionVersion: '1', capabilities: ['scoped_cdp', 'durable_stop', 'explicit_share', 'manual_pause', 'unexpected_input_pause', 'engine_cdp_v1', 'ordered_requests_v1'] }] : [],
        close: async () => {},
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
const climbFixture = async (name: string, grant?: "on" | "off") => {
  setEngine("ok"); setExtension("paired");
  const bot = await createBot(name, {});
  expect((await api("POST", `/api/bots/${bot.id}/browser-extension`, { action: "connect" })).status).toBe(200);
  if (grant) expect((await api("PATCH", `/api/bots/${bot.id}`, { chrome: grant })).status).toBe(200);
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
      expect(await routeLineOf(bot)).toBeUndefined();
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
    dropped.abort();
    expect(await read).toBe("dropped");
    setExtension("paired");
    writeFileSync(`${gate}.bind-release`, "1");
    await expect.poll(async () => (await botBindings(bot)).map((b) => b.state), { timeout: 20_000, message: "a dropped floor-read still climbed the turn" }).toEqual(["stopped"]);
    const [binding] = await botBindings(bot);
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
  // Pin for Off then On: under Off the binding that Off stopped is never started again (one binding ever existed, and it is stopped).
  expect((await botBindings(bot)).map((b) => b.state)).toEqual(["stopped"]);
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
  // A fresh binding serves; the one Off stopped stays stopped (nothing it held comes back).
  expect((await botBindings(bot)).map((b) => [b.bindingId === before.bindingId, b.state]).sort()).toEqual([[false, "active"], [true, "stopped"]]);
  expect(second.routeLine).toBeUndefined();
  // The fresh binding is the task's binding from here on: a later turn makes no third one.
  const third = await runTurn(bot, "and once more");
  expect(third.servers.browser?.env?.MURAGE_BROWSER_TRANSPORT).toBe("extension");
  expect(await botBindings(bot)).toHaveLength(2);
}, 120_000);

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
    expect((await botBindings(bot)).find((x) => x.bindingId === a.bindingId)?.state, "Off's sweep did not stop the task it reached first").toBe("stopped");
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

it("L11 the owner's own Stop of a task is not undone by Off then On (T6: the ladder does not move around an owner act)", async () => {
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
  // Off found the binding stopped already, so it is not one that Off stopped: On gives it no fresh task either.
  await offThenOn(bot);
  const third = await runTurn(bot, "open the bookings a third time");
  expect((await botBindings(bot)).map((b) => b.state), "the owner's Stop was undone by Off then On").toEqual(["stopped"]);
  expect(third.servers.browser).toBeUndefined();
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
  // Control: Off stopped the half-made binding (its sweep found it; V16 has the case where it did not) and nothing else was bound.
  expect((await botBindings(bot)).map((b) => b.state)).toEqual(["stopped"]);
  expect((await api("PATCH", `/api/bots/${bot.id}`, { chrome: "on" })).status).toBe(200);
  const second = await runTurn(bot, "read the invoices page again");
  expect(second.servers.browser?.env?.MURAGE_BROWSER_TRANSPORT, "the turn after On did not get the owner's browser").toBe("extension");
  expect((await botBindings(bot)).map((b) => b.state).sort()).toEqual(["active", "stopped"]);
}, 150_000);

it("L13 the owner's own Stop that lands while Off is still stopping that binding wins: Off then On starts nothing for it", async () => {
  setEngine("ok"); setExtension("paired");
  const bot = await createBot("Ladder stop during off fixture", {});
  expect((await api("POST", `/api/bots/${bot.id}/browser-extension`, { action: "connect" })).status).toBe(200);
  await selectOwnersBrowser(bot, "fixture_profile");
  const first = await runTurn(bot, "open my tickets in my browser");
  expect(first.servers.browser?.env?.MURAGE_BROWSER_TRANSPORT).toBe("extension");
  const [binding] = await liveBindings(bot);
  const gate = join(fixture.info.dataDir, "extension-mode");
  rmSync(`${gate}.stop-started`, { force: true }); rmSync(`${gate}.stop-release`, { force: true });
  setExtension("stop-gated");
  const off = api("PATCH", `/api/bots/${bot.id}`, { chrome: "off" });
  // Off's sweep has read the binding as live and is waiting on its own Stop of it; the owner presses Stop on that binding now.
  await expect.poll(() => existsSync(`${gate}.stop-started`), { timeout: 20_000 }).toBe(true);
  const stopped = await api("POST", `/api/bots/${bot.id}/browser-extension`, { action: "stop", bindingId: binding.bindingId });
  expect(stopped.status, JSON.stringify(stopped.body)).toBe(200);
  writeFileSync(`${gate}.stop-release`, "1");
  expect((await off).status).toBe(200);
  setExtension("paired");
  expect((await api("PATCH", `/api/bots/${bot.id}`, { chrome: "on" })).status).toBe(200);
  const second = await runTurn(bot, "open the tickets again");
  expect((await botBindings(bot)).map((b) => b.state), "the owner's Stop was undone by Off then On").toEqual(["stopped"]);
  expect(second.servers.browser).toBeUndefined();
}, 150_000);

it("L14 the owner's Stop in the Chrome side panel on one task, while Off is still stopping another task of the bot, wins: Off then On starts nothing for it", async () => {
  setEngine("ok"); setExtension("paired");
  const bot = await createBot("Ladder panel stop during off fixture", {});
  expect((await api("POST", `/api/bots/${bot.id}/browser-extension`, { action: "connect" })).status).toBe(200);
  await selectOwnersBrowser(bot, "fixture_profile");
  const made = await api("POST", `/api/bots/${bot.id}/tasks`, { title: "Second task" });
  expect(made.status, JSON.stringify(made.body)).toBe(201);
  const other = { ...bot, threadId: made.body.task.threadId as string };
  expect((await runTurn(bot, "open my orders in my browser")).servers.browser?.env?.MURAGE_BROWSER_TRANSPORT).toBe("extension");
  expect((await runTurn(other, "open my returns in my browser")).servers.browser?.env?.MURAGE_BROWSER_TRANSPORT).toBe("extension");
  const of = async (threadId: string) => (await botBindings(bot)).filter((b) => b.threadId === threadId);
  const [a] = await of(bot.threadId), [b] = await of(other.threadId);
  // Control: two live tasks of one bot, and Off's sweep meets the first task's binding first.
  expect((await botBindings(bot)).map((x) => [x.bindingId, x.state])).toEqual([[a.bindingId, "active"], [b.bindingId, "active"]]);
  const gate = join(fixture.info.dataDir, "extension-mode");
  for (const mark of ["stop-started", "stop-release", "panel-stop"]) rmSync(`${gate}.${mark}`, { force: true });
  writeFileSync(`${gate}.echo-stops`, "1");
  try {
    setExtension("stop-gated");
    const off = api("PATCH", `/api/bots/${bot.id}`, { chrome: "off" });
    // Off's sweep has read both bindings as live and is waiting on its Stop of the first; the owner presses Stop on the second in Chrome.
    await expect.poll(() => existsSync(`${gate}.stop-started`), { timeout: 20_000 }).toBe(true);
    writeFileSync(`${gate}.panel-stop`, b.bindingId);
    // Control: the app heard Chrome's event for the second task while the sweep had still not reached it.
    await expect.poll(async () => (await of(other.threadId)).map((x) => x.state), { timeout: 20_000 }).toEqual(["stopped"]);
    expect((await of(bot.threadId)).length).toBe(1);
    writeFileSync(`${gate}.stop-release`, "1");
    expect((await off).status).toBe(200);
    setExtension("paired");
    expect((await api("PATCH", `/api/bots/${bot.id}`, { chrome: "on" })).status).toBe(200);
    const again = await runTurn(other, "open the returns again");
    expect((await of(other.threadId)).map((x) => x.state), "the owner's side-panel Stop was undone by Off then On").toEqual(["stopped"]);
    expect(again.servers.browser).toBeUndefined();
    // The task that only Off stopped (Chrome sent the same 'stopped' event for the app's own stop of it) still gets its fresh binding.
    const first = await runTurn(bot, "open the orders again");
    expect((await of(bot.threadId)).map((x) => x.state).sort(), "Chrome's echo of the app's own stop was taken for the owner's Stop").toEqual(["active", "stopped"]);
    expect(first.servers.browser?.env?.MURAGE_BROWSER_TRANSPORT).toBe("extension");
  } finally { rmSync(`${gate}.echo-stops`, { force: true }); setExtension("paired"); }
}, 200_000);

it("L15 the owner's Stop in Chrome that Chrome has not reported yet when Off stops the same task wins: Off then On starts nothing for it", async () => {
  setEngine("ok"); setExtension("paired");
  const bot = await createBot("Ladder unreported panel stop fixture", {});
  expect((await api("POST", `/api/bots/${bot.id}/browser-extension`, { action: "connect" })).status).toBe(200);
  await selectOwnersBrowser(bot, "fixture_profile");
  expect((await runTurn(bot, "open my parcels in my browser")).servers.browser?.env?.MURAGE_BROWSER_TRANSPORT).toBe("extension");
  const [binding] = await liveBindings(bot);
  const gate = join(fixture.info.dataDir, "extension-mode");
  writeFileSync(`${gate}.echo-stops`, "1");
  try {
    // Chrome has taken the owner's Stop; the app still shows the task as live when the Off write arrives.
    writeFileSync(`${gate}.chrome-stop`, binding.bindingId);
    expect((await botBindings(bot)).map((b) => b.state)).toEqual(["active"]);
    expect((await api("PATCH", `/api/bots/${bot.id}`, { chrome: "off" })).status).toBe(200);
    // Control: Chrome took the Stop before the app's own stop reached it (the file is consumed by the app's first command for the task).
    expect(existsSync(`${gate}.chrome-stop`)).toBe(false);
    expect((await botBindings(bot)).map((b) => b.state)).toEqual(["stopped"]);
    expect((await api("PATCH", `/api/bots/${bot.id}`, { chrome: "on" })).status).toBe(200);
    const again = await runTurn(bot, "open the parcels again");
    expect((await botBindings(bot)).map((b) => b.state), "the owner's Stop in Chrome was undone by Off then On").toEqual(["stopped"]);
    expect(again.servers.browser).toBeUndefined();
  } finally { rmSync(`${gate}.echo-stops`, { force: true }); rmSync(`${gate}.chrome-stop`, { force: true }); }
}, 150_000);

it("L16 the owner's Stop in Chrome that a failed status read of the next turn has half taken in, before Chrome reports it and Off stops the same task, wins: Off then On starts nothing for it", async () => {
  setEngine("ok"); setExtension("paired");
  const bot = await createBot("Ladder half read panel stop fixture", {});
  expect((await api("POST", `/api/bots/${bot.id}/browser-extension`, { action: "connect" })).status).toBe(200);
  await selectOwnersBrowser(bot, "fixture_profile");
  const made = await api("POST", `/api/bots/${bot.id}/tasks`, { title: "Second task" });
  expect(made.status, JSON.stringify(made.body)).toBe(201);
  const other = { ...bot, threadId: made.body.task.threadId as string };
  expect((await runTurn(bot, "open my invoices in my browser")).servers.browser?.env?.MURAGE_BROWSER_TRANSPORT).toBe("extension");
  expect((await runTurn(other, "open my receipts in my browser")).servers.browser?.env?.MURAGE_BROWSER_TRANSPORT).toBe("extension");
  const of = async (threadId: string) => (await botBindings(bot)).filter((b) => b.threadId === threadId);
  const [binding] = await of(bot.threadId);
  const gate = join(fixture.info.dataDir, "extension-mode");
  writeFileSync(`${gate}.echo-stops`, "1");
  try {
    // Chrome has taken the owner's Stop (event still owed) and holds a tab the app does not know. The next owner turn reads the task's
    // status: the read takes in Chrome's new generation and then fails on that tab, so the app still shows the task as live.
    writeFileSync(`${gate}.chrome-stop-tab`, "1");
    writeFileSync(`${gate}.chrome-stop`, binding.bindingId);
    const during = await runTurn(bot, "open the invoices again");
    // Control: that turn's read is what reached Chrome first, it got no owner's browser, and the task still reads live in the app.
    expect(existsSync(`${gate}.chrome-stop`)).toBe(false);
    expect(during.servers.browser?.env?.MURAGE_BROWSER_TRANSPORT).not.toBe("extension");
    expect((await botBindings(bot)).map((b) => b.state)).toEqual(["active", "active"]);
    expect((await api("PATCH", `/api/bots/${bot.id}`, { chrome: "off" })).status).toBe(200);
    expect((await botBindings(bot)).map((b) => b.state)).toEqual(["stopped", "stopped"]);
    expect((await api("PATCH", `/api/bots/${bot.id}`, { chrome: "on" })).status).toBe(200);
    const again = await runTurn(bot, "and the invoices once more");
    expect((await of(bot.threadId)).map((b) => b.state), "the owner's Stop in Chrome was undone by Off then On").toEqual(["stopped"]);
    expect(again.servers.browser).toBeUndefined();
    // Control: the route is back after On. The bot's other task, which only Off stopped, gets its fresh binding.
    const second = await runTurn(other, "open the receipts again");
    expect((await of(other.threadId)).map((b) => b.state).sort(), "the task that only Off stopped was not started again after On").toEqual(["active", "stopped"]);
    expect(second.servers.browser?.env?.MURAGE_BROWSER_TRANSPORT).toBe("extension");
  } finally { for (const mark of ["echo-stops", "chrome-stop", "chrome-stop-tab"]) rmSync(`${gate}.${mark}`, { force: true }); }
}, 240_000);

it("L17 the same half-read Stop in Chrome, taken in by another stop of the app while Off's sweep is still stopping the bot's other task, wins: Off then On starts nothing for it", async () => {
  setEngine("ok"); setExtension("paired");
  const bot = await createBot("Ladder second stop fixture", {});
  expect((await api("POST", `/api/bots/${bot.id}/browser-extension`, { action: "connect" })).status).toBe(200);
  await selectOwnersBrowser(bot, "fixture_profile");
  const made = await api("POST", `/api/bots/${bot.id}/tasks`, { title: "Second task" });
  expect(made.status, JSON.stringify(made.body)).toBe(201);
  const other = { ...bot, threadId: made.body.task.threadId as string };
  expect((await runTurn(bot, "open my bills in my browser")).servers.browser?.env?.MURAGE_BROWSER_TRANSPORT).toBe("extension");
  expect((await runTurn(other, "open my refunds in my browser")).servers.browser?.env?.MURAGE_BROWSER_TRANSPORT).toBe("extension");
  const of = async (threadId: string) => (await botBindings(bot)).filter((b) => b.threadId === threadId);
  const [a] = await of(bot.threadId), [b] = await of(other.threadId);
  expect((await botBindings(bot)).map((x) => [x.bindingId, x.state])).toEqual([[a.bindingId, "active"], [b.bindingId, "active"]]);
  const gate = join(fixture.info.dataDir, "extension-mode");
  for (const mark of ["stop-started", "stop-release", "panel-stop"]) rmSync(`${gate}.${mark}`, { force: true });
  writeFileSync(`${gate}.echo-stops`, "1");
  try {
    setExtension("stop-gated");
    const off = api("PATCH", `/api/bots/${bot.id}`, { chrome: "off" });
    // Off's sweep has read both tasks as live and waits on its Stop of the first. The owner presses Stop on the second in Chrome
    // (event owed, a tab the app does not know), and the bot's browser switch is turned off: that stop of the second task is refused
    // as stale, reads Chrome's new generation, and is accepted on its second try. It is not what stopped the task, and neither is Off's.
    await expect.poll(() => existsSync(`${gate}.stop-started`), { timeout: 20_000 }).toBe(true);
    writeFileSync(`${gate}.chrome-stop-tab`, "1");
    writeFileSync(`${gate}.chrome-stop`, b.bindingId);
    expect((await api("PATCH", `/api/bots/${bot.id}`, { browser: false })).status).toBe(200);
    // Control: the switch's stop reached Chrome before Off's sweep reached the second task.
    expect(existsSync(`${gate}.chrome-stop`)).toBe(false);
    expect((await of(other.threadId)).map((x) => x.state)).toEqual(["stopped"]);
    writeFileSync(`${gate}.stop-release`, "1");
    expect((await off).status).toBe(200);
    setExtension("paired");
    expect((await api("PATCH", `/api/bots/${bot.id}`, { browser: true, chrome: "on" })).status).toBe(200);
    const again = await runTurn(other, "open the refunds again");
    expect((await of(other.threadId)).map((x) => x.state), "the owner's Stop in Chrome was undone by Off then On").toEqual(["stopped"]);
    expect(again.servers.browser).toBeUndefined();
    // Control: the route is back after On. The task that Off's own stop stopped gets its fresh binding.
    const first = await runTurn(bot, "open the bills again");
    expect((await of(bot.threadId)).map((x) => x.state).sort()).toEqual(["active", "stopped"]);
    expect(first.servers.browser?.env?.MURAGE_BROWSER_TRANSPORT).toBe("extension");
  } finally { for (const mark of ["echo-stops", "chrome-stop", "chrome-stop-tab"]) rmSync(`${gate}.${mark}`, { force: true }); setExtension("paired"); }
}, 240_000);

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

it("L18 the owner's Stop in Chrome that a failed status read of a live bot COMMAND has half taken in, before Chrome reports it and Off stops the same task, wins: Off then On starts nothing for it", async () => {
  setEngine("ok"); setExtension("paired");
  const bot = await createBot("Ladder command read panel stop fixture", {});
  expect((await api("POST", `/api/bots/${bot.id}/browser-extension`, { action: "connect" })).status).toBe(200);
  await selectOwnersBrowser(bot, "fixture_profile");
  const made = await api("POST", `/api/bots/${bot.id}/tasks`, { title: "Second task" });
  expect(made.status, JSON.stringify(made.body)).toBe(201);
  const other = { ...bot, threadId: made.body.task.threadId as string };
  expect((await runTurn(other, "open my statements in my browser")).servers.browser?.env?.MURAGE_BROWSER_TRANSPORT).toBe("extension");
  // The turn stays open on the owner's browser, so its own browser commands reach the task while it is live.
  const held = await holdTurn(bot, "keep my payslips open in my browser");
  expect(held.servers.browser?.env?.MURAGE_BROWSER_TRANSPORT).toBe("extension");
  const of = async (threadId: string) => (await botBindings(bot)).filter((b) => b.threadId === threadId);
  const [binding] = await of(bot.threadId);
  const gate = join(fixture.info.dataDir, "extension-mode");
  writeFileSync(`${gate}.echo-stops`, "1");
  try {
    // Chrome has taken the owner's Stop (event still owed) and holds a tab the app does not know. The turn's next command reads the
    // task's status (service documentFor): the read takes in Chrome's new generation and then fails on that tab.
    writeFileSync(`${gate}.chrome-stop-tab`, "1");
    writeFileSync(`${gate}.chrome-stop`, binding.bindingId);
    const refused = await command(held.servers);
    // Control: that command's read is what reached Chrome first, it failed on the unknown tab, and the task still reads live in the app.
    expect(existsSync(`${gate}.chrome-stop`)).toBe(false);
    expect(refused.text).toContain("document_reconciliation_required");
    expect((await botBindings(bot)).map((b) => b.state)).toEqual(["active", "active"]);
    await endHeldTurn(bot);
    expect((await api("PATCH", `/api/bots/${bot.id}`, { chrome: "off" })).status).toBe(200);
    expect((await botBindings(bot)).map((b) => b.state)).toEqual(["stopped", "stopped"]);
    expect((await api("PATCH", `/api/bots/${bot.id}`, { chrome: "on" })).status).toBe(200);
    const again = await runTurn(bot, "open the payslips again");
    expect((await of(bot.threadId)).map((b) => b.state), "the owner's Stop in Chrome was undone by Off then On").toEqual(["stopped"]);
    expect(again.servers.browser).toBeUndefined();
    // Control: the route is back after On. The bot's other task, which only Off stopped, gets its fresh binding.
    const second = await runTurn(other, "open the statements again");
    expect((await of(other.threadId)).map((b) => b.state).sort(), "the task that only Off stopped was not started again after On").toEqual(["active", "stopped"]);
    expect(second.servers.browser?.env?.MURAGE_BROWSER_TRANSPORT).toBe("extension");
  } finally { for (const mark of ["echo-stops", "chrome-stop", "chrome-stop-tab"]) rmSync(`${gate}.${mark}`, { force: true }); }
}, 240_000);

it("L19 a task the owner paused is not turned into a fresh live task by Off then On", async () => {
  setEngine("ok"); setExtension("paired");
  const bot = await createBot("Ladder paused off on fixture", {});
  expect((await api("POST", `/api/bots/${bot.id}/browser-extension`, { action: "connect" })).status).toBe(200);
  await selectOwnersBrowser(bot, "fixture_profile");
  expect((await runTurn(bot, "open my pension page in my browser")).servers.browser?.env?.MURAGE_BROWSER_TRANSPORT).toBe("extension");
  const [binding] = await liveBindings(bot);
  const paused = await api("POST", `/api/bots/${bot.id}/browser-extension`, { action: "pause", bindingId: binding.bindingId });
  expect(paused.status, JSON.stringify(paused.body)).toBe(200);
  expect((await botBindings(bot)).map((b) => b.state)).toEqual(["paused"]);
  expect((await api("PATCH", `/api/bots/${bot.id}`, { chrome: "off" })).status).toBe(200);
  expect((await botBindings(bot)).map((b) => b.state)).toEqual(["stopped"]);
  expect((await api("PATCH", `/api/bots/${bot.id}`, { chrome: "on" })).status).toBe(200);
  const again = await runTurn(bot, "open the pension page again");
  expect((await botBindings(bot)).map((b) => b.state), "the owner's Pause was turned into a fresh live task by Off then On").toEqual(["stopped"]);
  expect(again.servers.browser).toBeUndefined();
}, 150_000);

it("L19b the owner's Pause pressed while Murage for Chrome is away (the app holds it; no read ever saw Chrome paused) is not turned into a fresh live task by Off then On", async () => {
  setEngine("ok"); setExtension("paired");
  const bot = await createBot("Ladder away pause off on fixture", {});
  expect((await api("POST", `/api/bots/${bot.id}/browser-extension`, { action: "connect" })).status).toBe(200);
  await selectOwnersBrowser(bot, "fixture_profile");
  expect((await runTurn(bot, "open my savings page in my browser")).servers.browser?.env?.MURAGE_BROWSER_TRANSPORT).toBe("extension");
  const [binding] = await liveBindings(bot);
  try {
    // Chrome is away (the task shows offline): the app takes the owner's Pause and holds it; nothing reaches Chrome, which still holds the task live. Off's stop below reaches it and is accepted, but the task was the owner's Pause.
    setExtension("none");
    const paused = await api("POST", `/api/bots/${bot.id}/browser-extension`, { action: "pause", bindingId: binding.bindingId });
    expect(paused.status, JSON.stringify(paused.body)).toBe(200);
    expect((await botBindings(bot)).map((b) => b.state)).toEqual(["offline"]);
  } finally { setExtension("paired"); }
  expect((await botBindings(bot)).map((b) => b.state), "Chrome is back: the app still holds the owner's Pause").toEqual(["paused"]);
  expect((await api("PATCH", `/api/bots/${bot.id}`, { chrome: "off" })).status).toBe(200);
  expect((await botBindings(bot)).map((b) => b.state)).toEqual(["stopped"]);
  expect((await api("PATCH", `/api/bots/${bot.id}`, { chrome: "on" })).status).toBe(200);
  const again = await runTurn(bot, "open the savings page again");
  expect((await botBindings(bot)).map((b) => b.state), "the owner's Pause was turned into a fresh live task by Off then On").toEqual(["stopped"]);
  expect(again.servers.browser).toBeUndefined();
}, 150_000);

it("L20 the owner's Pause in Chrome that a failed status read has half taken in, before Chrome reports it and Off stops the same task, is not turned into a fresh live task by Off then On", async () => {
  setEngine("ok"); setExtension("paired");
  const bot = await createBot("Ladder half read panel pause fixture", {});
  expect((await api("POST", `/api/bots/${bot.id}/browser-extension`, { action: "connect" })).status).toBe(200);
  await selectOwnersBrowser(bot, "fixture_profile");
  const made = await api("POST", `/api/bots/${bot.id}/tasks`, { title: "Second task" });
  expect(made.status, JSON.stringify(made.body)).toBe(201);
  const other = { ...bot, threadId: made.body.task.threadId as string };
  expect((await runTurn(bot, "open my tax page in my browser")).servers.browser?.env?.MURAGE_BROWSER_TRANSPORT).toBe("extension");
  expect((await runTurn(other, "open my insurance page in my browser")).servers.browser?.env?.MURAGE_BROWSER_TRANSPORT).toBe("extension");
  const of = async (threadId: string) => (await botBindings(bot)).filter((b) => b.threadId === threadId);
  const [binding] = await of(bot.threadId);
  const gate = join(fixture.info.dataDir, "extension-mode");
  try {
    // Chrome has taken the owner's Pause (event not reported) and holds a tab the app does not know. The next owner turn reads the
    // task's status: the read takes in Chrome's new generation and then fails on that tab, so the app still shows the task as live.
    writeFileSync(`${gate}.chrome-pause-tab`, "1");
    writeFileSync(`${gate}.chrome-pause`, binding.bindingId);
    const during = await runTurn(bot, "open the tax page again");
    // Control: that turn's read is what reached Chrome first, it got no owner's browser, and the task still reads live in the app.
    expect(existsSync(`${gate}.chrome-pause`)).toBe(false);
    expect(during.servers.browser?.env?.MURAGE_BROWSER_TRANSPORT).not.toBe("extension");
    expect((await botBindings(bot)).map((b) => b.state)).toEqual(["active", "active"]);
    expect((await api("PATCH", `/api/bots/${bot.id}`, { chrome: "off" })).status).toBe(200);
    expect((await botBindings(bot)).map((b) => b.state)).toEqual(["stopped", "stopped"]);
    expect((await api("PATCH", `/api/bots/${bot.id}`, { chrome: "on" })).status).toBe(200);
    const again = await runTurn(bot, "and the tax page once more");
    expect((await of(bot.threadId)).map((b) => b.state), "the owner's Pause in Chrome was turned into a fresh live task by Off then On").toEqual(["stopped"]);
    expect(again.servers.browser).toBeUndefined();
    // Control: the route is back after On. The bot's other task, which only Off stopped, gets its fresh binding.
    const second = await runTurn(other, "open the insurance page again");
    expect((await of(other.threadId)).map((b) => b.state).sort(), "the task that only Off stopped was not started again after On").toEqual(["active", "stopped"]);
    expect(second.servers.browser?.env?.MURAGE_BROWSER_TRANSPORT).toBe("extension");
  } finally { for (const mark of ["chrome-pause", "chrome-pause-tab"]) rmSync(`${gate}.${mark}`, { force: true }); }
}, 240_000);

it("L21 over-fix excluded: a task the owner paused and then resumed in Chrome is live again, so Off then On still gives the next turn a fresh binding", async () => {
  setEngine("ok"); setExtension("paired");
  const bot = await createBot("Ladder resumed off on fixture", {});
  expect((await api("POST", `/api/bots/${bot.id}/browser-extension`, { action: "connect" })).status).toBe(200);
  await selectOwnersBrowser(bot, "fixture_profile");
  expect((await runTurn(bot, "open my loyalty page in my browser")).servers.browser?.env?.MURAGE_BROWSER_TRANSPORT).toBe("extension");
  const [binding] = await liveBindings(bot);
  expect((await api("POST", `/api/bots/${bot.id}/browser-extension`, { action: "pause", bindingId: binding.bindingId })).status).toBe(200);
  // A turn while paused reads the task's status and sees it paused (the app notes that Chrome does not hold it live).
  expect((await runTurn(bot, "open the loyalty page again")).servers.browser?.env?.MURAGE_BROWSER_TRANSPORT).not.toBe("extension");
  const gate = join(fixture.info.dataDir, "extension-mode");
  try {
    // The owner presses Resume in Chrome: the next read reaches Chrome first, and Chrome's 'resumed' event makes the task live again.
    writeFileSync(`${gate}.chrome-resume`, binding.bindingId);
    await runTurn(bot, "the loyalty page, please");
    expect(existsSync(`${gate}.chrome-resume`)).toBe(false);
    await expect.poll(async () => (await botBindings(bot)).map((b) => b.state), { timeout: 20_000 }).toEqual(["active"]);
    await offThenOn(bot);
    const again = await runTurn(bot, "and the loyalty page once more");
    expect((await botBindings(bot)).map((b) => [b.bindingId === binding.bindingId, b.state]).sort(), "a task live again after the owner's Resume was not started again after Off then On").toEqual([[false, "active"], [true, "stopped"]]);
    expect(again.servers.browser?.env?.MURAGE_BROWSER_TRANSPORT).toBe("extension");
  } finally { rmSync(`${gate}.chrome-resume`, { force: true }); }
}, 240_000);

it("L22 the half-read Stop in Chrome wins even when the owner then closes in Chrome the tab that made the read fail: stop()'s own read, which then completes with the task stopped, does not clear what was seen, and Off then On starts nothing for it", async () => {
  setEngine("ok"); setExtension("paired");
  const bot = await createBot("Ladder half read closed tab fixture", {});
  expect((await api("POST", `/api/bots/${bot.id}/browser-extension`, { action: "connect" })).status).toBe(200);
  await selectOwnersBrowser(bot, "fixture_profile");
  const made = await api("POST", `/api/bots/${bot.id}/tasks`, { title: "Second task" });
  expect(made.status, JSON.stringify(made.body)).toBe(201);
  const other = { ...bot, threadId: made.body.task.threadId as string };
  expect((await runTurn(bot, "open my invoices in my browser")).servers.browser?.env?.MURAGE_BROWSER_TRANSPORT).toBe("extension");
  expect((await runTurn(other, "open my receipts in my browser")).servers.browser?.env?.MURAGE_BROWSER_TRANSPORT).toBe("extension");
  const of = async (threadId: string) => (await botBindings(bot)).filter((b) => b.threadId === threadId);
  const [binding] = await of(bot.threadId);
  const gate = join(fixture.info.dataDir, "extension-mode");
  writeFileSync(`${gate}.echo-stops`, "1");
  try {
    // As L16: Chrome has taken the owner's Stop (event owed) and holds a tab the app does not know; the next turn's read half takes it in.
    writeFileSync(`${gate}.chrome-stop-tab`, "1");
    writeFileSync(`${gate}.chrome-stop`, binding.bindingId);
    const during = await runTurn(bot, "open the invoices again");
    expect(existsSync(`${gate}.chrome-stop`)).toBe(false);
    expect(during.servers.browser?.env?.MURAGE_BROWSER_TRANSPORT).not.toBe("extension");
    expect((await botBindings(bot)).map((b) => b.state)).toEqual(["active", "active"]);
    // Then the owner closes that tab in Chrome, so Off's stop of the task is answered with nothing the app cannot take in.
    writeFileSync(`${gate}.chrome-drop-tab`, binding.bindingId);
    expect((await api("PATCH", `/api/bots/${bot.id}`, { chrome: "off" })).status).toBe(200);
    expect(existsSync(`${gate}.chrome-drop-tab`), "Off's stop never reached Chrome for that task").toBe(false);
    expect((await botBindings(bot)).map((b) => b.state)).toEqual(["stopped", "stopped"]);
    expect((await api("PATCH", `/api/bots/${bot.id}`, { chrome: "on" })).status).toBe(200);
    const again = await runTurn(bot, "and the invoices once more");
    expect((await of(bot.threadId)).map((b) => b.state), "a completed stopped read cleared the owner's Stop in Chrome, and Off then On undid it").toEqual(["stopped"]);
    expect(again.servers.browser).toBeUndefined();
    // Control: the bot's other task, which only Off stopped, gets its fresh binding after On.
    const second = await runTurn(other, "open the receipts again");
    expect((await of(other.threadId)).map((b) => b.state).sort(), "the task that only Off stopped was not started again after On").toEqual(["active", "stopped"]);
    expect(second.servers.browser?.env?.MURAGE_BROWSER_TRANSPORT).toBe("extension");
  } finally { for (const mark of ["echo-stops", "chrome-stop", "chrome-stop-tab", "chrome-drop-tab"]) rmSync(`${gate}.${mark}`, { force: true }); }
}, 240_000);

// Last in the file: it restarts the server (Chrome's tasks survive in the fake's file; every other bot's binding comes back paused).
it("L23 the owner's Stop in Chrome half taken in by a failed status read, then the app restarts before Chrome reports it (the note was memory only): Off then On starts nothing for it", async () => {
  setEngine("ok"); setExtension("paired");
  const bot = await createBot("Ladder restart window fixture", {});
  expect((await api("POST", `/api/bots/${bot.id}/browser-extension`, { action: "connect" })).status).toBe(200);
  await selectOwnersBrowser(bot, "fixture_profile");
  expect((await runTurn(bot, "open my statements in my browser")).servers.browser?.env?.MURAGE_BROWSER_TRANSPORT).toBe("extension");
  const [binding] = await botBindings(bot);
  const gate = join(fixture.info.dataDir, "extension-mode");
  try {
    writeFileSync(`${gate}.chrome-stop-tab`, "1");
    writeFileSync(`${gate}.chrome-stop`, binding.bindingId);
    const during = await runTurn(bot, "open the statements again");
    expect(existsSync(`${gate}.chrome-stop`)).toBe(false);
    expect(during.servers.browser?.env?.MURAGE_BROWSER_TRANSPORT).not.toBe("extension");
    expect((await botBindings(bot)).map((b) => b.state)).toEqual(["active"]);
    // The owner works in another task of the bot before the restart: its bind saves every binding, so the generation the half read took
    // in is on disk and the first read after the restart is a plain read at that same generation (nothing is taken in again).
    const before = await api("POST", `/api/bots/${bot.id}/tasks`, { title: "Before the restart" });
    expect(before.status, JSON.stringify(before.body)).toBe(201);
    expect((await runTurn({ ...bot, threadId: before.body.task.threadId as string }, "open my receipts in my browser")).servers.browser?.env?.MURAGE_BROWSER_TRANSPORT).toBe("extension");
    const of = async () => (await botBindings(bot)).filter((b) => b.threadId === bot.threadId).map((b) => b.state);
    // The app restarts before Chrome's 'stopped' event: the event is lost and so is everything the app kept in memory about the read.
    await fixture.restart();
    headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": ((await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json()) as { secret: string }).secret };
    // Chrome is still there (the fixture's start-up writes 'none'), and the extension runtime starts on demand after a restart: the owner
    // opens the browser setup (a real owner act, it touches no task), and the runtime's hello steps read Chrome.
    setExtension("paired");
    expect((await api("POST", `/api/bots/${bot.id}/browser-extension`, { action: "connect" })).status).toBe(200);
    await expect.poll(of, { timeout: 30_000 }).toEqual(["paused"]);
    expect((await api("PATCH", `/api/bots/${bot.id}`, { chrome: "off" })).status).toBe(200);
    expect((await botBindings(bot)).map((b) => b.state)).toEqual(["stopped", "stopped"]);
    expect((await api("PATCH", `/api/bots/${bot.id}`, { chrome: "on" })).status).toBe(200);
    const again = await runTurn(bot, "and the statements once more");
    expect(await of(), "the owner's Stop in Chrome was undone by Off then On after a restart").toEqual(["stopped"]);
    expect(again.servers.browser).toBeUndefined();
    // Control: the route is back after On and the restart: a new task of the bot gets the owner's browser on a fresh binding.
    const made = await api("POST", `/api/bots/${bot.id}/tasks`, { title: "After the restart" });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    const fresh = await runTurn({ ...bot, threadId: made.body.task.threadId as string }, "open my statements in my browser");
    expect(fresh.servers.browser?.env?.MURAGE_BROWSER_TRANSPORT).toBe("extension");
  } finally { for (const mark of ["chrome-stop", "chrome-stop-tab"]) rmSync(`${gate}.${mark}`, { force: true }); }
}, 300_000);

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

