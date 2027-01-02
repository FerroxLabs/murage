// @vitest-environment jsdom
// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// q1026-browser-offer (B1, MAIN-RULING BROWSER SWARM n4:13493; DESIGN-JOURNEY-1024 sections 0C, 5, 7). Owners: these rows and the two UI
// pieces = q1026-browser-offer; the line and the grant are written by the server (witnesses O1-O2c in server/journey-ladder-1025-api.test.ts).
// U1: the request's server-written line under a mounted ChatView, with the one-click OK and the screen helper in the same row; U2: the
// per-bot switch "Can use your browser" on the real Browser page. Only the store hook and its api (the network) are replaced.
import { act, createElement as h } from "react";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { setLocale } from "../lib/i18n";
import "../lib/settings-copy";
import { cleanup, installDOMHarness, mount, settle } from "../testing/dom-harness";
import { initialState, type AppState, type Bot } from "../state/store";
import { teachConfig, teachGateOn } from "../testing/teach-gate-fixture";

const fixture = vi.hoisted(() => ({
  state: {} as AppState,
  dispatch: vi.fn(),
  api: vi.fn(async (path: string) => path === "/api/bots/dax/browser-extension"
    ? { profiles: [], bindings: [], helper: { running: false }, storeUrl: null }
    : {}),
}));
vi.mock("@/state/store", async (original) => ({
  ...(await original<typeof import("../state/store")>()),
  useStore: () => ({ state: fixture.state, dispatch: fixture.dispatch, refreshInstances: vi.fn(async () => {}), refreshAfterKey: vi.fn() }),
  useStoreActions: () => ({ dispatch: fixture.dispatch }),
  useStoreSelector: (select: (state: AppState) => unknown) => select(fixture.state),
  useStoreSnapshot: () => () => fixture.state,
  api: fixture.api,
}));
vi.mock("./DesktopCapabilities", async (original) => ({
  ...(await original<typeof import("./DesktopCapabilities")>()),
  useDesktopCapabilities: () => ({ ready: true, capabilities: { dictation: { available: false }, host: { platform: "darwin" } } }),
}));
vi.mock("./CallControls", () => ({ CallBarStrip: () => null, GroupCallButton: () => null, CallOverlaySlot: () => null, CallOverlay: () => null, CallButton: () => null, CallStatus: () => null }));
vi.mock("./ChatHeader", () => ({ ChatHeader: () => null }));
vi.mock("./PendingApprovalQueue", () => ({ PendingApprovalQueue: () => null }));
vi.mock("./PushToTalk", () => ({ PushToTalk: () => null, browserPushToTalkFacts: () => ({}) }));
const { ChatView } = await import("./ChatView");
const { default: BrowserPage } = await import("./settings/pages/BrowserPage");
const browserPageProps = { page: "browser", mode: "simple", desktop: true, cloud: false, anchor: null } as const;

const HELPER = "Includes your screen as a last resort.";
let restore: () => void;
beforeAll(() => {
  restore = installDOMHarness();
  Object.defineProperty(HTMLElement.prototype, "scrollTo", { configurable: true, value() {} });
  Object.defineProperty(HTMLElement.prototype, "scrollIntoView", { configurable: true, value() {} });
});
afterAll(() => { restore(); Reflect.deleteProperty(HTMLElement.prototype, "scrollTo"); Reflect.deleteProperty(HTMLElement.prototype, "scrollIntoView"); });
const daxWith = (extra: Record<string, unknown>, task: Record<string, unknown> = {}) => {
  const threadId = `t-${Math.random().toString(36).slice(2)}`;
  return { id: "dax", name: "Dax", threadId, color: "blue", title: "Dax", description: "", notifications: false, unread: false, activity: "idle", busy: false,
    tasks: [{ threadId, title: "Dax", createdAt: 1, ...task }], modelSelection: { instanceId: "engine", model: "m" }, messages: [], ...extra } as unknown as Bot;
};
beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  window.matchMedia = vi.fn().mockImplementation((media: string) => ({ matches: false, media, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }));
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("IntersectionObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { headers: { "Content-Type": "application/json" } })));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });
const patches = () => (fixture.api.mock.calls as unknown as [string, RequestInit | undefined][]).filter(([path, init]) => path === "/api/bots/dax" && init?.method === "PATCH").map(([, init]) => JSON.parse(String(init!.body)));
const click = async (element: Element | null) => { expect(element).not.toBeNull(); await act(async () => { (element as HTMLElement).click(); }); await settle(); };

it("U1 the offer line under the chat: one button that stores On, with the screen helper in the same row", async () => {
  const bot = daxWith({}, { routeLine: { state: "blocked", rung: 1, text: "shop.example blocks Dax's browser.", button: "let-use-browser", helper: HELPER } });
  fixture.state = { ...initialState, bots: [bot], instances: [], config: teachConfig(teachGateOn()) as AppState["config"] };
  const { container } = mount(h(ChatView, { bot }));
  const row = container.querySelector('[data-testid="browser-route-line"]');
  expect(row?.textContent ?? "", "U1 the request's line is not shown under the chat").toContain("shop.example blocks Dax's browser.");
  expect(row!.textContent, "U1 the button came without the screen helper").toContain(HELPER);
  expect(row!.querySelectorAll("button").length).toBe(1);
  await click(row!.querySelector('[data-testid="browser-route-line-offer"]'));
  expect(patches(), "U1 the button did not store On").toEqual([{ chrome: "on", via: "offer" }]);
});

it("U1b the confirmation's Undo puts the grant back to not decided", async () => {
  const bot = daxWith({ chrome: "on" }, { routeLine: { state: "granted", rung: 1, text: "Dax can now use your browser, and your screen as a last resort.", button: "undo" } });
  fixture.state = { ...initialState, bots: [bot], instances: [], config: teachConfig(teachGateOn()) as AppState["config"] };
  const { container } = mount(h(ChatView, { bot }));
  await click(container.querySelector('[data-testid="browser-route-line-undo"]'));
  expect(patches(), "U1b Undo did not clear the grant").toEqual([{ chrome: null }]);
});

it("U2 Settings > Browser: each bot has one switch Can use your browser; unset shows Off with both helpers, a click stores On, On flips to Off", async () => {
  const unset = daxWith({});
  fixture.state = { ...initialState, bots: [unset], instances: [], config: teachConfig(teachGateOn()) as AppState["config"] };
  const first = mount(h(BrowserPage, browserPageProps));
  await settle();
  await click(Array.from(first.container.querySelectorAll("button")).find(button => button.textContent?.trim() === "1 bot") ?? null);
  const row = first.container.querySelector('[data-testid="browser-grant-dax"]');
  expect(row?.textContent ?? "", "U2 no per-bot switch on the page").toContain("Can use your browser");
  expect(row!.textContent).toContain("Dax asks the first time a site needs it.");
  expect(row!.textContent, "U2 the switch came without the screen helper").toContain(HELPER);
  const control = row!.querySelector('button[role="switch"]');
  expect(control?.getAttribute("aria-checked")).toBe("false");
  await click(control);
  expect(patches(), "U2 the switch did not store On").toEqual([{ chrome: "on" }]);
  first.unmount();
  fixture.api.mockClear();
  fixture.state = { ...fixture.state, bots: [daxWith({ chrome: "on" })] };
  const second = mount(h(BrowserPage, browserPageProps));
  await settle();
  await click(Array.from(second.container.querySelectorAll("button")).find(button => button.textContent?.trim() === "1 bot") ?? null);
  const on = second.container.querySelector('[data-testid="browser-grant-dax"] button[role="switch"]');
  expect(on?.getAttribute("aria-checked")).toBe("true");
  await click(on);
  // Off goes through the route the paired phone may use too (POST browser-off), never the desktop-only PATCH (Astra r3 p1).
  const writes = (fixture.api.mock.calls as unknown as [string, RequestInit | undefined][])
    .filter(([path, init]) => path.startsWith("/api/bots/dax") && init?.method && init.method !== "GET")
    .map(([path, init]) => `${init?.method} ${path}`);
  expect(writes, "U2 the switch did not turn Off through the phone-safe route").toEqual(["POST /api/bots/dax/browser-off"]);
});

it("opens the Browser grant with a German accessible name and stores the same grant", async () => {
  await setLocale("de");
  try {
    fixture.state = { ...initialState, bots: [daxWith({})], instances: [], config: teachConfig(teachGateOn()) as AppState["config"] };
    const { container } = mount(h(BrowserPage, browserPageProps));
    await settle();
    await click(Array.from(container.querySelectorAll("button")).find(button => button.textContent?.trim() === "1 Bot") ?? null);
    const row = container.querySelector('[data-testid="browser-grant-dax"]');
    const control = row?.querySelector('button[role="switch"]');
    expect(control?.getAttribute("aria-label")).toBe("Dax: Darf deinen Browser verwenden");
    await click(control ?? null);
    expect(patches()).toEqual([{ chrome: "on" }]);
  } finally {
    await setLocale("en");
  }
});
