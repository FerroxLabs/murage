// @vitest-environment jsdom
// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// murage-releases#17, MAIN-RULING 2026-12-02T12:16:16Z: an enabled OpenAI-compatible engine whose key is a Models
// connection counts as an engine for the No Engines wall, by the picker's rule (enabled, configured, a protocol the
// engine speaks). Through the production root (main.tsx: RootErrorBoundary around the real <App />) and its Shell, which
// raises the wall (App.tsx noEngines); only the app's context (store state, transport, surface answer, setup view, the
// terms gate's own screen and Today's data hooks) is a fixture. The Settings words are NOT preloaded here: the wall is a
// first-paint screen, and its setup card must load the words it draws (EngineSetup.tsx) or the whole app falls over. Every "absent" row is paired with a "present" row on the same fixture minus one fact, so a build that never
// draws the wall fails as surely as one that always does.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const fixture = vi.hoisted(() => ({
  instances: [] as unknown[], connections: [] as unknown[], store: null as unknown,
  receipt: null as { title: string; items: string[]; settingsSuccess: true } | null,
  sent: [] as unknown[],
}));
vi.mock("@/state/store", async (original) => {
  const real = await original<typeof import("@/state/store")>();
  // One store value per mount, as the real provider keeps one between renders.
  const store = () => (fixture.store ??= {
    state: { ...real.initialState, connected: true, hydrated: true, templates: [], bots: [], groups: [], selectedId: null, instances: fixture.instances, deletionNote: fixture.receipt },
    dispatch: (action: unknown) => { fixture.sent.push(action); }, refreshInstances: async () => {}, flushBotPatches: async () => {},
  });
  return {
    ...real,
    StoreProvider: ({ children }: { children: unknown }) => children,
    useStore: () => store(),
    api: vi.fn(async (path: string) => {
      if (path === "/api/provider-connections") return { connections: fixture.connections, storage: "encrypted" };
      return {};
    }),
  };
});
vi.mock("@/lib/use-surface", async (original) => ({ ...(await original<typeof import("@/lib/use-surface")>()), useOwnersComputer: () => true, useDesktopSurface: () => true }));
vi.mock("@/components/FirstRunChrome", async (original) => ({ ...(await original<typeof import("@/components/FirstRunChrome")>()), useSetupView: () => ({ view: { firstRun: false, steps: [], conversationLive: false, next: null, signedOutAgents: [] }, refresh: () => {} }) }));
// The terms gate's own screen is not under test: it lets the shell through, as it does once the terms are accepted.
vi.mock("@/components/TermsGate", () => ({ TermsGate: ({ children }: { children: unknown }) => children }));
vi.mock("@/components/cloud/OwnerCodeDialog", () => ({ OwnerCodeDialog: () => null }));
vi.mock("@/components/UpdateBanner", () => ({ UpdateBanner: () => null }));
vi.mock("@/components/DesktopCapabilities", async (original) => ({ ...(await original<typeof import("@/components/DesktopCapabilities")>()), DesktopCapabilitiesProvider: ({ children }: { children: unknown }) => children }));
vi.mock("@/components/shell/shell-nav", async (original) => ({ ...(await original<typeof import("@/components/shell/shell-nav")>()), useShellNav: () => new Proxy({}, { get: () => vi.fn() }) }));
vi.mock("@/components/today/use-worth-a-look", async (original) => ({ ...(await original<typeof import("@/components/today/use-worth-a-look")>()), useWorthALook: () => ({ reconnect: [], handoffs: [] }) }));
vi.mock("@/components/today/use-today-view", async (original) => ({ ...(await original<typeof import("@/components/today/use-today-view")>()), useTodayView: () => ({ view: "calm", set: vi.fn() }) }));
vi.mock("@/components/today/use-engine-health", async (original) => ({ ...(await original<typeof import("@/components/today/use-engine-health")>()), useEngineReading: () => ({ engine: null }), useEngineHealthAnswer: () => null }));
vi.mock("@/components/shell/lane-slots", async (original) => ({ ...(await original<typeof import("@/components/shell/lane-slots")>()), ClientsCard: () => null, MonthCard: () => null, useClientsTag: () => null, useMonthTag: () => null }));
vi.mock("@/lib/connectivity", async (original) => ({ ...(await original<typeof import("@/lib/connectivity")>()), useConnectivity: () => ({ online: true }) }));
vi.mock("@/lib/connected-apps-preload", async (original) => ({ ...(await original<typeof import("@/lib/connected-apps-preload")>()), cachedConnectorStatus: () => null, preloadConnectedApps: async () => undefined }));

const WALL = "Install an AI engine to get started";
// The production root's screen when a render throws (RootErrorBoundary.tsx).
const CRASH = "Murage hit an error and stopped drawing";
const engine = (driverKind: string, displayName: string, patch: Record<string, unknown> = {}) => ({
  instanceId: `fixture-${driverKind}`, driverKind, displayName, enabled: true,
  // What a key-less engine reports (server/drivers/openai-chat.ts: unavailable, no models of its own).
  snapshot: { state: "unavailable", reason: "No API key yet. Add one in Settings → API keys." },
  models: { default: "", options: [] }, ...patch,
});
const compat = (patch: Record<string, unknown> = {}) => engine("openai-compat", "OpenAI-compatible", { install: { docsUrl: "https://router.invalid/keys" }, ...patch });
const cli = () => engine("qwenAgent", "Qwen Code", { install: { docsUrl: "https://cli.invalid/install" } });
const keyConnection = {
  id: "fixture-router", preset: "openrouter", label: "Fixture router", enabled: true, revision: "r1", baseUrl: "https://router.invalid/api/v1",
  protocol: "openai", configured: true, state: "catalog-ready", catalog: { models: [], stale: false },
};

let root: Root, host: HTMLElement;
let App: typeof import("@/App").default;
let RootErrorBoundary: typeof import("./RootErrorBoundary").RootErrorBoundary;
beforeEach(async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  vi.stubGlobal("fetch", vi.fn(async () => { throw new TypeError("offline"); }));
  vi.spyOn(HTMLElement.prototype, "getClientRects").mockReturnValue([{ width: 100, height: 20 }] as unknown as DOMRectList);
  ({ default: App } = await import("@/App"));
  ({ RootErrorBoundary } = await import("./RootErrorBoundary"));
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
}, 60_000);
afterEach(async () => {
  await act(async () => root.unmount());
  document.body.replaceChildren();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  fixture.receipt = null;
  fixture.sent = [];
});
/** Mounts the app and lets the Models connections read answer. */
const wall = async (instances: unknown[], connections: unknown[]) => {
  Object.assign(fixture, { instances, connections, store: null });
  await act(async () => { root.render(createElement(RootErrorBoundary, null, createElement(App))); });
  // The wall loads first, then its setup card loads the Settings words in an effect.
  await act(async () => { await vi.dynamicImportSettled(); });
  await act(async () => { await vi.dynamicImportSettled(); });
  return document.body.textContent ?? "";
};

describe("#17 the No Engines wall and an OpenAI-compatible engine on a Models key", () => {
  it("a Models connection supplies its key: no wall", async () => {
    const text = await wall([compat(), cli()], [keyConnection]);
    expect(text).not.toContain(CRASH);
    expect(text).not.toContain(WALL);
  });

  it("no matching Models connection: the wall stays, its card asks for a key", async () => {
    const text = await wall([compat(), cli()], [{ ...keyConnection, enabled: false }, { ...keyConnection, id: "fixture-claude-only", preset: "anthropic", protocol: "anthropic" }]);
    expect(text).not.toContain(CRASH);
    expect(text).toContain(WALL);
    expect(text).toContain("OpenAI-compatible needs an API key. Add one in Settings → API keys.");
  });

  it("the engine is switched off: a Models key does not lift the wall", async () => {
    const text = await wall([compat({ enabled: false }), cli()], [keyConnection]);
    expect(text).not.toContain(CRASH);
    expect(text).toContain(WALL);
  });

  it("control: an engine that installs is not lifted by a Models key", async () => {
    const text = await wall([cli()], [keyConnection]);
    expect(text).not.toContain(CRASH);
    expect(text).toContain(WALL);
  });
});


it("R5b A10 shows the confirmed Settings delete when no conversation remains", async () => {
  const receipt = { title: "Moss is deleted for good", items: [], settingsSuccess: true as const };
  fixture.receipt = receipt;
  const text = await wall([compat(), cli()], [keyConnection]);
  expect(text).not.toContain(CRASH);
  expect(text).not.toContain(WALL);
  const toast = host.querySelector('[data-settings-delete-toast]');
  expect(toast).not.toBeNull();
  expect(toast?.textContent).toContain(receipt.title);
  expect(toast?.querySelectorAll("button")).toHaveLength(1);
  await act(async () => { toast!.querySelector("button")!.click(); });
  expect(fixture.sent).toContainEqual({ type: "deletionNote", note: null, previous: receipt });
});
