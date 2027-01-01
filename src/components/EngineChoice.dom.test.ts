// @vitest-environment jsdom
// SPDX-License-Identifier: AGPL-3.0-or-later
import { act, createElement as h, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, onTestFailed, onTestFinished, vi } from "vitest";
import { existsSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { EventEmitter } from "node:events";
import { createLocalEngineLogin } from "../../electron/engine-login-local.mjs";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { launchVerificationServer, type VerificationServer } from "../../scripts/control-murage.ts";
import { openSse, type SseRecorder } from "../../server/testing/sse.ts";
import { installDOMHarness } from "../testing/dom-harness";
import "@/lib/settings-copy";
import type { Bot, InstanceInfo } from "@/state/store";
import { ErrorRow, MessagesList } from "./ChatView";
import { ModelPickerDialog } from "./ModelPickerDialog";
import { NoEngines } from "./NoEngines";
import { InboxEngineSignInRow } from "./InboxEngineSignInRow";


const env = vi.hoisted(() => ({ owner: true, connected: true, refresh: vi.fn(async () => {}), api: vi.fn(), dispatch: vi.fn(), start: vi.fn(), config: {} as Record<string, unknown> }));
vi.mock("@/lib/use-surface", async original => ({ ...await original<object>(), useDesktopSurface: () => env.owner }));
vi.mock("@/components/today/use-engine-health", () => ({ useEngineHealthAnswer: () => null }));
vi.mock("@/state/store", async original => {
  const real = await original<typeof import("@/state/store")>();
  const store = () => ({ state: { ...real.initialState, bots: [bot], selectedId: bot.id, instances: [engine, ...available],
    config: { features: { fluxDesktopSignin: true }, flux: { configured: env.connected }, ...env.config } },
    dispatch: env.dispatch, refreshInstances: env.refresh });
  return { ...real, useStore: store, useStoreIfAny: store, useStoreActions: store,
    useStoreSelector: () => store().state, useStoreSnapshot: () => () => store().state, api: env.api };
});

const instant = "Use instantly with Flux Router", credit = "Fuigo answers this on Flux, right away. Uses your Flux credit.";
const key = "Add an API key";
const fuigo = { instanceId: "fuigo", driverKind: "fuigoAgent", displayName: "Fuigo", snapshot: { state: "available" },
  models: { default: "flux-auto", options: [{ id: "flux-auto", label: "Flux Auto" }] } } as InstanceInfo;
const bot = { id: "bot", threadId: "chat", engineRev: 4, name: "Scout", modelSelection: { instanceId: "agent", model: "model" } } as Bot;
let available: InstanceInfo[];
let root: Root, node: HTMLDivElement, engine: InstanceInfo;
const setup = (driverKind: string, displayName: string) => ({
  instanceId: "agent", displayName, driverKind, enabled: true, snapshot: { state: "available", authenticated: false },
  models: { default: "model", options: [{ id: "model", label: "Model" }] },
  install: { signInCommand: "fixture login", command: { linux: "fixture install" } },
} as InstanceInfo);
const error = () => h(ErrorRow, { message: "Sign in", setupInstance: engine, authRequired: true, fuigoWall: { bot, instances: [engine, fuigo] }, onOpenProviderSettings: vi.fn() });
const render = (view: ReactNode) => act(async () => { root.render(view); });
const buttons = () => Array.from(node.querySelectorAll("button"));
const button = (label: string) => buttons().find(b => b.textContent === label);
const click = async (label: string) => {
  const found = button(label);
  expect(found, label).toBeDefined();
  await act(async () => { found!.click(); });
};
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  vi.clearAllMocks();
  env.owner = env.connected = true;
  env.config = {};
  available = [fuigo];
  env.api.mockImplementation(async (path: string) => {
    if (path === "/api/cloud/engine-signins") return { codexPlan: false, bots: [bot] };
    if (path === "/api/flux-connection") return { configured: env.connected, revision: "fixture" };
    if (path === "/api/flux-connection/test") return { modelCount: 1 };
    if (path === "/api/provider-connections") return { connections: [] };
    if (path.includes("engine-management")) return { supported: true, busy: false };
    return {};
  });
  Object.assign(window, { muragebox: { platform: "linux", localEngineLogin: {}, fluxSignin: { start: env.start } } });
  engine = setup("claudeAgent", "Claude Code");
  node = document.createElement("div");
  document.body.append(node);
  root = createRoot(node);
});
afterEach(async () => {
  await act(async () => root.unmount());
  node.remove();
  vi.unstubAllGlobals();
  document.querySelector('meta[name="murage-home-id"]')?.remove();
  Reflect.deleteProperty(window, "muragebox");
});

it.each([
  ["claudeAgent", "Claude Code", "Use my Claude subscription", true],
  ["codex", "Codex", "Use my ChatGPT plan", true],
  ["grokAgent", "Grok", "Use my Grok plan", true],
  ["cursorAgent", "Cursor", "Sign in to Cursor", false],
] as const)("signed-out %s offers only its choices in order", async (kind, name, plan, withKey) => {
  engine = setup(kind, name);
  await render(error());
  const labels = buttons().map(b => b.textContent).filter(label => [instant, plan, key].includes(label ?? ""));
  expect(labels).toEqual(withKey ? [instant, plan, key] : [instant, plan]);
  expect(document.getElementById(button(instant)!.getAttribute("aria-describedby")!)?.textContent).toContain(credit);
  expect(env.api.mock.calls.filter(([path]) => path.endsWith("use-fuigo"))).toHaveLength(0);
  if (withKey) {
    await click(key);
    if (kind === "codex") {
      await act(async () => { await import("./ModelsSettings"); });
      expect(node.querySelector('input[type="password"][data-setting-control="models-heading"]')).toBeTruthy();
      expect(env.dispatch).not.toHaveBeenCalledWith(expect.objectContaining({ type: "toggleAppSettings" }));
    } else expect(env.dispatch).toHaveBeenCalledWith(expect.objectContaining({ type: "toggleAppSettings", section: "models", anchor: "models-heading" }));
  }
});

it.each(["picker", "wall", "Inbox"])("%s shows the same signed-out actions", async site => {
  const noop = vi.fn();
  await render(site === "wall" ? h(NoEngines) : site === "Inbox" ? h(InboxEngineSignInRow, {
    engine: { name: engine.displayName, driverKind: engine.driverKind, id: engine.instanceId, usedBy: [bot] },
    fuigoReady: true, onUseFuigo: noop, onOpenModels: noop, onDone: noop,
  }) : h(ModelPickerDialog, { bot, shape: "columns", root: { current: node }, instances: [engine, fuigo], connections: [], loaded: true,
    error: "", fleetError: "", query: "", setQuery: noop, refreshing: false, refresh: async () => {}, prefs: { favorites: [], recent: [] },
    save: noop, pick: noop, settings: noop, close: noop, selectedLabel: "", locked: false, elsewhere: false }));
  expect(buttons().map(b => b.textContent)).toEqual(expect.arrayContaining([instant, "Use my Claude subscription", key]));
});
it("a manual install explains the sign-in step and keeps the command", async () => {
  engine.snapshot = { state: "unavailable" };
  await render(h(NoEngines));
  expect(node.textContent).toContain(instant);
  expect(node.textContent).toContain("Install the engine, then sign in.");
  expect(node.textContent).not.toMatch(/terminal/i);
  expect(node.textContent).toContain("fixture install");
});
it("a guest cannot change the bot or open credentials", async () => {
  env.owner = false;
  await render(error());
  expect(buttons().filter(b => /Fuigo|Flux|subscription|Sign in|API key/.test(b.textContent ?? ""))).toHaveLength(0);
});
it("a failed home lookup keeps Retry and withholds unverified sign-in options", async () => {
  homePage();
  const retry = vi.fn();
  env.api.mockRejectedValueOnce(new Error("Offline"));
  await render(h(ErrorRow, { message: "Sign in", engineName: "Claude", onRetry: retry, retryLabel: "Retry",
    signInAgain: { bot, engine: "claudeAgent" }, providerError: { httpStatus: 401, kind: "authentication" },
    fuigoWall: { bot, instances: [engine, fuigo], messageId: "first" }, onOpenProviderSettings: vi.fn() }));
  expect(env.api).toHaveBeenCalledWith("/api/cloud/engine-signins");
  expect(button("Use my Claude subscription")).toBeUndefined();
  expect(node.querySelector("[data-flux-not-ready] h3")?.textContent).toContain("Claude");
  await act(async () => buttons().find(b => b.textContent?.trim() === "Retry")!.click());
  expect(retry).toHaveBeenCalledOnce();
});

it("Cloud respects the plan switch and still offers Fuigo on Codex", async () => {
  const meta = document.createElement("meta");
  meta.name = "murage-home-id"; meta.content = "fixture"; document.head.append(meta);
  engine = setup("codex", "Codex");
  await render(error());
  // This home can turn the plan off, but cannot enroll a key for this bot.
  expect(buttons().map(b => b.textContent)).toEqual([instant]);
  expect(button(key)).toBeUndefined();
  expect(node.textContent).toContain(credit);
});
it("failed connect leaves the choice intact, a successful double press moves once", async () => {
  env.connected = false;
  env.start.mockResolvedValueOnce({ ok: false, message: "Cancelled" }).mockImplementation(async () => {
    env.connected = true;
    return { ok: true, status: { configured: true } };
  });
  await render(error());
  await click(instant);
  const moves = () => env.api.mock.calls.filter(([path]) => path.endsWith("/use-fuigo"));
  expect(moves()).toHaveLength(0);
  expect(node.querySelector('[role="alert"]')).toBeTruthy();
  await act(async () => { button(instant)!.click(); button(instant)!.click(); });
  expect(env.start).toHaveBeenCalledTimes(2);
  expect(moves()).toHaveLength(1);
  expect(JSON.parse(moves()[0]![1].body)).toMatchObject({ threadId: "chat", engineRev: 4, fluxAuto: true });
});
it.each(["en", "de", "es", "fr", "hi", "ja", "pt-br", "zh"])("choice copy is present in %s without fallback", locale => {
  const read = (lang: string) => JSON.parse(readFileSync(new URL("../locales/" + lang + ".json", import.meta.url), "utf8"));
  const keys = Object.keys(read("en")).filter(id => id.startsWith("engineChoice."));
  expect(keys.length).toBeGreaterThanOrEqual(6);
  const pack = read(locale);
  for (const id of keys) expect(pack[id]?.trim(), id).toBeTruthy();
});
it("a home with Claude off offers only Fuigo even with a stale instance", async () => {
  const meta = document.createElement("meta");
  meta.name = "murage-home-id"; meta.content = "fixture"; document.head.append(meta);
  env.api.mockResolvedValue({ claudeAgent: false, bots: [bot] });
  await render(error());
  expect(buttons().map(b => b.textContent)).toEqual([instant]);
});

it("without browser sign-in the same press opens secure Flux connect", async () => {
  env.connected = false;
  env.config = { features: { fluxDesktopSignin: false } };
  await render(error());
  await click(instant);
  expect(node.querySelector('input[type="password"]')).toBeTruthy();
  expect(env.start).not.toHaveBeenCalled();
  expect(env.api.mock.calls.some(([path]) => path.endsWith("/use-fuigo"))).toBe(false);
});

it("Codex opens the OpenAI password field below ChatGPT without a settings page", async () => {
  engine = setup("codex", "Codex");
  await render(error());
  const actions = buttons();
  expect(actions.indexOf(button(key)!)).toBe(actions.indexOf(button("Use my ChatGPT plan")!) + 1);
  await click(key);
  await act(async () => { await import("./ModelsSettings"); });
  const input = node.querySelector<HTMLInputElement>('input[type="password"][data-setting-control="models-heading"]');
  expect(input?.getAttribute("aria-label")).toContain("OpenAI");
  expect(input?.autocomplete).toBe("off");
  expect(env.dispatch).not.toHaveBeenCalledWith(expect.objectContaining({ type: "toggleAppSettings" }));
  expect(env.api.mock.calls.some(([path]) => path.endsWith("/mutate"))).toBe(false);
});

const inbox = (threadId?: string) => h(InboxEngineSignInRow, {
  engine: { name: engine.displayName, driverKind: engine.driverKind, id: engine.instanceId, usedBy: [{ id: bot.id, name: bot.name, threadId }] },
  fuigoReady: true, onUseFuigo: vi.fn(), onOpenModels: vi.fn(), onDone: vi.fn(),
});
const homePage = () => {
  const meta = document.createElement("meta");
  meta.name = "murage-home-id"; meta.content = "fixture"; document.head.append(meta);
};
const card = (messageId: string) => h(ErrorRow, {
  message: "Sign in", setupInstance: engine, authRequired: true, onOpenProviderSettings: vi.fn(),
  fuigoWall: { bot, instances: [engine, fuigo], messageId },
});
const moveBody = () => JSON.parse(env.api.mock.calls.find(([path]) => path.endsWith("/use-fuigo"))![1].body);

it("browser completion keeps the pressed message even as another arrives", async () => {
  env.connected = false;
  let finish!: () => void;
  env.start.mockImplementationOnce(() => new Promise(resolve => {
    finish = () => { env.connected = true; resolve({ ok: true, status: { configured: true } }); };
  }));
  await render(card("first"));
  await click(instant);
  await render(card("second"));
  await act(async () => finish());
  expect(moveBody()).toEqual({ threadId: bot.threadId, engineRev: 4, fluxAuto: true, messageId: "first" });
  expect(env.api.mock.calls.filter(([path]) => path.endsWith("/use-fuigo")).map(([path]) => path)).toEqual(["/api/bots/bot/use-fuigo"]);
});

it("a stale card tells the owner nothing was sent", async () => {
  env.api.mockRejectedValue(Object.assign(new Error("Check this chat and try again."), { status: 409 }));
  await render(card("first"));
  await click(instant);
  expect(node.querySelector('[role="alert"]')?.textContent).toMatch(/not sent|check this chat/i);
});

it.each([undefined, "pinned"])("Inbox only names its own selection %s", async threadId => {
  await render(inbox(threadId));
  if (!threadId) {
    expect(node.textContent).toContain("Flux credit");
    expect(node.textContent).not.toContain("answers this");
  }
  await click(instant);
  expect(moveBody()).toEqual({ engineRev: 4, fluxAuto: true, inboxInstanceId: engine.instanceId, ...(threadId && { threadId }) });
});

it.each(["absent", "disabled", "offline", "ambiguous", "local only"])("no instant action for %s Fuigo", async state => {
  available = state === "absent" ? [] : state === "disabled" ? [{ ...fuigo, enabled: false }]
    : state === "offline" ? [{ ...fuigo, snapshot: { state: "unavailable" } }]
    : state === "local only" ? [{ ...fuigo, models: { ...fuigo.models, default: "local", options: [{ id: "local", label: "Local" }] } }]
    : [fuigo, { ...fuigo, instanceId: "duplicate" }];
  await render(error());
  expect(button(instant)).toBeUndefined();
  expect(node.textContent).not.toContain(credit);
  expect(button("Use my Claude subscription")).toBeTruthy();
});

it("a wrong key stays editable and never claims success", async () => {
  env.connected = false;
  env.config = { features: { fluxDesktopSignin: false } };
  await render(error());
  await click(instant);
  const input = node.querySelector<HTMLInputElement>('input[type="password"]')!;
  input.value = "mistyped";
  await click("Connect");
  expect(node.textContent).not.toContain("Key saved");
  expect(input.value).toBe("mistyped");
  expect(node.querySelector('[role="alert"]')).toBeTruthy();
  expect(env.api.mock.calls.some(([path]) => path.endsWith("/use-fuigo"))).toBe(false);
});

it.each([401, 403])("Cloud %i keeps the account explanation and Retry beside the choice", async httpStatus => {
  homePage();
  const retry = vi.fn();
  await render(h(ErrorRow, { message: "Sign in", engineName: "Claude", onRetry: retry, retryLabel: "Retry",
    signInAgain: { bot, engine: "claudeAgent" }, providerError: { httpStatus, kind: "authentication" },
    fuigoWall: { bot, instances: [engine, fuigo], messageId: "first" }, onOpenProviderSettings: vi.fn() }));
  expect(node.querySelector("[data-flux-not-ready] h3")?.textContent ?? "").toMatch(/Claude/);
  await act(async () => buttons().find(b => b.textContent?.trim() === "Retry")!.click());
  expect(retry).toHaveBeenCalledOnce();
  await click(instant);
  expect(moveBody().messageId).toBe("first");
});

it.each(["claudeAgent", "codex"])("Cloud omits unsupported %s key enrollment", async kind => {
  homePage();
  engine = setup(kind, kind);
  env.api.mockResolvedValue({ bots: [] });
  await render(error());
  expect(button(key)).toBeUndefined();
  expect(button(instant)).toBeDefined();
});

it("Cloud Inbox excludes a signed-in bot on an owed engine", async () => {
  homePage();
  env.api.mockResolvedValue({ bots: [{ id: bot.id, engine: engine.driverKind, signedIn: true }, { id: "other", engine: engine.driverKind, signedIn: false }] });
  await render(inbox());
  expect(node.querySelector("[data-engine-choices]")).toBeNull();
  expect(node.querySelector("li")).toBeNull();
});

it("a refused catalogue keeps the typed key and offers no false success", async () => {
  env.connected = false;
  env.config = { features: { fluxDesktopSignin: false } };
  Object.assign(window.muragebox!, { mutateFluxConnection: async () => ({ configured: true, revision: "saved" }) });
  await render(error());
  await click(instant);
  env.api.mockImplementation(async (path: string) => path === "/api/flux-connection/test"
    ? { code: "unauthorized" } : { configured: false, revision: "fixture" });
  const input = node.querySelector<HTMLInputElement>('input[type="password"]')!;
  const value = ["sk", "flux", "f".repeat(20)].join("-");
  input.value = value;
  await click("Connect");
  expect(node.textContent).not.toContain("Key saved");
  expect(input.value === value).toBe(true);
  expect(env.api.mock.calls.some(([path]) => path.endsWith("/use-fuigo"))).toBe(false);
  env.api.mockImplementation(async (path: string) => path === "/api/flux-connection/test"
    ? { modelCount: 1 } : { configured: true, revision: "saved" });
  input.value = value + "a";
  await click("Connect");
  expect(env.api.mock.calls.filter(([path]) => path.endsWith("/use-fuigo"))).toHaveLength(1);
});

it("Cloud with no available credit cannot offer instant use", async () => {
  homePage();
  env.connected = false;
  await render(error());
  expect(button(instant)).toBeUndefined();
});

it("a signed-out Cloud bot still gets its own Inbox card", async () => {
  homePage();
  env.api.mockResolvedValue({ bots: [{ id: bot.id, engine: engine.driverKind, signedIn: false }] });
  await render(inbox());
  expect(button(instant)).toBeDefined();
});


it("Cloud Inbox drops a newly signed-in bot when setup refreshes", async () => {
  homePage();
  const status = { id: bot.id, engine: engine.driverKind };
  env.api.mockResolvedValueOnce({ bots: [{ ...status, signedIn: false }] })
    .mockResolvedValueOnce({ bots: [{ ...status, signedIn: true }] });
  await render(inbox());
  expect(button(instant)).toBeDefined();
  await render(inbox());
  expect(node.querySelector("li")).toBeNull();
});

it("an installed desktop Fuigo can connect before Flux lists its models", async () => {
  env.connected = false;
  available = [{ ...fuigo, models: { default: "", options: [] } }];
  await render(error());
  expect(button(instant)).toBeDefined();
});

// One server answers every event card: a boot takes 12 to 38 s on Windows, and a case's 30 s are for the card itself.
// Each case has its own engine instance, sign-in file, bot and thread there.
const eventCards = [
  ["Use my Claude subscription", "Cancel during card confirmation"],
  ["Use my Claude subscription", "Close during card confirmation"],
  ["Use my Claude subscription", "Unmount during card confirmation"],
  ["Use my Claude subscription", "unknown"], ["Use my Claude subscription", "metered"], ["Use my Claude subscription", "unverified"],
  [instant, "waiting"], ["Use my Claude subscription", "waiting"],
  ["Use my Claude subscription", "unproven"], ["Use my Claude subscription", "stale login"],
  [instant, "missing id"], ["Use my Claude subscription", "missing id"],
  [instant, "routine"], ["Use my Claude subscription", "routine"],
  [instant, "second failure"], ["Use my Claude subscription", "second failure"],
] as const;
const engineOf = (at: number) => "agent-" + at;
describe("event cards on a real server", () => {
let fixture: VerificationServer;
const earlierThreads = new Set<string>();
beforeAll(async () => {
  const file = (name: string) => JSON.stringify(pathToFileURL(join(process.cwd(), "server", name)).href);
  fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: `globalThis[Symbol.for("murage.hostPower.testUnwrapped")] = true;
    import { existsSync, readFileSync, writeFileSync } from 'node:fs';
    import { join } from 'node:path';
    const dir = process.env.MURAGE_DATA_DIR, file = join(dir, 'config.json'), cfg = JSON.parse(readFileSync(file, 'utf8'));
    const { BUILT_IN_DRIVERS } = await import(${file("drivers/builtIn.ts")});
    const { makeLateTerminalDriver } = await import(${file("testing/fake-late-terminal-driver.ts")});
    const { subscribe } = await import('node:diagnostics_channel');
    subscribe('http.server.request.start', ({request, response}) => {
      if (request.url === '/api/engine-signin-probe') response.once('close', () => {
        if (!response.writableEnded) writeFileSync(join(dir, 'disconnected'), '');
      });
    });
    const cases = ${JSON.stringify(Object.fromEntries(eventCards.map(([, scenario], at) => [engineOf(at), scenario])))};
    const driver = makeLateTerminalDriver();
    BUILT_IN_DRIVERS.push({...driver, async create(input) {
      const instance = await driver.create(input);
      return {...instance, checkReply: async () => "Ready", async snapshot() {
        const gate = join(dir, 'confirm-' + input.instanceId);
        if (existsSync(gate)) {
          writeFileSync(gate + '.waiting', '');
          while (existsSync(gate)) await new Promise(resolve => setTimeout(resolve, 10));
        }
        const snapshot = await instance.snapshot();
        if (cases[input.instanceId] === "unverified") snapshot.authUnverified = true;
        return snapshot;
      }};
    }});
    const { EngineSignInOwed } = await import(${file("engine-signin-owed.ts")});
    for (const method of ['note', 'clear']) {
      const original = EngineSignInOwed.prototype[method];
      EngineSignInOwed.prototype[method] = function(id, ...args) {
        original.call(this, id, ...args);
        if (cases[id]) writeFileSync(join(dir, 'owed-' + id), String(this.owed(id)));
      };
    }
    for (const [id, scenario] of Object.entries(cases)) {
      writeFileSync(join(dir, 'signed-out-' + id), '');
      cfg.instances[id] = {driver:'fakeLateTerminal', environment:{FAKE_LATE_SIGNED_OUT:join(dir,'signed-out-' + id),
        FAKE_LATE_BILLING:scenario === 'metered' || scenario === 'unknown' ? scenario : 'subscription',
        FAKE_LATE_ALWAYS_STOP:scenario === 'second failure' ? '1' : '0'}};
    }
    process.env.FLUX_API_KEY = ['sk','flux','f'.repeat(42)].join('-');
    for (const instance of Object.values(cfg.instances)) if (instance.driver === 'fuigoAgent') instance.enabled = false;
    cfg.instances.fuigo = {driver:'fuigoAgent', config:{cli:join(process.cwd(),'server/testing/fake-acp-cli.ts')},
      environment:{FAKE_ACP_MODELS:'flux-auto,flux-fast', FAKE_ACP_MCP_CONNECT:'1', FAKE_ACP_MCP_READY:'1', FAKE_ACP_MCP_READY_AFTER_LIST:'1'}};
    writeFileSync(file, JSON.stringify(cfg));
  ` });
}, 120_000); // the launcher's own allowance for a boot
afterAll(async () => { await fixture?.close(); });

it.each(eventCards.map(([label, scenario], at) => [label, scenario, engineOf(at)] as const))("event card %s for %s", async (label, scenario, agent) => {
  const cancelling = scenario.endsWith("during card confirmation");
  const live = scenario !== "missing id", waiting = scenario === "waiting";
  const started = performance.now();
  let phase = "desktop secret", over = false;
  onTestFailed(() => { console.info(`Engine choice fixture at ${phase} after ${Math.round(performance.now() - started)} ms`); });
  const streams: SseRecorder[] = [];
  onTestFinished(() => { over = true; for (const stream of streams) stream.close(); });
  onTestFinished(installDOMHarness());
  try {
    const { url, dataDir } = fixture.info;
    engine = { ...engine, instanceId: agent };
    const signedOut = join(dataDir, "signed-out-" + agent), disconnected = join(dataDir, "disconnected");
    if (existsSync(disconnected)) unlinkSync(disconnected);
    const { secret } = await fetch(url + "/api/desktop-secret").then(r => r.json()) as { secret: string };
    const headers = { "content-type": "application/json", "x-murage-surface": "desktop", "x-murage-surface-secret": secret };
    phase = "desktop event stream";
    const stream = await openSse(url + "/api/events", headers);
    streams.push(stream);
    phase = "scoped event stream";
    const strict = await openSse(url + "/api/events", { authorization: "Bearer " + readFileSync(join(dataDir, "mcp-access.token"), "utf8").trim() });
    streams.push(strict);
    const post = async <T = { bot: Bot }>(path: string, body: unknown, method = "POST") => {
      const r = await fetch(url + path, { method, headers, body: JSON.stringify(body) });
      expect(r.ok, path).toBe(true);
      return r.json() as Promise<T>;
    };
    phase = "isolated bot and first turn";
    const { bot: chat } = await post("/api/bots", { name: "Scout", modelSelection: { instanceId: agent, model: "late-1" } });
    const path = "/api/bots/" + chat.id;
    await post(path, { computer: "off", browser: false, composio: false }, "PATCH");
    if (scenario === "routine") {
      const { routine } = await post<{ routine: { id: string } }>("/api/routines", {
        botId: chat.id, name: "Daily check", prompt: "One answer", enabled: false,
        schedule: { type: "interval", everyMinutes: 60, anchorAt: Date.now() },
      });
      await post("/api/routines/" + routine.id + "/run", {});
    } else await post(path + "/messages", { threadId: chat.threadId, text: "One answer" });
    const card = (f: any) => f.kind === "message" && f.message.tool?.authRequired && !earlierThreads.has(f.threadId);
    phase = "first sign-in card";
    const first = await stream.until(card);
    const threadId = first.threadId;
    onTestFinished(() => { earlierThreads.add(threadId); });
    if (scenario === "routine") expect(threadId).not.toBe(chat.threadId);
    else expect(threadId).toBe(chat.threadId);
    let ownerFrame = first;
    if (scenario === "second failure") {
      unlinkSync(signedOut);
      await post("/api/engine-signin-probe", { instanceId: agent, signedIn: true, botId: chat.id, threadId, messageId: first.message.tool.sourceMessageId });
      ownerFrame = await stream.until(f => card(f) && f.threadId === threadId && f.message.id !== first.message.id);
      expect(ownerFrame.message.tool.sourceMessageId).toBe(first.message.tool.sourceMessageId);
    }
    const plain = (await strict.until(f => card(f) && f.message.id === ownerFrame.message.id)).message;
    expect(plain.tool).not.toHaveProperty("sourceMessageId");
    const input = (await stream.until(f => f.threadId === threadId && f.message?.role === "user")).message;
    const owed = () => readFileSync(join(dataDir, "owed-" + agent), "utf8");
    expect(owed()).toBe("true");
    const messages = [live ? ownerFrame.message : plain];
    const status = async () => {
      const result = await fetch(url + "/api/instances", { headers }).then(r => r.json()) as {instances: InstanceInfo[]};
      return result.instances.find(row => row.instanceId === agent)?.snapshot.authenticated;
    };
    const stale = scenario === "stale login";
    const done = Promise.withResolvers<void>();
    if (stale) {
      unlinkSync(signedOut);
      expect(await status()).toBe(false);
    }
    let closed!: (event: unknown) => void;
    Object.assign(window.muragebox!, { localEngineLogin: {
      preview: async () => ({ ok: true, kind: "headless", label: "Claude", accountRoot: "" }),
      onClosed: (fn: typeof closed) => { closed = fn; return () => {}; }, onData: () => () => {},
      start: async (request: {instanceId: string; scoped?: boolean}) => {
        if (stale || scenario === "waiting") {
          const child = new EventEmitter();
          const runner = createLocalEngineLogin({ platform: "darwin",
            spawn: () => child, killTree: vi.fn(),
            api: async (endpoint, body) => ({ status: 200, body: endpoint.endsWith("-recipe")
              ? { kind: "headless", argv: ["fixture"], env: {} } : await post(endpoint, body) }),
          });
          const started = await runner.start({ ...request, sender: { send: (_: string, event: unknown) => { if ((event as { result?: string }).result) { closed(event); done.resolve(); } } } });
          if (!stale) unlinkSync(signedOut);
          child.emit("close", 0);
          return started;
        }
        if (scenario !== "second failure") unlinkSync(signedOut);
        closed({ id: "session", result: "signed-in", freshLogin: scenario !== "unproven" });
        return { ok: true, id: "session" };
      },
    } });
    const route = label === instant ? path + "/use-fuigo" : "/api/engine-signin-probe";
    const gate = join(dataDir, "confirm-" + agent);
    let response: Promise<{ status: number; result: unknown }> | undefined;
    env.api.mockImplementation(async (endpoint: string, init: RequestInit) => {
      if (endpoint !== route) return {};
      if (cancelling) writeFileSync(gate, "");
      response = fetch(url + endpoint, { ...init, headers }).then(async r => ({ status: r.status, result: await r.json() }));
      const reply = await response;
      if (reply.status >= 400) throw new Error((reply.result as { error: string }).error);
      return reply.result;
    });
    const retry = vi.fn(() => post(path + "/messages/" + input.id + "/edit", { threadId, text: input.text }));
    const show = () => render(h(MessagesList, { bot: { ...chat, threadId }, messages: [...messages], transcript: [...messages], onRegenerate: retry, engine, editingId: null, editDrafts: {},
      lastBotTextId: undefined, canRetryLast: true, onStartEdit: vi.fn(), onSubmitEdit: vi.fn(), onCancelEdit: vi.fn(),
      onDraftEdit: vi.fn(), onReply: vi.fn(), scrollRef: { current: null }, followRef: { current: false }, follow: false }));
    phase = "engine choice confirmation";
    await show();
    await click(label);
    if (label !== instant) {
      await act(async () => { await import("./EngineSignInDialog"); });
      expect(document.querySelector("[data-engine-signin-open]")).toBeNull();
      if (stale || waiting) await act(async () => { await done.promise; });
    }
    if (cancelling) {
      try {
        await expect.poll(() => existsSync(gate + ".waiting")).toBe(true);
        const dialog = document.querySelector<HTMLDialogElement>("dialog[open]")!;
        expect(dialog.textContent).toContain("Checking that Claude is signed in");
        if (scenario.startsWith("Cancel")) await click("Cancel");
        else if (scenario.startsWith("Close")) await act(async () => dialog.close());
        else await render(null);
        // Keep the snapshot pending through the loopback disconnect, before releasing the driver.
        const signal = env.api.mock.calls.find(([endpoint]) => endpoint === route)![1].signal;
        expect.soft(signal?.aborted).toBe(true);
        if (signal?.aborted) await expect.poll(() => existsSync(disconnected)).toBe(true);
      } finally { unlinkSync(gate); }
      await response!.catch(() => undefined);
      await expect.poll(owed).toBe("false");
      if (scenario.startsWith("Unmount")) await show();
      expect(button(label)).toBeDefined();
      expect(node.textContent).not.toContain("Check this chat and try again.");
      expect(document.querySelector("dialog[open]")).toBeNull();
      const db = new DatabaseSync(join(dataDir, "messages.db"), { readOnly: true });
      try {
        expect(db.prepare("SELECT seq FROM owner_sends WHERE thread_id=? AND send_id LIKE 'signin-resume:%'").all(threadId)).toHaveLength(0);
      } finally { db.close(); }
      await expect(response).rejects.toMatchObject({ name: "AbortError" });
      const again = await post<{ resumed: boolean }>(route, JSON.parse(env.api.mock.calls.find(([endpoint]) => endpoint === route)![1].body));
      expect(again.resumed).toBe(true);
      return;
    }
    await act(async () => { await response; });
    if (stale) expect(await status()).toBe(true);
    const presses = env.api.mock.calls.filter(([endpoint]) => endpoint === route);
    expect(presses).toHaveLength(1);
    const body = JSON.parse(presses[0][1].body);
    expect(body.threadId).toBe(threadId);
    if (label === instant) expect(presses[0][0]).toBe("/api/bots/" + chat.id + "/use-fuigo");
    else expect(body).toMatchObject({ botId: chat.id, instanceId: agent, signedIn: true });
    expect(body.messageId).toBe(live && !stale && scenario !== "unproven" ? input.id : undefined);
    const reply = await response!;
    expect(reply.status).toBe(200);
    if (label === instant) {
      expect(reply.result).toMatchObject({ bot: { modelSelection: { instanceId: "fuigo", model: "flux-auto" } } });
      if (!waiting) expect(env.dispatch).toHaveBeenCalledWith({ type: "error", message: "Scout now uses Fuigo on Flux. Your message was not sent again." });
    } else {
      expect(owed()).toBe("false");
      if (stale || waiting) {
        expect(env.refresh).toHaveBeenCalled();
        expect(document.querySelector("[data-engine-signin-dialog]")?.textContent).toContain("is signed in");
      }
      expect(reply.result).toMatchObject({ authenticated: true });
      expect(node.textContent).not.toContain("Check this chat and try again.");
      expect(env.dispatch).not.toHaveBeenCalledWith(expect.objectContaining({ type: "error" }));
      expect(document.querySelector("[data-engine-signin-dialog]")?.textContent).toContain(waiting
        ? "Your waiting message is being sent to Claude now." : "If a message is still waiting for Claude, open the chat and press Send.");
      if (stale || scenario === "unproven") expect(document.querySelector("[data-engine-signin-dialog]")?.textContent).toContain("Send it again");
      else if (live && !waiting) expect(document.querySelector("[data-engine-signin-dialog]")?.textContent).toContain("Your message was not sent again.");
    }
    const answer = (f: any) => f.seq > ownerFrame.seq && f.threadId === threadId && f.kind === "message" && f.message.role === "bot" && f.message.kind === "text";
    if (waiting) {
      const received = await stream.until(answer);
      expect(received.message.text).toContain(label === instant ? "hello from fake acp" : "Hello from late");
    }
    if (waiting || label === instant) {
      expect((await fetch(url + route, { headers, method: "POST", body: JSON.stringify(body) })).status).toBe(409);
    }
    await new Promise(resolve => setTimeout(resolve, 500));
    expect(stream.frames.filter(answer)).toHaveLength(waiting ? 1 : 0);
    expect(stream.frames.filter(f => card(f) && f.threadId === threadId && f.seq > ownerFrame.seq)).toHaveLength(0);
    const db = new DatabaseSync(join(dataDir, "messages.db"), { readOnly: true });
    try {
      expect(db.prepare("SELECT seq FROM owner_sends WHERE thread_id=? AND send_id LIKE 'signin-resume:%'").all(threadId))
        .toHaveLength(waiting || scenario === "second failure" ? 1 : 0);
    } finally { db.close(); }
    if (scenario === "unknown" || scenario === "metered" || scenario === "unverified") {
      const notice = await stream.until(f => f.threadId === threadId && f.seq > ownerFrame.seq && f.message?.tool?.ok);
      messages.push(notice.message);
      await act(async () => document.querySelector<HTMLDialogElement>("dialog[open]")!.close());
      await show();
      expect(node.textContent).toContain(scenario === "metered" ? "This engine charges per use" : "Your message was not sent again.");
      expect(node.querySelector('[role="alert"]')).toBeNull();
      const send = buttons().filter(b => b.textContent?.trim() === "Send again");
      expect(send).toHaveLength(1);
      await act(async () => send[0]!.click());
      expect(retry).toHaveBeenCalledOnce();
      await retry.mock.results[0]!.value;
      expect((await stream.until(answer)).message.text).toContain("Hello from late");
      expect(stream.frames.filter(answer)).toHaveLength(1);
    }
  } finally {
    if (!over) await render(null);
  }
}, 30000);
});

it("the Flux move reports an unsent message in the reader's language", async () => {
  const { setLocale } = await import("@/lib/i18n");
  try {
    await setLocale("es");
    env.api.mockResolvedValue({ bot, notice: "Scout now uses Fuigo on Flux. Your message was not sent again." });
    await render(card("first"));
    await click("Usar ahora con Flux Router");
    expect(env.dispatch).toHaveBeenCalledWith({ type: "error", message: "Scout ahora usa Fuigo en Flux. Tu mensaje no se ha vuelto a enviar." });
  } finally { await setLocale("en"); }
});

it("CA11 a bundled engine without an installer offers Flux setup without changing the bot", async () => {
  env.connected = false;
  engine.snapshot = { state: "unavailable" };
  available = [{ ...fuigo, enabled: true, snapshot: { state: "unavailable" } }];
  await render(h(NoEngines));
  await click("Open Flux Router");
  expect(env.dispatch).toHaveBeenCalledWith(expect.objectContaining({ type: "toggleAppSettings", open: true, section: "models" }));
  expect(env.start).not.toHaveBeenCalled();
  expect(node.textContent).toContain("fixture install");
});
it.each([false, true])("the signed-in card forwards reply proof and points to the message box when unsent (refresh fails %s)", async fails => {
  const { EngineChoice } = await import("./EngineChoice");
  const restore = installDOMHarness();
  try {
    let closed!: (value: unknown) => void;
    Object.assign(window.muragebox!, { localEngineLogin: {
      preview: async () => ({ ok: true, kind: "headless", label: "Claude", accountRoot: "" }),
      onClosed: (fn: typeof closed) => { closed = fn; return () => {}; }, onData: () => () => {},
      start: async () => {
        closed({ id: "session", result: "signed-in", replyProof: "fixture" });
        return { ok: true, id: "session" };
      },
    } });
    env.api.mockResolvedValue({ notice: "Your message was not sent again." });
    if (fails) env.refresh.mockRejectedValueOnce(new Error("Offline"));
    await render(h(EngineChoice, { bot, instance: engine, messageId: "line" }));
    await click("Use my Claude subscription");
    await act(async () => { await import("./EngineSignInDialog"); });
    expect(document.querySelector("[data-engine-signin-open]")).toBeNull();
    const posts = env.api.mock.calls.filter(([url]) => url === "/api/engine-signin-probe");
    expect(posts).toHaveLength(1);
    expect(env.refresh).toHaveBeenCalled();
    expect.soft(JSON.parse(posts[0][1].body)).toMatchObject({ messageId: "line", replyProof: "fixture" });
    expect(document.querySelector("[data-engine-signin-dialog]")?.textContent).toContain("message box");
  } finally { await render(null); restore(); }
});

it.each([undefined, "pinned"])("picker uses its scoped setter with thread %s", async threadId => {
  const pick = vi.fn(), noop = vi.fn();
  await render(h(ModelPickerDialog, { bot, threadId, shape: "columns", root: { current: node }, instances: [engine, fuigo], connections: [], loaded: true,
    error: "", fleetError: "", query: "", setQuery: noop, refreshing: false, refresh: async () => {}, prefs: { favorites: [], recent: [] },
    save: noop, pick, settings: noop, close: noop, selectedLabel: "", locked: false, elsewhere: false }));
  await click(instant);
  expect(pick).toHaveBeenCalledWith({ instanceId: "fuigo", model: "flux-auto" }, expect.any(Function), bot.engineRev);
  expect(env.api.mock.calls.some(([path]) => path.endsWith("/use-fuigo"))).toBe(false);
});

it("Inbox carries the waiting identity through the press", async () => {
  const user = { id: bot.id, name: bot.name, threadId: "pinned", messageId: "waiting" };
  await render(h(InboxEngineSignInRow, { engine: { name: engine.displayName, id: engine.instanceId, usedBy: [user] },
    fuigoReady: true, onUseFuigo: vi.fn(), onOpenModels: vi.fn(), onDone: vi.fn() }));
  await click(instant);
  expect(moveBody()).toEqual({ engineRev: 4, fluxAuto: true, inboxInstanceId: engine.instanceId, threadId: "pinned", messageId: "waiting" });
});

it("unsaved key recovery survives retry", async () => {
  env.connected = false;
  const message = "Could not save here. Remove the new key in the account.";
  env.start.mockResolvedValueOnce({ ok: false, code: "unsaved", message })
    .mockResolvedValueOnce({ ok: false, code: "cancelled", message: "Cancelled" });
  await render(card("waiting"));
  await click(instant);
  expect(node.querySelector('[role="alert"]')?.textContent).toContain(message);
  await click(instant);
  expect(node.querySelector('[role="alert"]')?.textContent).toContain(message);
  expect(env.api.mock.calls.some(([path]) => path.endsWith("/use-fuigo"))).toBe(false);
});

it.each(["deepseekAgent", "minimax", "grok", "openai-compat"])("key setup in the picker for %s", async kind => {
  const noop = vi.fn(), refresh = vi.fn(async () => {});
  engine = { ...setup(kind, kind === "deepseekAgent" ? "DeepSeek Harness" : "Service"), install: undefined };
  await render(h(ModelPickerDialog, { bot, shape: "columns", root: { current: node }, instances: [engine, fuigo], connections: [], loaded: true,
    error: "", fleetError: "", query: "", setQuery: noop, refreshing: false, refresh, prefs: { favorites: [], recent: [] },
    save: noop, pick: noop, settings: noop, close: noop, selectedLabel: "", locked: false, elsewhere: false }));
  const section = node.querySelector('[data-section="engine:agent"]')!;
  expect(section.textContent).not.toMatch(/your .* plan/i);
  if (kind === "deepseekAgent") expect(section.textContent).toContain("save your DeepSeek API key");
  const check = [...section.querySelectorAll("button")].find(b => /check again/i.test(b.textContent ?? ""));
  expect(check).toBeDefined();
  env.api.mockResolvedValue({ instances: [{ ...engine, snapshot: { state: "available", authenticated: true } }] });
  await act(async () => check!.click());
  expect(refresh).toHaveBeenCalledWith(true);
});

it.each([{ otherService: "all" as const }, { otherService: ["flux-auto"] }])("a listed gateway prevents instant use %j", async ({ otherService }) => {
  available = [{ ...fuigo, models: { ...fuigo.models, otherService } }];
  await render(card("waiting"));
  expect(button(instant)).toBeUndefined();
  expect(button("Use my Claude subscription")).toBeDefined();
  expect(node.querySelector('[data-engine-choices] [role="status"]')?.textContent).toMatch(/can’t confirm that Fuigo will use Flux Router.*gateway.*config\.toml.*FUIGO_API_BASE_URL/i);
});

it.each([undefined, "pinned"])("picker carries the press revision through browser sign-in, thread = %s", async threadId => {
  const pick = vi.fn(), noop = vi.fn();
  const view = (engineRev: number) => h(ModelPickerDialog, { bot: { ...bot, engineRev }, threadId, shape: "columns", root: { current: node }, instances: [engine, fuigo], connections: [], loaded: true,
    error: "", fleetError: "", query: "", setQuery: noop, refreshing: false, refresh: async () => {}, prefs: { favorites: [], recent: [] },
    save: noop, pick, settings: noop, close: noop, selectedLabel: "", locked: false, elsewhere: false });
  env.connected = false;
  const done = Promise.withResolvers<unknown>();
  env.start.mockImplementationOnce(() => done.promise);
  await render(view(4));
  await click(instant);
  await render(view(5));
  env.connected = true;
  await act(async () => done.resolve({ ok: true, status: { configured: true } }));
  expect(pick).toHaveBeenCalledWith({ instanceId: "fuigo", model: "flux-auto" }, expect.any(Function), 4);
});

it("a gateway discovered at the press leaves the card with a way to change it", async () => {
  env.api.mockRejectedValueOnce({ body: { code: "fuigo_unavailable", ownGateway: true } });
  await render(card("waiting"));
  await click(instant);
  expect(node.querySelector('[data-engine-choices] [role="alert"]')?.textContent).toMatch(/can’t confirm that Fuigo will use Flux Router.*gateway.*config\.toml.*FUIGO_API_BASE_URL.*not sent/i);
  expect(button(instant)).toBeUndefined();
  expect(button("Use my Claude subscription")).toBeDefined();
});

it.each([undefined, "chat"])("the picker sends the original revision on the scoped PATCH, thread = %s", async threadId => {
  const { ModelPicker } = await import("./ModelPicker");
  const real = await vi.importActual<typeof import("@/state/store")>("@/state/store");
  const restore = installDOMHarness();
  const writes: unknown[] = [];
  vi.stubGlobal("EventSource", class { close() {} });
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    if (init?.method === "PATCH") writes.push([String(input), JSON.parse(String(init.body))]);
    return Response.json({ bots: [], groups: [], instances: [], routines: [], webhooks: [], runs: [] });
  });
  const done = Promise.withResolvers<unknown>();
  env.connected = false;
  env.start.mockImplementationOnce(() => done.promise);
  function Picker({ revision }: { revision: number }) {
    env.dispatch.mockImplementation(real.useStore().dispatch);
    return h(ModelPicker, { bot: { ...bot, engineRev: revision }, threadId });
  }
  const view = (revision: number) => h(real.StoreProvider, null, h(Picker, { revision }));
  try {
    await render(view(4));
    await act(async () => node.querySelector<HTMLButtonElement>('[aria-haspopup="dialog"]')!.click());
    await act(async () => { await vi.dynamicImportSettled(); });
    await click(instant);
    await render(view(5));
    env.connected = true;
    await act(async () => done.resolve({ ok: true, status: { configured: true } }));
    expect(writes).toEqual([[threadId ? "/api/bots/bot/tasks/chat" : "/api/bots/bot", {
      modelSelection: { instanceId: "fuigo", model: "flux-auto" }, ifEngineRev: 4, ...(!threadId && { settingsScope: "defaults" }),
    }]]);
  } finally { await render(null); env.dispatch.mockReset(); restore(); }
});
