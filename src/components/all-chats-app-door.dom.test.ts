// @vitest-environment jsdom
// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// H45 (CHATS-FINDABILITY-DESIGN 3.1, SITES.md App.tsx:219): the App's own door into All chats (the phone tab bar, App.tsx
// openDoor) reaching an All chats page that is already open starts a fresh view: a filter set by hand on the open page goes.
// Through the real <App />, which draws the All chats page itself, the real phone tab and the real reducer; only the app's
// context (store holder, transport, surface answer, setup view, terms gate, Today's data hooks) is a fixture, as in
// gh17-no-engines-wall.dom.test.ts.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const fixture = vi.hoisted(() => ({ store: null as unknown as { state: Record<string, unknown>; dispatch: (action: unknown) => void }, api: [] as string[] }));
vi.mock("@/state/store", async (original) => {
  const real = await original<typeof import("@/state/store")>();
  const engine = { instanceId: "fixture-cli", driverKind: "qwenAgent", displayName: "Fixture engine", enabled: true, snapshot: { state: "ready" }, models: { default: "m", options: [{ id: "m" }] } };
  const store = () => (fixture.store ??= {
    // An All chats page opened by a palette search: the scope carries a query and no bot or channel.
    state: real.reducer({ ...real.initialState, connected: true, hydrated: true, templates: [], bots: [], groups: [], selectedId: null, instances: [engine] } as never, { type: "showAllChats", query: "austin lease" }) as never,
    // The real reducer behind the store's dispatch, as the provider runs it.
    dispatch: (action: unknown) => { fixture.store.state = real.reducer(fixture.store.state as never, action as never) as never; },
  });
  return {
    ...real,
    StoreProvider: ({ children }: { children: unknown }) => children,
    useStore: () => store(),
    useStoreActions: () => ({ dispatch: store().dispatch }),
    api: vi.fn(async (path: string) => { fixture.api.push(path); return path.startsWith("/api/chats") ? { hits: [] } : {}; }),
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


let root: Root, host: HTMLElement;
let App: typeof import("@/App").default;
beforeEach(async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  vi.stubGlobal("fetch", vi.fn(async () => { throw new TypeError("offline"); }));
  vi.spyOn(HTMLElement.prototype, "getClientRects").mockReturnValue([{ width: 100, height: 20 }] as unknown as DOMRectList);
  ({ default: App } = await import("@/App"));
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
}, 60_000);
afterEach(async () => {
  await act(async () => root.unmount());
  document.body.replaceChildren();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});
const settle = async () => { for (let i = 0; i < 8; i++) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)); }); };
const draw = async () => { await act(async () => { root.render(createElement(App)); }); await settle(); };
const chip = (name: string) => Array.from(document.querySelectorAll<HTMLButtonElement>("button[aria-pressed]")).find((b) => b.textContent === name);

it("App phone tab Chats onto an open query-scoped All chats page drops the filter set by hand", async () => {
  await draw();
  expect(chip("Unread"), "the All chats page App draws").toBeDefined();
  // A tap moves focus to the chip (off the search box, whose focus hides the phone tab bar for the keyboard).
  await act(async () => { chip("Unread")!.focus(); chip("Unread")!.click(); }); await settle();
  expect(chip("Unread")!.getAttribute("aria-pressed")).toBe("true");
  const tab = document.querySelector<HTMLButtonElement>('[data-phone-tabs] button[data-phone-tab="chats"]');
  expect(tab, "the phone tab bar App draws on All chats").not.toBeNull();
  await act(async () => { tab!.click(); });
  await draw();
  expect(fixture.store.state.activeView).toBe("all-chats");
  expect(chip("Unread")!.getAttribute("aria-pressed")).toBe("false");
  const last = fixture.api.filter((url) => url.startsWith("/api/chats?")).at(-1) ?? "";
  expect(last).not.toContain("unread=1");
  expect(last).not.toContain("q=austin");
});
