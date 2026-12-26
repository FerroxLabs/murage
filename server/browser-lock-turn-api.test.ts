import { fixtureNativeShim } from "./testing/native-launch-fixture.ts";
// A bot whose built-in browser is protected keeps its browser tools and is
// told why they refuse. Drives the real server over HTTP with the isolated
// fake Claude CLI, the real unified-browser proxy (spawned from the mounted
// integration exactly as an engine spawns it) and a stubbed native relay whose
// "page is sensitive" answer this suite controls. Nothing launches Chrome.
//
// The failure this pins: once a profile was protected, tools/list was refused
// too, the proxy turned the refusal into a result with no tools in it, and the
// engine connected a browser server with zero tools while the prompt still
// said the bot had a browser. Bots then reached for other browsers.
//
// HEADLESS ONLY; the fixture's port is pinned clear of the owner's live app.
import { createInterface } from "node:readline";
import { spawnBoundProxy } from "./testing/bound-proxy-fixture.ts";
import { withTurnSecrets } from "./testing/fixture-dump.ts";
import { waitForExit } from "./testing/cleanup.ts";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import type { EngineClient } from "./drivers/headless-browser-proxy.ts";
import { UNIFIED_BROWSER_SYSTEM_PROMPT } from "./browser-engine.ts";
import { CLAUDE_TOOL_SURFACE, renderMurageTools } from "./murage-tool-surface.ts";

const instrumentation = `
import { registerHooks } from 'node:module';
const fs = await import('node:fs');
const path = await import('node:path');
const dataDir = fs.realpathSync(process.env.MURAGE_DATA_DIR);
const binary = path.join(dataDir, 'fake-agent-browser');
fs.writeFileSync(binary, '#!/bin/sh\\nexit 0\\n', { mode: 0o755 });
process.env.MURAGE_AGENT_BROWSER_PATH = binary;
const sensitive = path.join(dataDir, 'page-is-sensitive');
const everyTab = path.join(dataDir, 'every-tab-is-sensitive');
const reached = path.join(dataDir, 'reached.log');
const uploads = path.join(dataDir, 'uploads.log');
const engineDown = path.join(dataDir, 'engine-is-down');
const file = path.join(dataDir, 'config.json');
const cfg = JSON.parse(fs.readFileSync(file, 'utf8'));
cfg.features = { browser: true };
fs.writeFileSync(file, JSON.stringify(cfg));
process.env.FAKE_CLAUDE_DUMP_EACH_TURN = '1';
registerHooks({ load(url, context, nextLoad) {
  if (url.endsWith('/browser-native-relay.ts')) return { format: 'module', shortCircuit: true, source: \`
    import { existsSync, appendFileSync } from 'node:fs';
    // Tabs: the engine acts on its active tab. "page-is-sensitive" protects the first tab only; "every-tab-is-sensitive" every tab.
    // reached.log records each tool call and the tab it reached.
    const tabs = ['fixture-tab-1']; let active = 'fixture-tab-1';
    export function createNativeBrowser() { return {
      request: async (method, call) => {
        if (method === 'tools/list' && existsSync(\${JSON.stringify(engineDown)})) throw new Error('Headless browser request refused or unavailable; the turn may have ended or control changed.');
        if (method === 'tools/list') return { tools: [{ name: 'agent_browser_snapshot', inputSchema: { type: 'object', properties: {} } }, { name: 'agent_browser_open', inputSchema: { type: 'object', properties: {} } }] };
        if (call?.name === 'agent_browser_tab_new') { active = 'fixture-tab-' + (tabs.length + 1); tabs.push(active); }
        appendFileSync(\${JSON.stringify(reached)}, call?.name + '@' + active + String.fromCharCode(10));
        return { content: [{ type: 'text', text: 'fixture page' }] };
      },
      pages: async () => tabs.map(id => ({ id, url: 'about:blank' })),
      protected: async (_armed, skip) => existsSync(\${JSON.stringify(everyTab)}) || (existsSync(\${JSON.stringify(sensitive)}) && !skip?.has('fixture-tab-1')),
      upload: async (request) => { appendFileSync(\${JSON.stringify(uploads)}, JSON.stringify({ site: request.site, files: request.files.map(file => [file.name, file.bytes.toString()]) }) + String.fromCharCode(10)); return { content: [{ type: 'text', text: 'attached' }] }; },
      resetStream() {}, input() {}, command: async () => '',
      connect: async () => 'fixture-stream', close: async () => {},
    }; }
  \` };
  if (url.endsWith('/browser-engine.ts')) {
    // 0b8e3d7232 refuses real browser engines in containers. This suite uses
    // only the fake executable and native relay, so supply their launch spec.
    const source = fs.readFileSync(new URL(url), 'utf8').replace('export function agentBrowserIntegration(', 'function unusedRealAgentBrowserIntegration(')
      + String.fromCharCode(10) + 'export function agentBrowserIntegration(input) { return { command: input.binaryPath, args: [], env: { HOME: input.dataDir, AGENT_BROWSER_SESSION: input.session, AGENT_BROWSER_SOCKET_DIR: input.dataDir } }; }';
    const start = source.indexOf('export async function verifyAgentBrowserBinary(');
    const end = source.indexOf('export async function ensureChrome(', start);
    if (start < 0 || end < 0) throw new Error('Browser version fixture anchor changed');
    return { format: 'module-typescript', shortCircuit: true, source: source.slice(0, start)
      + 'export async function verifyAgentBrowserBinary() {}' + String.fromCharCode(10) + source.slice(end) };
  }
  return nextLoad(url, context);
} });
`;

let fixture: VerificationServer;
let headers: Record<string, string> = {};
let model: string;
const api = async (method: string, path: string, body?: unknown) => {
  const response = await fetch(fixture.info.url + path, {
    method, headers: { ...headers, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: response.status, body: (await response.json()) as any };
};
const dump = () => { try { return withTurnSecrets(JSON.parse(readFileSync(fixture.fixtureDumpPath, "utf8"))); } catch { return null; } };
const sensitiveFlag = () => join(fixture.info.dataDir, "page-is-sensitive");
const everyTabFlag = () => join(fixture.info.dataDir, "every-tab-is-sensitive");
const reachedTabs = () => { try { return readFileSync(join(fixture.info.dataDir, "reached.log"), "utf8").trim().split("\n").filter(Boolean); } catch { return []; } };
const lockNotes = async (bot: any) => (await api("GET", `/api/threads/${bot.threadId}/messages?limit=200`)).body.messages.filter((message: any) => message.tool?.name?.startsWith("browser unavailable: browser-cause:builtin_page_locked:0|"));
const engineDownFlag = () => join(fixture.info.dataDir, "engine-is-down");
/** Start a turn that holds its browser authority until it is interrupted. */
const holdTurn = async (bot: any, label: string) => {
  rmSync(fixture.fixtureDumpPath, { force: true });
  expect((await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: `__fixture_hold_authority__ ${label}` })).status).toBe(202);
  await expect.poll(() => JSON.stringify(dump()?.prompt ?? ""), { timeout: 20_000 }).toContain(label);
  return dump();
};
const stopTurn = async (bot: any) => {
  await api("POST", `/api/bots/${bot.id}/interrupt`, { threadId: bot.threadId });
  await expect.poll(async () => (await api("GET", "/api/bots?messages=0")).body.bots.find((b: any) => b.id === bot.id).tasks.find((t: any) => t.threadId === bot.threadId)?.busy, { timeout: 20_000 }).toBe(false);
};
const openBrowser = async (captured: any): Promise<EngineClient> => {
  const mounted = captured?.mcpConfig?.mcpServers?.browser;
  expect(mounted, "the built-in browser should be mounted").toBeTruthy();
  // The wire contains a shim; exercise its admitted browser endpoint with a
  // separate fixture-owned supervisor, retaining the live turn's HTTP token.
// MAIN RULING INT-CONFLICT-DEFAULT c542c40722 / eb01447e7d: exact metered prefix, native shim and browser args; no arbitrary wrapper exemption.
  expect(fixtureNativeShim(captured.wireMcpConfig.mcpServers.browser, 'browser')).toContain('cli-mount-shim');
  const child = await spawnBoundProxy('unifiedBrowser', mounted.command, mounted.args ?? [], {
    env: { ...process.env, ...mounted.env }, stdio: ['pipe', 'pipe', 'pipe'],
  });
  let transportStderr = ''; child.stderr.on('data', data => { transportStderr += data; });
  let serial = 0;
  const pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void; timer: NodeJS.Timeout }>();
  const fail = () => {
    for (const item of pending.values()) { clearTimeout(item.timer); item.reject(new Error('Fixture browser transport closed: ' + transportStderr.slice(-4000))); }
    pending.clear();
  };
  const lines = createInterface({ input: child.stdout });
  lines.on('line', line => {
    const frame = JSON.parse(line), item = pending.get(frame.id);
    if (!item) return;
    pending.delete(frame.id); clearTimeout(item.timer);
    if (frame.error) item.reject(new Error(frame.error.message)); else item.resolve(frame.result);
  });
  child.on('error', fail); child.once('exit', fail);
  const client: EngineClient = {
    request: (method, params = {}) => new Promise((resolve, reject) => {
      const id = ++serial;
      const timer = setTimeout(() => { pending.delete(id); reject(new Error('Fixture browser request timed out')); }, 15000);
      pending.set(id, { resolve, reject, timer });
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    }),
    close: async () => { fail(); lines.close(); child.stdin.end(); child.kill(); await waitForExit(child); },
  };
  await client.request("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "browser-lock-test", version: "1" } });
  return client;
};

beforeAll(async () => {
  fixture = await launchVerificationServer({}, undefined, { instrumentationSource: instrumentation, portRange: { from: 18_799, span: 1 } });
  const proof = await api("GET", "/api/desktop-secret");
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.body.secret };
  model = (await api("GET", "/api/instances")).body.instances.find((engine: any) => engine.instanceId === "verification").models.options[0].id;
}, 60_000);
afterAll(async () => { await fixture?.close(); });

it("runs on the fixture's own port and data dir, never the owner's live app", () => {
  expect(fixture.info.url).toBe("http://127.0.0.1:18799");
  expect(fixture.info.dataDir).not.toContain(".murage");
});

it("keeps the browser's tools listed once its page is protected, and every refusal says why", async () => {
  const created = await api("POST", "/api/bots", { name: "Protected page fixture", modelSelection: { instanceId: "verification", model } });
  expect(created.status).toBe(201);
  const bot = created.body.bot;
  expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", composio: false })).status).toBe(200);
  let client: EngineClient | undefined;
  try {
    const first = await holdTurn(bot, "before-the-lock");
    // Unlocked: the prompt is the plain browser prompt and says nothing of a lock.
    // As the fake Claude CLI got it: its tools named the way Claude calls them.
    expect(first.systemPrompt).toContain(renderMurageTools(UNIFIED_BROWSER_SYSTEM_PROMPT, CLAUDE_TOOL_SURFACE, { browser: "browser" }));
    expect(first.systemPrompt).not.toContain("is locked");
    client = await openBrowser(first);
    expect(((await client.request("tools/list", {})) as any).tools).toHaveLength(3); // the engine's two and Murage's own agent_browser_upload

    writeFileSync(sensitiveFlag(), "1");
    const refused = await client.request("tools/call", { name: "agent_browser_snapshot", arguments: {} }) as any;
    expect(refused.isError).toBe(true);
    expect(refused.content[0].text).toContain("password, one-time-code or payment field, an embedded frame");
    expect(refused.content[0].text).toContain("Do not switch to another browser");
    // The lock does not empty the tool list (the next turn's fresh connection is checked below).
    expect(((await client.request("tools/list", {})) as any).tools?.length ?? 0).toBe(3);
    await client.close(); client = undefined;
    await stopTurn(bot);

    // Sean 1.0.20 ruling (replaces d9d9f8e08f's refused admission, which sent the owner a "Reopen blank page" notice every
    // turn): the owner is never asked to hand a browser back. The next turn leaves the protected tab untouched, gives the bot a
    // new blank tab of its own, silently, and mounts the browser as usual.
    const second = await holdTurn(bot, "after-the-lock");
    expect(second.mcpConfig?.mcpServers?.browser, "the bot keeps its browser").toBeTruthy();
    expect(second.systemPrompt).not.toContain("browser-cause:builtin_page_locked");
    expect(second.systemPrompt).not.toContain("is locked");
    expect(await lockNotes(bot)).toHaveLength(0);
    expect((await api("GET", `/api/threads/${bot.threadId}/messages?limit=200`)).body.messages.filter((message: any) => message.tool?.name?.startsWith("error:"))).toHaveLength(0);
    client = await openBrowser(second);
    expect(((await client.request("tools/call", { name: "agent_browser_snapshot", arguments: {} })) as any).content[0].text).toBe("fixture page");
    // Privacy: nothing ever reached the protected tab; the bot works in its new one.
    expect(reachedTabs()).toEqual(["agent_browser_tab_new@fixture-tab-2", "agent_browser_snapshot@fixture-tab-2"]);
    await client.close(); client = undefined;
    await stopTurn(bot);

    // No tab can be opened at all (every tab is protected): the chat says so once, not every turn.
    writeFileSync(everyTabFlag(), "1");
    const lockedAgain = await holdTurn(bot, "every-tab-locked");
    client = await openBrowser(lockedAgain);
    expect(((await client.request("tools/call", { name: "agent_browser_snapshot", arguments: {} })) as any).isError).toBe(true);
    await client.close(); client = undefined;
    await stopTurn(bot);
    for (const label of ["no-tab-1", "no-tab-2"]) {
      const turn = await holdTurn(bot, label);
      expect(turn.mcpConfig?.mcpServers?.browser).toBeUndefined();
      await stopTurn(bot);
    }
    expect(await lockNotes(bot)).toHaveLength(1);
    rmSync(everyTabFlag(), { force: true });

    // The authenticated owner explicitly reopens a blank page, then returns
    // control. Clearing a fixture detector alone must not erase the lock.
    rmSync(sensitiveFlag(), { force: true });
    const current = (await api("GET", `/api/bots/${bot.id}/browser`)).body;
    const taken = await api("POST", `/api/bots/${bot.id}/browser`, { action: "take", expectedRevision: current.selectionRevision, expectedKey: current.sessionKey });
    expect(taken.status).toBe(200);
    const reopened = await api("POST", `/api/bots/${bot.id}/browser`, { action: "reopen", generation: taken.body.generation, expectedRevision: taken.body.selectionRevision, expectedKey: taken.body.sessionKey });
    expect(reopened.status).toBe(200);
    expect(reopened.body.protectedDocument).toBe(false);
    expect((await api("POST", `/api/bots/${bot.id}/browser`, { action: "release", generation: reopened.body.generation, expectedRevision: reopened.body.selectionRevision, expectedKey: reopened.body.sessionKey })).status).toBe(200);
    const third = await holdTurn(bot, "after-leaving");
    client = await openBrowser(third);
    expect(((await client.request("tools/list", {})) as any).tools).toHaveLength(3); // the engine's two and Murage's own agent_browser_upload
    expect(((await client.request("tools/call", { name: "agent_browser_snapshot", arguments: {} })) as any).content[0].text).toBe("fixture page");
    expect(third.systemPrompt).not.toContain("Your browser is locked:");
  } finally {
    await client?.close();
    if (existsSync(sensitiveFlag())) rmSync(sensitiveFlag());
    rmSync(everyTabFlag(), { force: true });
    await api("POST", `/api/bots/${bot.id}/interrupt`, { threadId: bot.threadId }).catch(() => undefined);
  }
}, 120_000);

// MACMOUNTS-1020 (Mac 12:33Z): an engine that could not list its tools threw an uncoded error, the route answered
// an uncoded 500, and the proxy sealed the whole turn ~1 s after dispatch with nothing in the server log.
it("MACMOUNTS-ROUTE: an engine that cannot list its tools is answered browser_not_running, and the turn keeps its proxy", async () => {
  const created = await api("POST", "/api/bots", { name: "Engine down fixture", modelSelection: { instanceId: "verification", model } });
  expect(created.status).toBe(201);
  const bot = created.body.bot;
  expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", composio: false })).status).toBe(200);
  let client: EngineClient | undefined;
  try {
    const turn = await holdTurn(bot, "engine-down");
    writeFileSync(engineDownFlag(), "1");
    client = await openBrowser(turn);
    await expect(client.request("tools/list", {})).rejects.toThrow("Murage's browser is not running right now");
    // Not sealed: the same connection answers once the engine is back.
    rmSync(engineDownFlag(), { force: true });
    expect(((await client.request("tools/list", {})) as any).tools).toHaveLength(3); // the engine's two and Murage's own agent_browser_upload
  } finally {
    await client?.close();
    rmSync(engineDownFlag(), { force: true });
    await api("POST", `/api/bots/${bot.id}/interrupt`, { threadId: bot.threadId }).catch(() => undefined);
  }
}, 120_000);

// BROWSERUPLOAD: the owner's turn attaches files from the bot's own folder through the real proxy and route; nothing else of Murage's leaves.
it("a bot's upload carries files from its own folder, and never Murage's data or another bot's folder", async () => {
  const bots = [];
  for (const name of ["Upload fixture", "Neighbour fixture"]) {
    const created = await api("POST", "/api/bots", { name, modelSelection: { instanceId: "verification", model } });
    expect(created.status).toBe(201);
    bots.push(created.body.bot);
  }
  const [bot, neighbour] = bots;
  expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", composio: false })).status).toBe(200);
  const desk = join(fixture.info.dataDir, "workspaces", bot.id), next = join(fixture.info.dataDir, "workspaces", neighbour.id);
  for (const folder of [desk, next]) mkdirSync(folder, { recursive: true });
  writeFileSync(join(desk, "cv.pdf"), "cv"); writeFileSync(join(desk, "letter.pdf"), "letter"); writeFileSync(join(next, "notes.pdf"), "notes");
  const sent = () => { try { return readFileSync(join(fixture.info.dataDir, "uploads.log"), "utf8").trim().split("\n").map(line => JSON.parse(line)); } catch { return []; } };
  let client: EngineClient | undefined;
  try {
    const turn = await holdTurn(bot, "upload-turn");
    expect(turn.systemPrompt).toContain("Never use the system file picker");
    client = await openBrowser(turn);
    const upload = async (...files: string[]) => (await client!.request("tools/call", { name: "agent_browser_upload", arguments: { files, site: "jobs.example.com" } })) as any;
    expect((await upload(join(desk, "cv.pdf"), join(desk, "letter.pdf"))).content[0].text).toBe("attached");
    expect(sent()).toEqual([{ site: "jobs.example.com", files: [["cv.pdf", "cv"], ["letter.pdf", "letter"]] }]);
    for (const path of [join(fixture.info.dataDir, "config.json"), join(next, "notes.pdf")]) {
      const refused = await upload(path);
      expect(refused.isError).toBe(true);
      expect(refused.content[0].text).toContain("belongs to Murage itself");
    }
    expect(sent()).toHaveLength(1);
  } finally {
    await client?.close();
    await api("POST", `/api/bots/${bot.id}/interrupt`, { threadId: bot.threadId }).catch(() => undefined);
  }
}, 120_000);
