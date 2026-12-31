// @vitest-environment jsdom
// MAIN-RULING 2026-12-08 :18599 (Sean-Mac canary on build #3 24ddcc9c43): the star ask opened as a modal over the open chat
// between turns and swallowed the typed message ("message never reached the app"). Through the production root: the real
// <App /> with its real Shell (the terms gate lets it through, as once the terms are accepted), which mounts the real ChatView
// and its real Composer for the selected bot; the real shared star state in this window's storage and the real turn counter
// the store calls (noteStarTurn). Only the app's context (store state and dispatch, surface answer, setup view, Cloud check,
// the chat header, call strip and approval queue) is a fixture. The owner types, the turn ends, Enter: the message must reach
// the store, with nothing put over the chat.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { press } from "../testing/dom-harness";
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
vi.mock("@/lib/connectivity", async (original) => ({ ...(await original<typeof import("@/lib/connectivity")>()), useConnectivity: () => "online" }));
vi.mock("@/lib/connected-apps-preload", async (original) => ({ ...(await original<typeof import("@/lib/connected-apps-preload")>()), cachedConnectorStatus: () => null, preloadConnectedApps: async () => undefined }));

const DAY = 24 * 60 * 60 * 1000;
const START = new Date(2026, 10, 20, 10, 0, 0).getTime();
const TYPED = "the next message";

let root: Root;
let host: HTMLElement;
let App: typeof import("@/App").default;
let star: typeof import("@/lib/star-prompt");
let drafts: typeof import("@/lib/drafts");

const bot = (busy: boolean) => ({
  id: "atlas", name: "Atlas", threadId: "atlas-thread", color: "blue", title: "Atlas", description: "", notifications: false, unread: false,
  activity: busy ? "working" : "idle", busy, tasks: [], modelSelection: { instanceId: "engine", model: "m" }, messages: [],
});
const chat = (busy: boolean) => {
  fixture.state = { ...fixture.state, bots: [bot(busy)] as unknown as AppState["bots"] };
};
async function render() {
  await act(async () => { root.render(createElement(App)); });
  // Past build #3's 300 ms wait before the modal went up, and the count read.
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 400)); });
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
}
const composer = () => document.querySelector<HTMLTextAreaElement>("textarea");
/** Any dialog at all: build #3 mounted its star ask as [role=dialog][aria-modal=true] over the app. */
const modal = () => document.querySelector<HTMLElement>("[role=dialog], [aria-modal=true]");
const sends = () => fixture.dispatch.mock.calls.map(([action]) => action as { type: string; text?: string }).filter((action) => action.type === "send");
async function type(text: string) {
  const box = composer()!;
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
  await act(async () => { box.focus(); setter.call(box, text); box.dispatchEvent(new Event("input", { bubbles: true })); });
}

beforeEach(async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  Object.assign(fixture, { cloud: false, desktop: true });
  fixture.dispatch = vi.fn();
  vi.spyOn(Date, "now").mockImplementation(() => START);
  vi.stubGlobal("fetch", vi.fn(async () => { throw new TypeError("offline"); }));
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("IntersectionObserver", class { observe() {} unobserve() {} disconnect() {} });
  window.matchMedia = vi.fn().mockImplementation((media: string) => ({ matches: false, media, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }));
  Object.defineProperty(HTMLElement.prototype, "scrollTo", { configurable: true, value() {} });
  Object.defineProperty(HTMLElement.prototype, "scrollIntoView", { configurable: true, value() {} });
  vi.spyOn(HTMLElement.prototype, "getClientRects").mockReturnValue([{ width: 100, height: 20 }] as unknown as DOMRectList);
  (window as unknown as { muragebox: unknown }).muragebox = { openExternal: vi.fn(async () => true) };
  // Day 20 of use, the last turn went well; each row sets the task count.
  localStorage.clear();
  localStorage.setItem("murage.starPrompt.v1", JSON.stringify({ days: ["2026-11-01"], firstSeen: START - 20 * DAY, lastTurnOk: true, okTasks: 2, starred: false, off: false }));
  vi.resetModules();
  const real = await import("@/state/store");
  fixture.state = { ...real.initialState, config: { profile: { subject: "owner" } }, connected: true, hydrated: true, templates: [], groups: [], instances: [], selectedId: "atlas", activeView: "chat", bots: [] } as unknown as AppState;
  ({ default: App } = await import("@/App"));
  star = await import("@/lib/star-prompt");
  drafts = await import("@/lib/drafts");
  drafts.setDraftSubject("owner");
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
}, 60_000);

afterEach(async () => {
  await act(async () => root.unmount());
  document.body.replaceChildren();
  delete (window as unknown as { muragebox?: unknown }).muragebox;
  delete (window as unknown as { muragecloud?: unknown }).muragecloud;
  Reflect.deleteProperty(HTMLElement.prototype, "scrollTo");
  Reflect.deleteProperty(HTMLElement.prototype, "scrollIntoView");
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("shows a waiting update as soon as the first-start card closes without a button press", async () => {
  const update = { status: "downloaded", version: "9.9.8", installMode: "restart" };
  Object.assign(window.muragebox!, { updater: { onState(report: (value: unknown) => void) { report(update); return () => {}; } } });
  const show = async (settled: boolean) => {
    chat(false);
    const setup = { step: "hello", variant: "welcome", key: "hello:welcome", settled };
    fixture.state.bots[0]!.messages = [{ id: "welcome", role: "bot", kind: "options", at: START, card: { title: "Setup", options: [], setup } }] as never;
    await render();
  };
  await show(false);
  expect(host.querySelector('[data-testid="update-indicator"], [data-testid="update-button"]')).not.toBeNull();
  expect(host.querySelector('[data-testid="update-popup"]')).toBeNull();
  await show(true);
  expect(host.querySelector('[data-testid="update-popup"]')?.textContent ?? "").toContain(update.version);
});

describe("MAIN-RULING :18599: nothing opens over the open chat between turns; the typed message reaches the app", () => {
  // The turn that ends is the one that met every show rule on build #3: the 3rd good task (desktop), the 5th (Cloud home, D).
  it.each([
    ["desktop", false, 2],
    ["Cloud home", true, 4],
  ] as const)("%s: the owner types during a turn, the turn ends (the store counts it), Enter sends the message", async (_label, cloud, before) => {
    Object.assign(fixture, { cloud, desktop: !cloud });
    if (cloud) {
      // A Cloud window that says it is not a store build (a window that does not say counts as one and was never asked).
      delete (window as unknown as { muragebox?: unknown }).muragebox;
      (window as unknown as { muragecloud: unknown }).muragecloud = { openExternal: async () => true, storeBuild: false };
    }
    localStorage.setItem("murage.starPrompt.v1", JSON.stringify({ ...JSON.parse(localStorage.getItem("murage.starPrompt.v1")!), okTasks: before }));
    chat(true);
    await render();
    expect(composer()).not.toBeNull();
    await type(TYPED);
    // The turn ends: the store's own call (on a Cloud home knownComputer() is not true), then the chat goes idle.
    star.noteStarTurn({ type: "turn.completed", ok: true }, cloud ? undefined : true, false);
    chat(false);
    await render();
    expect(star.getStarState().okTasks).toBe(before + 1);
    expect(modal()).toBeNull();
    expect(document.activeElement).toBe(composer());
    expect(document.body.textContent).not.toMatch(/one thing we ask|early backers|best hire|Star Murage on GitHub/);
    expect(composer()!.value).toBe(TYPED);
    press("Enter", composer()!);
    // The draft journal is written and read back (lib/drafts.ts verify window) before the send is dispatched.
    for (let i = 0; i < 3; i += 1) await act(async () => { await new Promise((resolve) => setTimeout(resolve, drafts.DRAFT_VERIFY_WINDOW_MS * 3)); });
    expect(sends().map((action) => action.text)).toEqual([TYPED]);
  });
});
