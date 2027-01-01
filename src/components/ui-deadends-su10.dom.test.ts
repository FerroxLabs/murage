// @vitest-environment jsdom
// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// SU10 (SWEEP-1210 uideadend): with no usable engine (one engine, available but with no default model, NOT switched off by hand) the
// real <App /> replaced the open chat with "Install an AI engine to get started", so its transcript could not be read. Through the
// production root (the same fixture set as star-ask-open-chat.dom.test.ts: only the app's context is a fixture), an open chat must stay
// on screen, its transcript readable, with one notice line and a door to Engines.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppState } from "../state/store";

const fixture = vi.hoisted(() => ({ state: null as unknown as AppState, dispatch: vi.fn(), cloud: false, desktop: true }));
vi.mock("@/state/store", async (original) => {
  const real = await original<typeof import("@/state/store")>();
  return {
    ...real,
    StoreProvider: ({ children }: { children: unknown }) => children,
    useStore: () => ({ state: fixture.state, dispatch: fixture.dispatch, refreshInstances: async () => {}, refreshAfterKey: () => {}, flushBotPatches: async () => {} }),
    useStoreActions: () => ({ dispatch: fixture.dispatch }),
    useStoreSelector: (select: (state: AppState) => unknown) => select(fixture.state),
    useStoreSnapshot: () => () => fixture.state,
    api: vi.fn(async () => ({ connections: [], outcomes: [], items: [], bots: [], templates: [] })),
  };
});
vi.mock("@/lib/use-surface", async (original) => ({ ...(await original<typeof import("@/lib/use-surface")>()), useOwnersComputer: () => fixture.desktop, useDesktopSurface: () => fixture.desktop }));
vi.mock("@/components/FirstRunChrome", async (original) => ({ ...(await original<typeof import("@/components/FirstRunChrome")>()), useSetupView: () => ({ view: { firstRun: false, steps: [], conversationLive: false, next: null, signedOutAgents: [] }, refresh: () => {} }) }));
vi.mock("@/lib/cloud-workspace", async (original) => ({ ...(await original<typeof import("@/lib/cloud-workspace")>()), isCloudHome: () => fixture.cloud, isCloudOrigin: () => fixture.cloud }));
// The terms gate's own screen is not under test: it lets the shell through, as it does once the terms are accepted.
vi.mock("@/components/TermsGate", () => ({ TermsGate: ({ children }: { children: unknown }) => children }));
vi.mock("@/components/cloud/OwnerCodeDialog", () => ({ OwnerCodeDialog: () => null }));
vi.mock("@/components/UpdateBanner", () => ({ UpdateBanner: () => null }));
vi.mock("@/components/InstallPrompt", () => ({ InstallPrompt: () => null }));
vi.mock("@/components/DesktopCapabilities", async (original) => ({
  ...(await original<typeof import("@/components/DesktopCapabilities")>()),
  DesktopCapabilitiesProvider: ({ children }: { children: unknown }) => children,
  useDesktopCapabilities: () => ({ ready: true, capabilities: { dictation: { available: false }, host: { platform: "darwin" } } }),
}));
// The chat's header, call strip, approval queue and push-to-talk are not under test (as in ChatView.teach-card.dom.test.ts).
vi.mock("@/components/CallControls", () => ({ CallBarStrip: () => null, GroupCallButton: () => null, CallOverlaySlot: () => null, CallOverlay: () => null, CallButton: () => null, CallStatus: () => null }));
vi.mock("@/components/ChatHeader", () => ({ ChatHeader: () => null }));
vi.mock("@/components/PendingApprovalQueue", () => ({ PendingApprovalQueue: () => null }));
vi.mock("@/components/PushToTalk", () => ({ PushToTalk: () => null, browserPushToTalkFacts: () => ({}) }));
vi.mock("@/components/shell/shell-nav", async (original) => ({ ...(await original<typeof import("@/components/shell/shell-nav")>()), useShellNav: () => new Proxy({}, { get: () => vi.fn() }) }));
vi.mock("@/lib/connectivity", async (original) => ({ ...(await original<typeof import("@/lib/connectivity")>()), useConnectivity: () => ({ online: true }) }));
vi.mock("@/lib/connected-apps-preload", async (original) => ({ ...(await original<typeof import("@/lib/connected-apps-preload")>()), cachedConnectorStatus: () => null, preloadConnectedApps: async () => undefined }));


let root: Root;
let host: HTMLElement;
let App: typeof import("@/App").default;
const INSTALL = "Install an AI engine";
const bot = { id: "atlas", name: "Atlas", threadId: "atlas-thread", color: "blue", title: "Atlas", description: "", notifications: false, unread: false,
  activity: "idle", busy: false, tasks: [], modelSelection: { instanceId: "engine", model: "m" },
  messages: [{ id: "m1", at: 1, role: "user", kind: "text", text: "the old question" }, { id: "m2", at: 2, role: "bot", kind: "text", text: "the old answer worth rereading" }] };
// Not switched off by hand: enabled, available, but no default model (App.tsx noEngines).
const unusable = { id: "engine", name: "Engine", kind: "claude", enabled: true, snapshot: { state: "available" }, models: { default: "", available: [] } };

beforeEach(async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  Object.assign(fixture, { cloud: false, desktop: true });
  fixture.dispatch = vi.fn();
  vi.stubGlobal("fetch", vi.fn(async () => { throw new TypeError("offline"); }));
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("IntersectionObserver", class { observe() {} unobserve() {} disconnect() {} });
  window.matchMedia = vi.fn().mockImplementation((media: string) => ({ matches: false, media, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }));
  Object.defineProperty(HTMLElement.prototype, "scrollTo", { configurable: true, value() {} });
  Object.defineProperty(HTMLElement.prototype, "scrollIntoView", { configurable: true, value() {} });
  vi.spyOn(HTMLElement.prototype, "getClientRects").mockReturnValue([{ width: 100, height: 20 }] as unknown as DOMRectList);
  (window as unknown as { muragebox: unknown }).muragebox = { openExternal: vi.fn(async () => true) };
  localStorage.clear();
  vi.resetModules();
  const real = await import("@/state/store");
  fixture.state = { ...real.initialState, connected: true, hydrated: true, templates: [], groups: [], instances: [unusable], selectedId: "atlas", activeView: "chat", bots: [bot] } as unknown as AppState;
  ({ default: App } = await import("@/App"));
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
}, 60_000);

afterEach(async () => {
  await act(async () => root.unmount());
  document.body.replaceChildren();
  delete (window as unknown as { muragebox?: unknown }).muragebox;
  Reflect.deleteProperty(HTMLElement.prototype, "scrollTo");
  Reflect.deleteProperty(HTMLElement.prototype, "scrollIntoView");
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});
const render = async () => {
  await act(async () => { root.render(createElement(App)); });
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)); });
};

describe("SU10 no usable engine never hides the open conversation", () => {
  it("an open chat stays readable with one notice line and Open Engines; the install screen does not replace it", async () => {
    await render();
    expect(document.body.textContent).not.toContain("Your conversations are all here.");
    fixture.state.config = { language: "en" } as AppState["config"];
    await render();
    expect(document.body.textContent).toContain("the old answer worth rereading");
    expect(document.body.textContent).not.toContain(INSTALL);
    const notice = [...document.querySelectorAll('[role="status"]')].find((node) => node.textContent?.includes("Your conversations are all here."));
    expect(notice?.textContent).toContain("No AI engine can answer right now");
    expect(notice?.querySelector("button")?.textContent).toBe("Open Engines");
  });

});

it.each([
  [1, true, "1 message from the backup couldn't be restored."],
  [3, false, "3 messages from the backup couldn't be restored."],
] as const)("shows the restore omission and list for %i missing messages", async (count, off, expected) => {
  fixture.state.config = { language: "en", restoreMessages: { count, incomplete: false } } as unknown as AppState["config"];
  if (off) fixture.state.instances = fixture.state.instances.map(instance => ({ ...instance, enabled: false }));
  await render();
  const notice = [...document.querySelectorAll('[role="status"]')].find(node => node.textContent?.includes("Open Engines"));
  expect(notice?.textContent).toContain(expected);
  expect(notice?.textContent).toContain("restore-review.json");
  expect(notice?.textContent).not.toContain("Your conversations are all here.");
  expect(document.body.textContent).toContain("the old answer worth rereading");
});
