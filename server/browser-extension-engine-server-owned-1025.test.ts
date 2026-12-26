// SPDX-License-Identifier: AGPL-3.0-or-later
// q1025-extopen (FINDING q1025-browserladder M2-D F1): Murage for Chrome's engine runs in the server process, which has no turn
// release door. Started with a turn child's release role, its first reply was refused (MEMORY_CONTEXT_REVOKED), so an open the owner
// had allowed failed as an uncoded route error (HTTP 500), the shared tab stayed blank, and the refusal sealed that role for every later
// engine in the same server. Real BrowserExtensionEngine and real startHeadlessEngine; only the engine binary is a small stdio MCP stand-in.
import { afterAll, describe, expect, it, vi } from "vitest";
import { wpongFlood, wpongRawPeer } from "./testing/wpong.ts";
import { privateTestDirectorySync } from "./testing/private-test-dir.ts";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = mkdtempSync(join(tmpdir(), "extopen-1025-"));
const engineScript = join(root, "engine.mjs");
vi.mock("./browser-engine.ts", async importOriginal => ({
  ...await importOriginal<typeof import("./browser-engine.ts")>(),
  settledBrowserEngineStatus: async () => ({ kind: "ready", binaryPath: process.execPath }),
  verifyAgentBrowserBinary: async () => {},
  agentBrowserIntegration: (input: { dataDir: string; session: string; attachCdpUrl?: string }) => ((globalThis as { wpongCdp?: string }).wpongCdp = input.attachCdpUrl, mkdirSync(join(input.dataDir, "sockets"), { recursive: true }), { command: process.execPath,
    args: [engineScript], env: { PATH: process.env.PATH ?? "", AGENT_BROWSER_SOCKET_DIR: join(input.dataDir, "sockets"), AGENT_BROWSER_SESSION: input.session,
      FIXTURE_CDP_URL: input.attachCdpUrl ?? "", FIXTURE_NAVIGATE: (globalThis as { extopenNavigate?: boolean }).extopenNavigate ? "1" : "" } }),
}));
import { BrowserExtensionEngine, extensionEngineTools } from "./browser-extension-engine.ts";
import type { ExtensionDocument } from "./browser-extension-executor.ts";
import { createBrowserExtensionService } from "./browser-extension-service.ts";
import type { BrowserExtensionCommand, BrowserExtensionHello, BrowserExtensionResponse } from "../shared/browser-extension-protocol.ts";

// The stand-in answers like the pinned engine's MCP server: initialize, the pinned tool list, and one result per tools/call.
writeFileSync(engineScript, `
const tools = ${JSON.stringify(extensionEngineTools().map(tool => ({ name: tool.name, description: "fixture", inputSchema: { type: "object" } })))};
let buffer = "", cdp, serial = 0; const waiting = new Map();
const send = (method, params, sessionId) => new Promise(resolve => { const id = ++serial; waiting.set(id, resolve); cdp.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) })); });
async function navigate(url) {
  if (!cdp) { cdp = new WebSocket(process.env.FIXTURE_CDP_URL); cdp.onmessage = event => { const m = JSON.parse(String(event.data)); waiting.get(m.id)?.(m); waiting.delete(m.id); };
    await new Promise((resolve, reject) => { cdp.onopen = resolve; cdp.onerror = reject; }); }
  const targets = await send("Target.getTargets", {});
  const attached = await send("Target.attachToTarget", { targetId: targets.result.targetInfos[0].targetId, flatten: true });
  const done = await send("Page.navigate", { url }, attached.result.sessionId);
  return done.error ? { isError: true, content: [{ type: "text", text: "navigate failed" }] } : { content: [{ type: "text", text: "opened " + url }] };
}
process.stdin.on("data", chunk => {
  buffer += chunk; let at;
  while ((at = buffer.indexOf("\\n")) >= 0) {
    const line = buffer.slice(0, at); buffer = buffer.slice(at + 1); if (!line.trim()) continue;
    const message = JSON.parse(line); if (message.id === undefined) continue;
    const reply = result => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }) + "\\n");
    if (message.method === "initialize") reply({ protocolVersion: "2024-11-05", capabilities: {}, serverInfo: { name: "fixture", version: "1" } });
    else if (message.method === "tools/list") reply({ tools });
    else if (message.params.name === "agent_browser_open" && process.env.FIXTURE_NAVIGATE === "1") navigate(message.params.arguments.url).then(reply);
    else if (message.params.name === "agent_browser_open") reply({ content: [{ type: "text", text: "opened " + message.params.arguments.url }] });
    else reply({ content: [{ type: "text", text: message.params.name + " ok" }] });
  }
});
`);
afterAll(() => rmSync(root, { recursive: true, force: true }));

let engines = 0;
function serverEngine() {
  const dataDir = join(root, `data-${++engines}`); mkdirSync(join(dataDir, "sockets"), { recursive: true });
  // The owner's shared tab, as the extension reports it: the blank bootstrap tab the bot opens a page in.
  const doc: ExtensionDocument = { profileId: "profile", tabId: 7, frameId: "main", navigationEpoch: 1, origin: "null", url: "about:blank" };
  return new BrowserExtensionEngine({ dataDir, realmId: "workspace", bindingId: `binding-${engines}`, authorize: () => true,
    beforeCommand: async () => {}, beforeDestination: async () => {},
    transport: { documents: async () => [{ ...doc }], selected: async () => ({ ...doc }), send: async () => ({}),
      newTab: async () => { throw Error("no new tab in this fixture"); }, closeTab: async () => {}, selectTab: async () => {} },
  } as unknown as ConstructorParameters<typeof BrowserExtensionEngine>[0]);
}
// A bounded wait: a reply that never arrives is an outcome the assertion names, never a test timeout.
const outcome = (engine: BrowserExtensionEngine, url: string) => Promise.race([
  engine.call("agent_browser_open", { url }).then(value => ({ value }), (error: unknown) => ({ error: (error as Error)?.message ?? String(error) })),
  new Promise(resolve => setTimeout(() => resolve({ error: "no reply in 10 s" }), 10_000)),
]);

describe("Murage for Chrome engine replies reach the server (q1025-extopen F1)", () => {
  it("W-EXTOPEN-1: the first open after the owner's Allow returns the engine's result, not a refusal", async () => {
    const engine = serverEngine();
    try {
      expect(await outcome(engine, "http://127.0.0.1:32781/page")).toEqual({ value: { content: [{ type: "text", text: "opened http://127.0.0.1:32781/page" }] } });
    } finally { await engine.close(); }
  }, 30_000);
  it("W-EXTOPEN-2: the next call, and a new engine in the same server, still get their replies", async () => {
    const first = serverEngine();
    try {
      await outcome(first, "http://127.0.0.1:32781/one");
      expect(await outcome(first, "http://127.0.0.1:32781/two")).toEqual({ value: { content: [{ type: "text", text: "opened http://127.0.0.1:32781/two" }] } });
    } finally { await first.close(); }
    const next = serverEngine();
    try {
      expect(await outcome(next, "http://127.0.0.1:45633/three")).toEqual({ value: { content: [{ type: "text", text: "opened http://127.0.0.1:45633/three" }] } });
    } finally { await next.close(); }
  }, 60_000);
});

// The call the server's /api/internal/unified-browser route makes for a Murage for Chrome turn (browser-extension-integration.ts dispatch ->
// service.dispatch), with the service's own engine factory: every other service test replaces createEngine, which is how this escaped.
describe("Murage for Chrome service: owner Allow, then open on the blank shared tab (q1025-extopen F1, M2-D)", () => {
  it("W-EXTOPEN-3: the open the owner allowed returns the engine's result", async () => {
    const { directory } = privateTestDirectorySync(join(root, "service-")); const asked: string[] = [];
    const tab = { tabId: 1, navigationEpoch: 1, origin: "null", url: "about:blank" };
    const runtimes = new Map<string, { generation: number; state: string; tabs: typeof tab[] }>();
    const broker = {
      profiles: (): BrowserExtensionHello[] => [{ version: 1, type: "hello", profileId: "profile", browser: "chromium", extensionVersion: "1.0",
        capabilities: ["scoped_cdp", "durable_stop", "explicit_share", "manual_pause", "engine_cdp_v1", "unexpected_input_pause", "ordered_requests_v1"] }],
      async request(_profile: string, command: BrowserExtensionCommand): Promise<BrowserExtensionResponse> {
        let runtime = runtimes.get(command.bindingId);
        if (!runtime) { runtime = { generation: 1, state: "active", tabs: [{ ...tab }] }; runtimes.set(command.bindingId, runtime); }
        const result = command.operation === "cdp" ? { result: {}, ...runtime.tabs[0] } : runtime;
        return { version: 1, type: "response", id: command.id, bindingId: command.bindingId, generation: command.generation, result: structuredClone(result) } as unknown as BrowserExtensionResponse;
      },
    };
    const service = await createBrowserExtensionService({ broker, workspaceId: "workspace", stateFile: join(directory, "state.json"),
      askSite: async (_context: unknown, origin: string) => { asked.push(origin); return "allow"; }, askAction: async () => true,
      collectFacts: async (_io: unknown, _t: unknown, operation: string) => ({ operation }) } as never);
    try {
      const binding = await service.ensureBinding({ botId: "bot", threadId: "thread", profileId: "profile" });
      const result = await Promise.race([service.dispatch(binding.bindingId, "agent_browser_open", { url: "http://127.0.0.1:32781/page" }, () => true)
        .then(value => JSON.stringify(value), (error: { code?: unknown; message?: unknown }) => `rejected ${String(error?.code ?? "")} ${String(error?.message ?? "")}`),
      new Promise<string>(resolve => setTimeout(() => resolve("no reply in 15 s"), 15_000))]);
      expect({ asked, result }).toEqual({ asked: ["http://127.0.0.1:32781"], result: expect.stringContaining("opened http://127.0.0.1:32781/page") });
    } finally { await service.close(); }
  }, 60_000);
});

// MAIN :16999 (1): the allowed open AND the site_denied that followed it. The broker answers as Murage for Chrome does: a command other
// than the bootstrap ones on a still-blank shared tab is refused site_denied (extensions/murage-browser/runtime.mjs checkedTab -> originOf),
// and Page.navigate moves the tab. The stand-in engine opens the page the way the pinned one does, over the facade's CDP socket.
describe("Murage for Chrome service: the call after the allowed open (q1025-extopen F1, M2-D site_denied)", () => {
  it("W-EXTOPEN-4: after the owner's Allow the shared tab is on the page and the next snapshot is not refused site_denied", async () => {
    (globalThis as { extopenNavigate?: boolean }).extopenNavigate = true;
    const { directory } = privateTestDirectorySync(join(root, "service-")); const asked: string[] = [];
    const runtimes = new Map<string, { generation: number; state: string; tabs: { tabId: number; navigationEpoch: number; origin: string; url: string }[] }>();
    // The extension's own bootstrap list, read from its source so this fixture cannot drift from it.
    const bootstrap = new Set(JSON.parse(`[${/const BOOTSTRAP_METHODS = new Set\(\[([^\]]*)\]\)/.exec(readFileSync(new URL("../extensions/murage-browser/runtime.mjs", import.meta.url), "utf8"))![1].replaceAll("'", '"')}]`) as string[]);
    let approvedOrigins: string[] = [];
    const broker = {
      profiles: (): BrowserExtensionHello[] => [{ version: 1, type: "hello", profileId: "profile", browser: "chromium", extensionVersion: "1.0",
        capabilities: ["scoped_cdp", "durable_stop", "explicit_share", "manual_pause", "engine_cdp_v1", "unexpected_input_pause", "ordered_requests_v1"] }],
      async request(_profile: string, command: BrowserExtensionCommand): Promise<BrowserExtensionResponse> {
        let runtime = runtimes.get(command.bindingId);
        if (!runtime) { runtime = { generation: 1, state: "active", tabs: [{ tabId: 1, navigationEpoch: 1, origin: "null", url: "about:blank" }] }; runtimes.set(command.bindingId, runtime); }
        const head = { version: 1, type: "response", id: command.id, bindingId: command.bindingId, generation: command.generation } as const;
        if (command.operation === "bind") approvedOrigins = [...((command.params as { approvedOrigins?: string[] }).approvedOrigins ?? [])];
        if (command.operation !== "cdp") return { ...head, result: structuredClone(runtime) } as unknown as BrowserExtensionResponse;
        const { method, params } = command.params as { method: string; params: Record<string, unknown> }; const tab = runtime.tabs[0];
        // runtime.mjs checkedTab: a blank tab takes only the bootstrap commands; any other tab must be on an origin the bind approved.
        if (tab.url === "about:blank" ? !bootstrap.has(method) : !approvedOrigins.includes(tab.origin)) return { ...head, error: { code: "site_denied", message: "site_denied" } } as unknown as BrowserExtensionResponse;
        if (method === "Page.navigate") { const url = new URL(String(params.url)); runtime.tabs[0] = { ...tab, url: url.href, origin: url.origin, navigationEpoch: tab.navigationEpoch + 1 }; return { ...head, result: { result: { frameId: "frame" }, ...tab } } as unknown as BrowserExtensionResponse; }
        const value = method === "Murage.getAllFrames" ? { frames: [{ frameId: 0, parentFrameId: -1 }] } : method === "Page.getFrameTree" ? { frameTree: { frame: { id: "frame", loaderId: "L" } } } : method === "Page.createIsolatedWorld" ? { executionContextId: 7 }
          : method === "DOM.getDocument" ? { root: { nodeType: 9, children: [] } } : method === "Runtime.evaluate" ? { result: { value: String(params.expression).includes("__murageGuard()") ? false : "page" } }
          : method === "Accessibility.getFullAXTree" ? { nodes: [] } : {};
        return { ...head, result: { result: value, ...tab } } as unknown as BrowserExtensionResponse;
      },
    };
    const service = await createBrowserExtensionService({ broker, workspaceId: "workspace", stateFile: join(directory, "state.json"),
      askSite: async (_context: unknown, origin: string) => { asked.push(origin); return "allow"; }, askAction: async () => true,
      collectFacts: async (_io: unknown, _t: unknown, operation: string) => ({ operation }) } as never);
    const settle = (call: Promise<unknown>) => Promise.race([call.then(value => JSON.stringify(value), (error: { code?: unknown; message?: unknown }) => `rejected ${String(error?.code ?? "")} ${String(error?.message ?? "")}`),
      new Promise<string>(resolve => setTimeout(() => resolve("no reply in 15 s"), 15_000))]);
    try {
      const binding = await service.ensureBinding({ botId: "bot", threadId: "thread", profileId: "profile" });
      await settle(service.dispatch(binding.bindingId, "agent_browser_open", { url: "http://127.0.0.1:45633/page" }, () => true));
      const snapshot = await settle(service.dispatch(binding.bindingId, "agent_browser_snapshot", {}, () => true));
      // Tip: the page the owner allowed is open in the shared tab, and the snapshot is that page's content (fence id normalized), nothing else.
      expect({ tab: runtimes.get(binding.bindingId)?.tabs[0].url, snapshot: snapshot.replace(/page-content id=[0-9a-f]+/g, "page-content id=X") }).toEqual({ tab: "http://127.0.0.1:45633/page",
        snapshot: JSON.stringify({ content: [{ type: "text", text: "<<page-content id=X origin=http://127.0.0.1:45633 kind=snapshot>>\nagent_browser_snapshot ok\n<<end page-content id=X>>" }] }) });
    } finally { (globalThis as { extopenNavigate?: boolean }).extopenNavigate = false; await service.close(); }
  }, 60_000);
});

it("W-PONG browser-extension-engine.ts:235 an engine relay peer that floods pings and never reads is dropped", async () => {
  const engine = serverEngine();
  try {
    await outcome(engine, "http://127.0.0.1:32781/page");   // the relay server is up (start() ran); the fixture engine does not take the CDP slot
    const url = (globalThis as { wpongCdp?: string }).wpongCdp; expect(url).toMatch(/^ws:\/\/127\.0\.0\.1:\d+\/devtools\/browser\/[0-9a-f]{64}$/);
    const r = await wpongFlood(await wpongRawPeer(url!));   // setup throws unless the real upgrade handler answered 101
    expect(r.closed, `peer kept after ${r.sent} unread pings`).toBe(true);   // W-PONG assertion
  } finally { await engine.close(); }
}, 60_000);
