// SPDX-License-Identifier: AGPL-3.0-or-later
// BrowserExtensionIntegration.bind against the REAL service with a fake broker,
// so offline, paused and stopped behave as they do in the app.
import { afterEach, describe, expect, it, vi } from "vitest";
import path from "node:path";
import { BrowserExtensionIntegration } from "./browser-extension-integration.ts";
import { createBrowserExtensionService } from "./browser-extension-service.ts";
import { extensionBrowserUnavailablePrompt } from "./browser-extension-prompt.ts";
import type { BotRecord } from "./store.ts";
import type { BrowserExtensionCommand, BrowserExtensionHello, BrowserExtensionResponse, ExtensionJson } from "../shared/browser-extension-protocol.ts";
import { privateTestDirectory } from "./testing/private-test-dir.ts";
import { removeTempDir, removeTempDirSync } from "./testing/cleanup.ts";

import { DEFAULT_CHECKER_MODELS } from "./browser-action-checker-connection.ts";
import { resetFluxKeyModelsForTests, setFluxKeyCatalog } from "./flux-key-models.ts";
const brokerSlot = vi.hoisted(() => ({ value: undefined as unknown }));
vi.mock("./browser-extension-broker.ts", () => ({ startBrowserExtensionBroker: async () => brokerSlot.value }));
vi.mock("./flux-config.ts", async importOriginal => ({
  ...await importOriginal<typeof import("./flux-config.ts")>(), fluxKey: () => "synthetic-consent-key",
}));
vi.mock("./flux-start-gate.ts", async importOriginal => ({
  ...await importOriginal<typeof import("./flux-start-gate.ts")>(), authorizeFluxDispatch: async () => {},
}));
const consentIntegrations: { close(): Promise<void> }[] = [];
const cleanup: string[] = [];
afterEach(async () => {
  for (const integration of consentIntegrations.splice(0)) await integration.close();
  for (const directory of cleanup.splice(0)) await removeTempDir(directory);
  resetFluxKeyModelsForTests(); vi.unstubAllGlobals(); vi.restoreAllMocks();
});
type Tab = { tabId: number; navigationEpoch: number; origin: string; url: string };
async function fixture(profileIds: string[], browser: BrowserExtensionHello["browser"] = "chromium") {
  const { root: directoryRoot, directory } = await privateTestDirectory(path.resolve(".integration-")); cleanup.push(directoryRoot);
  let profiles = profileIds; let connected = true; let nextTab = 1;
  const bindings = new Map<string, { generation: number; state: string; tabs: Tab[] }>();
  const hello = (profileId: string): BrowserExtensionHello => ({ version: 1, type: "hello", profileId, browser, extensionVersion: "1.0", capabilities: ["scoped_cdp", "durable_stop", "explicit_share", "manual_pause", "engine_cdp_v1", "unexpected_input_pause", "ordered_requests_v1"] });
  const broker = {
    drop: () => false,
    profiles: () => connected ? profiles.map(hello) : [],
    async request(_profile: string, command: BrowserExtensionCommand): Promise<BrowserExtensionResponse> {
      if (!connected) throw Object.assign(Error("host_offline"), { code: "host_offline" });
      let b = bindings.get(command.bindingId);
      if (!b) { b = { generation: 1, state: "active", tabs: [{ tabId: nextTab++, navigationEpoch: 1, origin: "https://fixture.test", url: "https://fixture.test/" }] }; bindings.set(command.bindingId, b); }
      if (command.operation === "stop" || command.operation === "pause") { b.generation++; b.state = command.operation === "stop" ? "stopped" : "paused"; }
      return { version: 1, type: "response", id: command.id, bindingId: command.bindingId, generation: command.generation, result: structuredClone(b) };
    },
  };
  const service = await createBrowserExtensionService({ collectFacts: async (_io: unknown, _t: unknown, operation: string) => ({ operation, visibility: { box: { x: 1, y: 1, width: 50, height: 20 }, inViewport: true, opacity: 1, visibility: 'visible', ariaHidden: false, coveredBy: null } }) as never, broker, workspaceId: "workspace", stateFile: path.join(directory, "state.json"), askSite: async () => "allow" });
  const value = new BrowserExtensionIntegration({ dataDir: "/unused", socketDir: "/unused", workspaceId: "workspace", approvalBus: { store: { bots: [], groups: [], messagesFor: () => [] } } as never, bot: () => undefined, protectedOrigins: [] });
  value.start = async () => service as never;
  return { value, service, bindings, offline: () => { connected = false; }, setProfiles: (next: string[]) => { profiles = next; } };
}
const bot = (fields: Partial<BotRecord> = {}) => ({ id: "bot", useMyChrome: true, browserTransport: "extension", ...fields }) as BotRecord;
const PLAIN = /^[A-Z][^_]*\.$/;

describe("which browser profile a bot uses", () => {
  it("a sole \"chromium\" profile (Chrome, Edge or Brave) waits for the owner to choose it", async () => {
    const f = await fixture(["profile_a"]);
    await expect(f.value.bind(bot(), "thread")).rejects.toThrow("Choose the browser profile");
    await expect(f.value.bind(bot({ browserExtensionProfileId: "profile_a" }), "thread")).resolves.toMatchObject({ profileId: "profile_a" });
  });
  // Flipped (ASTRA q1026-browser-ui 41a74205ab H1, LEDGER B06 "Install, then Authorize connection"): the turn used to take the lone Chrome
  // profile without the owner authorizing it; now it waits for Authorize like any unchosen profile.
  it("UI-S1 the only connected Google Chrome profile is never used for a turn before the owner authorizes it", async () => {
    const f = await fixture(["profile_a"], "chrome");
    const record = bot();
    await expect(f.value.bind(record, "thread")).rejects.toMatchObject({ code: "browser_extension_setup_required" });
    expect(record.browserExtensionProfileId).toBeUndefined();
    await expect(f.value.bind(bot({ browserExtensionProfileId: "profile_a" }), "thread")).resolves.toMatchObject({ profileId: "profile_a" });
    // A second profile later: the owner chooses, nothing was pinned implicitly.
    f.setProfiles(["profile_a", "profile_b"]);
    await expect(f.value.bind(bot(), "thread")).rejects.toThrow("Choose the browser profile");
  });
  it("a remembered profile is used even when another profile connects", async () => {
    const f = await fixture(["profile_b", "profile_a"]);
    await expect(f.value.bind(bot({ browserExtensionProfileId: "profile_a" }), "thread")).resolves.toMatchObject({ profileId: "profile_a" });
  });
});
describe("browser tools only when the owner's browser is ready for this bot", () => {
  it("an active binding binds", async () => {
    const f = await fixture(["profile_a"]);
    await expect(f.value.bind(bot({ browserExtensionProfileId: "profile_a" }), "thread")).resolves.toMatchObject({ profileId: "profile_a" });
  });
  it("browser closed: a plain sentence, never a raw code, in the hint", async () => {
    const f = await fixture(["profile_a"]);
    await f.value.bind(bot({ browserExtensionProfileId: "profile_a" }), "thread");
    f.offline();
    const error = await f.value.bind(bot({ browserExtensionProfileId: "profile_a" }), "thread").catch(e => e);
    expect(error).toMatchObject({ code: "host_offline" });
    expect(error.message).toMatch(PLAIN); expect(error.message).toMatch(/not connected/);
    expect(extensionBrowserUnavailablePrompt(error.message)).not.toContain("host_offline");
  });
  it("owner paused, then browsed in the shared tab: the paused sentence, and Stop still works", async () => {
    const f = await fixture(["profile_a"]);
    const first = await f.value.bind(bot({ browserExtensionProfileId: "profile_a" }), "thread");
    await f.service.pause(first.bindingId);
    const runtime = f.bindings.get(first.bindingId)!; runtime.tabs[0].navigationEpoch++; runtime.tabs[0].origin = ""; runtime.tabs[0].url = "";
    const error = await f.value.bind(bot({ browserExtensionProfileId: "profile_a" }), "thread").catch(e => e);
    expect(error).toMatchObject({ code: "paused" });
    expect(error.message).toMatch(/paused/); expect(error.message).not.toMatch(/Invalid URL/);
    await expect(f.service.stop(first.bindingId)).resolves.toBeUndefined();
    const stopped = await f.value.bind(bot({ browserExtensionProfileId: "profile_a" }), "thread").catch(e => e);
    expect(stopped.message).toMatch(/stopped/);
  });
  it("any other failure becomes one fixed sentence", async () => {
    const f = await fixture(["profile_a"]);
    f.value.start = async () => ({ status: () => ({ profiles: [{ profileId: "profile_a", browser: "chromium" }], bindings: [] }), ensureBinding: async () => { throw Object.assign(Error("something_odd at /private/tmp/x"), { code: "something_odd" }); } }) as never;
    const error = await f.value.bind(bot({ browserExtensionProfileId: "profile_a" }), "thread").catch(e => e);
    expect(error).toMatchObject({ code: "browser_extension_not_ready" });
    expect(error.message).toMatch(PLAIN); expect(error.message).not.toMatch(/something_odd|\/private/);
  });
  it("c: an older extension (missing capabilities) or an older app is refused with a plain update sentence", async () => {
    for (const [code, pattern] of [["incompatible_capabilities", /Update Murage for Chrome/], ["update_murage", /Update Murage on this computer/]] as const) {
      const f = await fixture(["profile_a"]);
      f.value.start = async () => ({ status: () => ({ profiles: [{ profileId: "profile_a", browser: "chromium" }], bindings: [] }), ensureBinding: async () => { throw Object.assign(Error(`${code} at /private/tmp/x`), { code }); } }) as never;
      const error = await f.value.bind(bot({ browserExtensionProfileId: "profile_a" }), "thread").catch(e => e);
      expect(error).toMatchObject({ code });
      expect(error.message).toMatch(PLAIN); expect(error.message).toMatch(pattern); expect(error.message).not.toMatch(/_|\/private|—/);
    }
  });
  it("d: an uncertain pause tells the bot plainly and does not claim a hand-off", async () => {
    const f = await fixture(["profile_a"]);
    f.value.start = async () => ({ status: () => ({ profiles: [{ profileId: "profile_a", browser: "chromium" }], bindings: [{ bindingId: "b", state: "paused", pausedReason: "uncertain" }] }), ensureBinding: async () => ({ bindingId: "b" }) }) as never;
    const error = await f.value.bind(bot({ browserExtensionProfileId: "profile_a" }), "thread").catch(e => e);
    expect(error.message).toMatch(/may not have finished/); expect(error.message).not.toMatch(/^YOUR TURN/);
  });
  // W3 (DESIGN-JOURNEY-1024 section 6): FLIPPED. The hint used to offer request_browser_connection + "end your turn" when the
  // agents server was mounted, else "send the task again"; both were a setup ask inside a job. It now offers neither.
  it("the hint is plain text for every engine and never asks for setup inside the job", () => {
    const text = extensionBrowserUnavailablePrompt("Browser control is paused.");
    expect(text).toContain("Murage for Chrome");
    expect(text).toContain("Browser control is paused.");
    // SCREENWEB-1027: the screen takes over a browser that is not ready, so the text never says the bot cannot browse.
    expect(text).toContain("If you have computer tools, do the web steps with them in a browser window");
    expect(text).not.toMatch(/can browse now/u);
    expect(text).not.toContain("request_browser_connection");
    expect(text).not.toMatch(/end your turn|send the task again/i);
    expect(text).not.toMatch(/—|\bsafe|\bunsafe|safety/i); expect(text.length).toBeLessThan(700);
  });
});

describe("Windows Connect (W1): the helper alone creates the private folder", () => {
  it("does not pre-create the folder on Windows, and does on the other platforms", async () => {
    const { prepareStateDirectory } = await import("./browser-extension-integration.ts");
    const fs = await import("node:fs"); const os = await import("node:os"); const path = await import("node:path");
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "bei-"));
    try {
      const windows = path.join(root, "win"), other = path.join(root, "other");
      prepareStateDirectory(windows, "win32"); expect(fs.existsSync(windows)).toBe(false);
      prepareStateDirectory(other, "linux"); expect(fs.statSync(other).isDirectory()).toBe(true);
      prepareStateDirectory(path.join(root, "mac"), "darwin"); expect(fs.existsSync(path.join(root, "mac"))).toBe(true);
    } finally { removeTempDirSync(root); }
  });
});

describe("Vultr live bug 5: a server restart pauses a task, it does not stop it for good", () => {
  it("close pauses an active task so the owner can Resume, and leaves a stopped one stopped", async () => {
    const f = await fixture(["profile_a"]); (f.value as any).service = f.service;
    const active = await f.service.ensureBinding({ botId: "bot_a", threadId: "t1", profileId: "profile_a" });
    const stopped = await f.service.ensureBinding({ botId: "bot_b", threadId: "t2", profileId: "profile_a" }); await f.service.stop(stopped.bindingId);
    await f.value.close();
    const states = Object.fromEntries(f.service.status().bindings.map(b => [b.bindingId, b.state]));
    expect(states[active.bindingId]).toBe("paused"); expect(states[stopped.bindingId]).toBe("stopped");
  });
  it("a failed event reconcile for an already stopped task does not call stop again", async () => {
    const f = await fixture(["profile_a"]);
    const b = await f.service.ensureBinding({ botId: "bot_a", threadId: "t1", profileId: "profile_a" }); await f.service.stop(b.bindingId);
    const stop = vi.spyOn(f.service, "stop");
    await (f.value as any).failClosed(b.bindingId, "stopped");
    expect(stop).not.toHaveBeenCalled();
  });
});

describe("T20 owner actions: the phone and the side panel may only tighten", () => {
  it("raising a site needs the desktop; lowering, End task and Revoke work from anywhere and cancel waiting cards first", async () => {
    const f = await fixture(["profile_a"]);
    (f.value as unknown as { service: unknown }).service = f.service;
    const binding = await f.value.bind(bot({ browserExtensionProfileId: "profile_a" }), "thread");
    const id = binding.bindingId; const origin = "https://fixture.test";
    const cancelled = vi.spyOn(f.value.approvals, "cancelBinding");
    await expect(f.value.ownerAction(id, "site", { origin, access: "allow", surface: "phone" })).rejects.toMatchObject({ status: 403 });
    await expect(f.value.ownerAction(id, "site", { origin, access: "allow", surface: "panel" })).rejects.toMatchObject({ status: 403 });
    await expect(f.value.ownerAction(id, "site", { origin, access: "allow" })).rejects.toMatchObject({ status: 403 });
    expect(f.value.status().bindings[0].sites[origin]).toBeUndefined();
    await f.value.ownerAction(id, "site", { origin, access: "allow", surface: "desktop" });
    expect(f.value.status().bindings[0].sites[origin]).toBe("allow");
    cancelled.mockClear();
    await f.value.ownerAction(id, "revoke", { origin, surface: "phone" });
    expect(cancelled).toHaveBeenCalledWith(id);
    expect(f.value.status().bindings[0].sites[origin]).toBe("ask");
    cancelled.mockClear();
    await f.value.ownerAction(id, "site", { origin, access: "never", surface: "phone" });
    expect(cancelled).toHaveBeenCalledWith(id);
    cancelled.mockClear();
    await f.value.ownerAction(id, "end", { surface: "panel" });
    expect(cancelled).toHaveBeenCalledWith(id);
  });
  it("M2: the phone and the side panel cannot lift a Never to Ask", async () => {
    const f = await fixture(["profile_a"]);
    (f.value as unknown as { service: unknown }).service = f.service;
    const binding = await f.value.bind(bot({ browserExtensionProfileId: "profile_a" }), "thread");
    const id = binding.bindingId; const origin = "https://fixture.test";
    await f.value.ownerAction(id, "site", { origin, access: "never", surface: "phone" });
    expect(f.value.status().bindings[0].sites[origin]).toBe("never");
    for (const surface of ["phone", "panel", undefined] as const) {
      await expect(f.value.ownerAction(id, "site", { origin, access: "ask", ...(surface ? { surface } : {}) })).rejects.toMatchObject({ status: 403 });
      expect(f.value.status().bindings[0].sites[origin]).toBe("never");
    }
    await f.value.ownerAction(id, "site", { origin, access: "ask", surface: "desktop" });
    expect(f.value.status().bindings[0].sites[origin]).toBe("ask");
  });
});

// D7: "Browser helper setup needs repair" is true only until the browser connects. It must not outlive a successful connect.
describe("a leftover setup problem goes away once the browser connects", () => {
  const stale = (value: unknown) => { const target = value as { registrationProblem: string; registrationCode: string }; target.registrationProblem = "Browser helper setup needs repair. No existing registration was adopted."; target.registrationCode = "registration_repair_required"; };
  it("keeps the problem while nothing is connected", async () => {
    const f = await fixture([]);
    (f.value as unknown as { service: unknown }).service = f.service; stale(f.value);
    expect(f.value.setupProblem()).toContain("needs repair");
    expect(f.value.setupProblemKind()).toBe("repair");
  });
  it("clears it as soon as a browser profile is connected", async () => {
    const f = await fixture(["profile_a"]);
    (f.value as unknown as { service: unknown }).service = f.service; stale(f.value);
    expect(f.value.setupProblem()).toBe("");
    expect(f.value.setupProblemKind()).toBeUndefined();
  });
  it("clears it when the extension sends anything through the helper", async () => {
    const f = await fixture([]);
    stale(f.value);
    f.value.handleBrokerMessage("profile_a", { type: "event", event: "notice", bindingId: "none", data: {} } as never);
    expect(f.value.setupProblem()).toBe("");
  });
});

describe("EXT-RESTART 14, 15, 28, 28b: restart reports before the service exists, and the hello after start (FAILS on base)", () => {
  const uncertain = (bindingId: string) => ({ version: 1, type: "response", id: "lost", bindingId, generation: 1, error: { code: "uncertain", message: "uncertain" } }) as never;
  const unopened = (f: Awaited<ReturnType<typeof fixture>>, profiles: string[]) => {
    const lines: { text: string; bindingId: string }[] = [];
    const value = new BrowserExtensionIntegration({ dataDir: "/unused", socketDir: "/unused", workspaceId: "workspace", approvalBus: { store: { bots: [], groups: [], messagesFor: () => [] } } as never, bot: () => bot({ name: "Dax" } as Partial<BotRecord>), protectedOrigins: [],
      outcomeUnknown: (info: { text: string; context: { bindingId: string } }) => { lines.push({ text: info.text, bindingId: info.context.bindingId }); } } as never);
    const open = async () => { (value as unknown as { service: unknown }).service = f.service; await (value as unknown as { afterOpen(s: unknown, b: unknown): Promise<void> }).afterOpen(f.service, { profiles: () => profiles.map(profileId => ({ profileId })) }); };
    return { value, lines, open };
  };
  const view = (f: Awaited<ReturnType<typeof fixture>>, bindingId: string) => f.service.status().bindings.find(item => item.bindingId === bindingId) as Record<string, unknown> | undefined;
  it("14 and 15: a report before open() is replayed once after start (line, mark), then onHello runs once per live profile", async () => {
    const f = await fixture(["profile_a"]);
    const b = await f.service.ensureBinding({ botId: "bot", threadId: "thread", profileId: "profile_a" });
    const i = unopened(f, ["profile_a"]);
    const order: string[] = [];
    const handle = f.service.handleMessage.bind(f.service);
    vi.spyOn(f.service, "handleMessage").mockImplementation(async (profileId, message) => { order.push("report"); return handle(profileId, message); });
    vi.spyOn(f.service, "onHello").mockImplementation(profileId => { order.push(`hello:${profileId}`); });
    i.value.handleBrokerMessage("profile_a", uncertain(b.bindingId));
    expect(i.lines).toEqual([]); expect(view(f, b.bindingId)?.outcomeUnknown).toBeFalsy();
    await i.open();
    expect(i.lines.map(line => line.text)).toEqual([expect.stringMatching(/may not have finished/)]);
    expect(view(f, b.bindingId)).toMatchObject({ state: "paused", pausedReason: "uncertain", outcomeUnknown: true });
    expect(order).toEqual(["report", "hello:profile_a"]);
    vi.restoreAllMocks();
  });
  it("Astra M2: a hello that arrives live during the replay is not run a second time by the startup loop", async () => {
    const f = await fixture(["profile_a", "profile_b"]);
    const b = await f.service.ensureBinding({ botId: "bot", threadId: "thread", profileId: "profile_a" });
    const i = unopened(f, ["profile_a", "profile_b"]);
    const hellos: string[] = [];
    const handle = f.service.handleMessage.bind(f.service);
    const live = (profileId: string) => (i.value as unknown as { liveHello(p: string): void }).liveHello(profileId);
    vi.spyOn(f.service, "handleMessage").mockImplementation(async (profileId, message) => { live("profile_a"); return handle(profileId, message); });
    vi.spyOn(f.service, "onHello").mockImplementation(profileId => { hellos.push(profileId); });
    i.value.handleBrokerMessage("profile_a", uncertain(b.bindingId));
    await i.open();
    expect(hellos).toEqual(["profile_a", "profile_b"]);
    live("profile_a"); expect(hellos).toEqual(["profile_a", "profile_b", "profile_a"]);
    vi.restoreAllMocks();
  });
  it("28b: 65 reports before open(): the 65th's profile has every non-stopped binding marked, one line each", async () => {
    const f = await fixture(["profile_a", "profile_b"]);
    const a = await f.service.ensureBinding({ botId: "bot", threadId: "thread", profileId: "profile_a" });
    const b1 = await f.service.ensureBinding({ botId: "bot", threadId: "t1", profileId: "profile_b" });
    const b2 = await f.service.ensureBinding({ botId: "bot", threadId: "t2", profileId: "profile_b" });
    const i = unopened(f, []);
    for (let n = 0; n < 64; n++) i.value.handleBrokerMessage("profile_a", uncertain(a.bindingId));
    i.value.handleBrokerMessage("profile_b", uncertain(b1.bindingId));
    await i.open();
    for (const id of [b1.bindingId, b2.bindingId]) expect(view(f, id)).toMatchObject({ pausedReason: "uncertain", outcomeUnknown: true });
    expect(i.lines.filter(line => line.bindingId === b1.bindingId)).toHaveLength(1);
    expect(i.lines.filter(line => line.bindingId === b2.bindingId)).toHaveLength(1);
  });
  it("28: a connection_lost pause gives the bot its own sentence", async () => {
    const f = await fixture(["profile_a"]);
    f.value.start = async () => ({ status: () => ({ profiles: [{ profileId: "profile_a", browser: "chromium" }], bindings: [{ bindingId: "b", state: "paused", pausedReason: "connection_lost" }] }), ensureBinding: async () => ({ bindingId: "b" }) }) as never;
    const error = await f.value.bind(bot({ browserExtensionProfileId: "profile_a" }), "thread").catch(e => e);
    expect(error.message).toMatch(/Chrome or Murage closed/); expect(error.message).toMatch(PLAIN);
  });
});
it('an unpinned chosen Edge route never takes the sole Chrome profile',async()=>{
 const f=await fixture(['p'],'chrome');await expect(f.value.bind(bot({browserExtensionBrowser:'edge'}),'thread')).rejects.toMatchObject({code:'browser_extension_setup_required'});
});
// Flipped with UI-S1 (ASTRA q1026-browser-ui 41a74205ab H1): an unpinned route waits for the owner to authorize a profile, Edge included.
it('UI-S2 an unpinned chosen Edge route never takes its sole Edge profile before the owner authorizes it',async()=>{
 const f=await fixture(['p'],'edge');await expect(f.value.bind(bot({browserExtensionBrowser:'edge'}),'thread')).rejects.toMatchObject({code:'browser_extension_setup_required'});
 await expect(f.value.bind(bot({browserExtensionBrowser:'edge',browserExtensionProfileId:'p'}),'thread')).resolves.toMatchObject({profileId:'p'});
});

async function consentFixture() {
  const { root, directory } = await privateTestDirectory(path.resolve('.consent-'));
  cleanup.push(root);
  const bindings = new Map<string, { generation: number; state: string; tabs: Tab[] }>();
  const calls: BrowserExtensionCommand[] = [];
  const cards: { summary: string }[] = [];
  const broker = {
    close: async () => {}, drop: () => false,
    profiles: (): BrowserExtensionHello[] => [{ version: 1, type: "hello", profileId: "profile", browser: "chromium", extensionVersion: "1.0", capabilities: ["scoped_cdp", "durable_stop", "explicit_share", "manual_pause", "engine_cdp_v1", "unexpected_input_pause", "ordered_requests_v1"] }],
    async request(_profile: string, command: BrowserExtensionCommand): Promise<BrowserExtensionResponse> {
      calls.push(command);
      let binding = bindings.get(command.bindingId);
      if (!binding) {
        binding = { generation: 1, state: "active", tabs: [{ tabId: 1, navigationEpoch: 1, origin: "https://fixture.test", url: "https://fixture.test/" }] };
        bindings.set(command.bindingId, binding);
      }
      let result: ExtensionJson = binding;
      if (command.operation === "stop" || command.operation === "pause") { binding.generation++; binding.state = command.operation === "stop" ? "stopped" : "paused"; }
      if (command.operation === "cdp") {
        const { method, params } = command.params as { method: string; params: Record<string, unknown> };
        let value: ExtensionJson = {};
        if (method === "Murage.getAllFrames") value = { frames: [{ frameId: 0, parentFrameId: -1, url: binding.tabs[0].url }] };
        if (method === "Page.getFrameTree") value = { frameTree: { frame: { id: "frame", loaderId: "L" } } };
        if (method === "Page.createIsolatedWorld") value = { executionContextId: 7 };
        if (method === "DOM.getDocument") value = { root: { nodeId: 1 } };
        if (method === "DOM.describeNode") value = { node: { backendNodeId: 12 } };
        if (method === "DOM.resolveNode") value = { object: { objectId: "target" } };
        if (method === "Runtime.evaluate") value = { result: { value: String(params.expression).includes("__murageGuard()") ? false : "page", objectId: "target" } };
        if (method === "Runtime.callFunctionOn") value = { result: { value: String(params.functionDeclaration).includes("const value=JSON.stringify") ? '{"tag":"TEXTAREA"}' : String(params.functionDeclaration).includes("elementFromPoint") ? true : { x: 1, y: 1, w: 10, h: 10 } } };
        result = { result: value, ...binding.tabs[0] };
      }
      return { version: 1, type: "response", id: command.id, bindingId: command.bindingId, generation: command.generation, result: structuredClone(result) };
    },
  };
  brokerSlot.value = broker;
  const record = { id: "bot", name: "Consentbot", browserApproval: "task" } as BotRecord;
  const integration = new BrowserExtensionIntegration({
    dataDir: directory, socketDir: directory, workspaceId: "workspace",
    approvalBus: { store: { bots: [], groups: [], messagesFor: () => [] } } as never,
    bot: () => record, protectedOrigins: [],
    collectFacts: async (_io: unknown, _target: unknown, operation: string) => ({ operation, visibility: { box: { x: 1, y: 1, width: 50, height: 20 }, inViewport: true, opacity: 1, visibility: "visible", ariaHidden: false, coveredBy: null } }) as never,
    createEngine: engine => ({
      resolveTarget: async () => ({ backendNodeId: 12, document: await engine.transport.selected() }),
      resolveTab: async () => engine.transport.selected(), event() {}, async close() {},
      async call(_name, args) {
        const document = await engine.transport.selected();
        const params = { text: args.text };
        await engine.beforeCommand(document, "Input.insertText", params);
        await engine.transport.send("Input.insertText", params, document);
        return { content: [] };
      },
    }),
    ownerInstruction: () => ({ id: "owner-message", text: "Write the requested note" }),
  });
  vi.spyOn(integration.approvals, "ask").mockImplementation(async input => { cards.push({ summary: input.summary }); return "allow"; });
  const service = await integration.start(); consentIntegrations.push(integration);
  const binding = await service.ensureBinding({ botId: "bot", threadId: "thread", profileId: "profile" });
  return { record, service, binding, calls, cards };
}

it.each([
  { name: "d: fresh browser action completes locally without a Flux check", saveFlux: false },
  { name: "e: Flux checking starts only after the explicit saved choice", saveFlux: true },
])("ROOM-ROUTING-CONSENT $name", async ({ saveFlux }) => {
  setFluxKeyCatalog(() => [DEFAULT_CHECKER_MODELS.stage1, DEFAULT_CHECKER_MODELS.stage2]);
  const requests: Array<{ url: string; body: any }> = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    requests.push({ url: String(url), body: JSON.parse(String(init?.body)) });
    return new Response(JSON.stringify({ choices: [{ message: { content: "ALLOW" } }] }), { headers: { "x-flux-no-retain": "applied" } });
  }));
  const f = await consentFixture();
  expect(f.record.browserActionCheck).toBeUndefined();
  const fill = () => f.service.dispatch(f.binding.bindingId, "agent_browser_fill", { selector: "textarea", text: "Requested note" }, () => true);
  await expect(fill()).resolves.toBeDefined();
  expect(requests.filter(request => request.url.endsWith("/chat/completions"))).toHaveLength(0);
  expect(f.cards.some(card => card.summary.includes("Ask each step until the action check is available."))).toBe(true);
  expect(f.calls.some(call => call.params.method === "Input.insertText")).toBe(true);
  if (saveFlux) {
    f.record.browserActionCheck = "flux";
    await expect(fill()).resolves.toBeDefined();
    expect(requests).toHaveLength(1);
    expect(requests[0].url).toBe("https://api.fluxrouter.ai/v1/chat/completions");
    expect(requests[0].body.messages[1].content).toContain("Write the requested note");
  }
});
