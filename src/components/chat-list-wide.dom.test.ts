// @vitest-environment jsdom
// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// H45 item 7 (CHATS-FINDABILITY-DESIGN 2.2-2.4, page q1026-chatsfind-r7/PAGE-H45.md W7a-W7f): the chat list's Wide
// (docked) mode through the real <App />: its real Shell, ChatHeader, ChatView, TaskPicker and the dock slot App draws,
// the real reducer behind dispatch, real localStorage and the real chats generation (src/lib/chats-gen.ts, the function
// the stream's chats.forgot frame calls, store.tsx). Only /api (the server) and the app's context hooks are fixtures, as in
// all-chats-app-door.dom.test.ts and star-ask-open-chat.dom.test.ts. jsdom has no layout, so the chat pane's width is a
// fixture: the <main> takes the pane less the docked column, as the shell's flex row does.
import { act, createElement } from "react";
import { SETTINGS_FRAME_KEY } from "@/lib/settings-frame";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const fixture = vi.hoisted(() => ({
  store: null as unknown as { state: Record<string, unknown>; dispatch: (action: unknown) => void },
  initial: null as unknown as Record<string, unknown>,
  server: { gen: { epoch: "e1", rev: 1 }, snippets: {} as Record<string, string>, hits: [] as Array<Record<string, unknown>> },
  api: [] as string[],
  actions: [] as Array<{ type: string; threadId?: string }>,
  live: null as null | { onHello?: (resumed: boolean, gen: unknown) => void; onFrame?: (frame: Record<string, unknown>, delivery?: { replayed?: boolean }) => void },
}));
// Every React commit, read before that commit's passive effects run (React calls the devtools hook after the layout phase):
// a render that shows a held hit for one commit, before chat-previews.ts's invalidation effect strips it, is seen here.
vi.hoisted(() => {
  const read = () => document.querySelector('section[aria-label="Matches in messages"]')?.textContent ?? "";
  (globalThis as Record<string, unknown>).__REACT_DEVTOOLS_GLOBAL_HOOK__ = { isDisabled: false, supportsFiber: true, renderers: new Map(), inject: () => 1, checkDCE() {},
    onScheduleFiberRoot() {}, onCommitFiberUnmount() {}, onPostCommitFiberRoot() {}, setStrictMode() {},
    onCommitFiberRoot() { const seen = (globalThis as { __chatsfindCommits?: string[] | null }).__chatsfindCommits; if (seen) seen.push(read()); } };
});
// The stream itself is the fixture: the real StoreProvider's handlers (store.tsx onHello/onFrame) are captured, not stubbed.
vi.mock("@/lib/live-events", async (original) => ({
  ...(await original<typeof import("@/lib/live-events")>()),
  ensureDesktopSurfaceSecret: async () => "",
  openLiveEvents: (options: NonNullable<typeof fixture.live>) => { fixture.live = options; return Object.assign(() => {}, { wake() {} }); },
}));
vi.mock("@/state/store", async (original) => {
  const real = await original<typeof import("@/state/store")>();
  const store = () => (fixture.store ??= {
    state: fixture.initial,
    dispatch: (action: unknown) => { fixture.actions.push(action as never); fixture.store.state = real.reducer(fixture.store.state as never, action as never) as never; },
  });
  return {
    ...real,
    StoreProvider: ({ children }: { children: unknown }) => children,
    useStore: () => ({ ...store(), refreshInstances: async () => {}, refreshAfterKey: () => {}, flushBotPatches: async () => {} }),
    useStoreActions: () => ({ dispatch: store().dispatch }),
    useStoreSelector: (select: (state: unknown) => unknown) => select(store().state),
    useStoreSnapshot: () => () => store().state,
    // The server: /api/chats answers the held threads with the snippets it has now (a forgotten line is gone from it).
    api: vi.fn(async (path: string) => {
      fixture.api.push(path);
      if (path.startsWith("/api/chats")) {
        const ids = decodeURIComponent(/[?&]threads=([^&]*)/.exec(path)?.[1] ?? "").split(",").filter(Boolean);
        const chats = ids.map((threadId) => ({ threadId, title: threadId, createdAt: 1, lastActivityAt: 2, snippet: fixture.server.snippets[threadId], lastRole: "assistant" }));
        return { gen: { ...fixture.server.gen }, chats, next: null, total: chats.length };
      }
      if (path === "/api/bots/ann/access") return { accounts: [], pending: [], catalog: [], policy: { mode: "restricted", allowWrites: false, grants: [], requests: [] } };
      if (path.startsWith("/api/folder-trust?")) return { gated: false, sources: [], record: null };
      // The message search answers with the hits it has now (the chats view drops a forgotten line).
      if (path.startsWith("/api/search")) return { gen: { ...fixture.server.gen }, hits: fixture.server.hits.map((hit) => ({ ...hit })), next: null };
      return { connections: [], outcomes: [], items: [], bots: [], templates: [] };
    }),
  };
});
vi.mock("@/lib/use-surface", async (original) => ({ ...(await original<typeof import("@/lib/use-surface")>()), useOwnersComputer: () => true, useDesktopSurface: () => true }));
vi.mock("@/components/FirstRunChrome", async (original) => ({ ...(await original<typeof import("@/components/FirstRunChrome")>()), useSetupView: () => ({ view: { firstRun: false, steps: [], conversationLive: false, next: null, signedOutAgents: [] }, refresh: () => {} }) }));
vi.mock("@/components/TermsGate", () => ({ TermsGate: ({ children }: { children: unknown }) => children }));
vi.mock("@/components/cloud/OwnerCodeDialog", () => ({ OwnerCodeDialog: () => null }));
vi.mock("@/components/UpdateBanner", () => ({ UpdateBanner: () => null }));
vi.mock("@/components/InstallPrompt", () => ({ InstallPrompt: () => null }));
vi.mock("@/components/DesktopCapabilities", async (original) => ({ ...(await original<typeof import("@/components/DesktopCapabilities")>()), DesktopCapabilitiesProvider: ({ children }: { children: unknown }) => children }));
vi.mock("@/components/CallControls", () => ({ CallBarStrip: () => null, GroupCallButton: () => null, CallOverlaySlot: () => null, CallOverlay: () => null, CallButton: () => null, CallStatus: () => null }));
vi.mock("@/components/PendingApprovalQueue", () => ({ PendingApprovalQueue: () => null }));
vi.mock("@/components/PushToTalk", () => ({ PushToTalk: () => null, browserPushToTalkFacts: () => ({}) }));
vi.mock("@/components/shell/shell-nav", async (original) => ({ ...(await original<typeof import("@/components/shell/shell-nav")>()), useShellNav: () => new Proxy({}, { get: () => vi.fn() }) }));
vi.mock("@/lib/connectivity", async (original) => ({ ...(await original<typeof import("@/lib/connectivity")>()), useConnectivity: () => ({ online: true }) }));
vi.mock("@/lib/connected-apps-preload", async (original) => ({ ...(await original<typeof import("@/lib/connected-apps-preload")>()), cachedConnectorStatus: () => null, preloadConnectedApps: async () => undefined }));

const task = (threadId: string, title: string, at: number) => ({ threadId, title, createdAt: at, lastActivityAt: at, messages: [] });
const bot = (id: string, name: string, threads: string[]) => ({
  id, name, threadId: threads[0], color: "blue", title: name, description: "", notifications: false, unread: false, activity: "idle", busy: false,
  modelSelection: { instanceId: "engine", model: "m" }, messages: [], tasks: threads.map((t, i) => task(t, `${name} chat ${i + 1}`, 1000 - i)),
});
const SECRET = "the forgotten line";
const ORDINARY = "an ordinary line";

const observers = new Set<{ targets: Set<Element>; callback: ResizeObserverCallback }>();
let workspace = 500;
let root: Root, host: HTMLElement, pane = 1400;
let App: typeof import("@/App").default;
let gen: typeof import("@/lib/chats-gen");
beforeEach(async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  vi.stubGlobal("fetch", vi.fn(async () => { throw new TypeError("offline"); }));
  // A ResizeObserver that reports only the elements it watches, when a row says that element changed size (resized()).
  observers.clear();
  vi.stubGlobal("ResizeObserver", class {
    targets = new Set<Element>();
    constructor(readonly callback: ResizeObserverCallback) { observers.add(this); }
    observe(target: Element) { this.targets.add(target); }
    unobserve(target: Element) { this.targets.delete(target); }
    disconnect() { this.targets.clear(); observers.delete(this); }
  });
  vi.stubGlobal("IntersectionObserver", class { observe() {} unobserve() {} disconnect() {} });
  window.matchMedia = vi.fn().mockImplementation((media: string) => ({ matches: false, media, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }));
  Object.defineProperty(HTMLElement.prototype, "scrollTo", { configurable: true, value() {} });
  Object.defineProperty(HTMLElement.prototype, "scrollIntoView", { configurable: true, value() {} });
  vi.spyOn(HTMLElement.prototype, "getClientRects").mockReturnValue([{ width: 100, height: 20 }] as unknown as DOMRectList);
  const real = Element.prototype.getBoundingClientRect;
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
    if (this.matches("aside[data-native-view-overlay]:not([data-over])")) return new DOMRect(0, 0, window.innerWidth - pane, 800);
    const column = document.querySelector("[data-chat-list-column]:not([hidden])");
    if (this.tagName === "MAIN") return { width: pane - (column ? 300 : 0), height: 800, top: 0, left: 0, right: pane, bottom: 800, x: 0, y: 0, toJSON() {} } as DOMRect;
    // ChatView's transcript column shares its <main> with the workspace pane when that pane is drawn.
    // A compact workspace pane is drawn over the transcript (absolute), so it takes no width from it.
    if (this.getAttribute("data-testid") === "chat-column") {
      const width = pane - (column ? 300 : 0) - (document.querySelector('[data-testid="workspace-pane"][data-layout="rail"]:not([hidden])') ? workspace : 0);
      return { width, height: 800, top: 0, left: 0, right: width, bottom: 800, x: 0, y: 0, toJSON() {} } as DOMRect;
    }
    if (this.hasAttribute("data-chat-list-column")) return { width: 300, height: 800, top: 0, left: 0, right: 300, bottom: 800, x: 0, y: 0, toJSON() {} } as DOMRect;
    return real.call(this);
  });
  // WorkspacePane's own compact rule reads its <main>'s clientWidth.
  const realClient = Object.getOwnPropertyDescriptor(Element.prototype, "clientWidth")!.get!;
  vi.spyOn(Element.prototype, "clientWidth", "get").mockImplementation(function (this: Element) {
    return this.tagName === "MAIN" ? pane - (document.querySelector("[data-chat-list-column]:not([hidden]):not([data-over])") ? 300 : 0) : realClient.call(this);
  });
  localStorage.clear();
  pane = 1400;
  vi.stubGlobal("innerWidth", 1600);
  workspace = 500;
  fixture.server = { gen: { epoch: "e1", rev: 1 }, snippets: { "a-1": ORDINARY, "a-2": SECRET, "a-3": "a third line", "b-1": "bee line", "b-2": "bee two" }, hits: [] };
  fixture.api = [];
  fixture.actions = [];
  fixture.live = null;
  vi.resetModules();
  const real2 = await import("@/state/store");
  fixture.store = null as never;
  fixture.initial = { ...real2.initialState, config: { profile: { subject: "owner" } }, connected: true, hydrated: true, templates: [], groups: [], instances: [],
    selectedId: "ann", activeView: "chat", bots: [bot("ann", "Ann", ["a-1", "a-2", "a-3"]), bot("bea", "Bea", ["b-1", "b-2"])] };
  gen = await import("@/lib/chats-gen");
  gen.chatsGenHello({ epoch: "e1", rev: 1 });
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
  vi.useRealTimers();
});

const settle = async () => { for (let i = 0; i < 6; i++) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 40)); }); };
const draw = async () => { await act(async () => { root.render(createElement(App)); }); await settle(); };
const chip = () => document.querySelector<HTMLButtonElement>('main button[aria-label="Chat list"]')!;
const column = () => document.querySelector<HTMLElement>("[data-chat-list-column]");
const resized = (target: Element) => act(async () => {
  for (const observer of [...observers]) if (observer.targets.has(target)) observer.callback([{ target } as ResizeObserverEntry], observer as never);
});
const shell = () => document.querySelector<HTMLElement>('[data-testid="chat-column"]')!.closest("main")!;
const popup = () => document.querySelector<HTMLElement>("[data-chat-list-menu]");
const button = (label: string) => document.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
const row = (title: string) => Array.from(document.querySelectorAll<HTMLButtonElement>("[data-task-nav]")).find((b) => b.textContent?.includes(title));
const key = (target: EventTarget, init: KeyboardEventInit) => act(async () => { target.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init })); });
const modJ = () => key(window, { key: "j", code: "KeyJ", ctrlKey: true, metaKey: navigator.platform.includes("Mac") });
const dockNow = async () => {
  await act(async () => { chip().click(); }); await settle();
  expect(button("Dock the chat list beside the chat"), "the pop-up offers Dock when the pane has room").not.toBeNull();
  await act(async () => { button("Dock the chat list beside the chat")!.click(); }); await settle();
  expect(column(), "Dock draws the column in the shell's slot").not.toBeNull();
};

it("W7a a pick in Wide switches the chat and the column stays past the dismiss timer, a composer click and Mod+Shift+N", async () => {
  await draw();
  await dockNow();
  expect(column()!.closest("main"), "the column sits beside the chat pane, not over it").toBeNull();
  await act(async () => { row("Ann chat 2")!.focus(); row("Ann chat 2")!.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 })); });
  await settle(); await settle(); // past TASK_PICKER_DISMISS_MS (500 ms)
  expect(fixture.actions.filter((a) => a.type === "switchTask").map((a) => a.threadId), "the pick switched the chat").toEqual(["a-2"]);
  expect(column(), "the column stays after the pick and the dismiss timer").not.toBeNull();
  expect(document.activeElement?.closest("[data-chat-list-column]"), "focus stays in the column on the picked row").not.toBeNull();
  const composer = document.querySelector("main textarea") ?? document.querySelector("main")!;
  await act(async () => { composer.dispatchEvent(new MouseEvent("mousedown", { bubbles: true })); }); await settle();
  expect(column(), "a click in the composer keeps the column").not.toBeNull();
  await act(async () => { document.querySelector("main")!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true })); }); await settle();
  expect(column(), "a click in the transcript keeps the column").not.toBeNull();
  await key(window, { key: "N", code: "KeyN", shiftKey: true, ctrlKey: true, metaKey: navigator.platform.includes("Mac") }); await settle();
  expect(column(), "Mod+Shift+N keeps the column").not.toBeNull();
}, 60_000);

it("W7b Escape in the composer keeps Wide; Escape inside closes it to the chip with the mode kept; search Escape clears first", async () => {
  await draw();
  await dockNow();
  await key(document.querySelector("main textarea") ?? document.body, { key: "Escape" }); await settle();
  expect(column(), "Escape outside the column keeps it").not.toBeNull();
  const search = column()!.querySelector<HTMLInputElement>('input[aria-label="Search chats"]')!;
  await act(async () => { search.focus(); });
  await act(async () => { const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!; set.call(search, "chat 3"); search.dispatchEvent(new Event("input", { bubbles: true })); });
  await key(search, { key: "Escape" }); await settle();
  expect(column(), "Escape with a query clears the query only").not.toBeNull();
  // Rename in the column: a double-click opens the rename box, its Escape cancels the rename only.
  await act(async () => { row("Ann chat 3")!.dispatchEvent(new MouseEvent("dblclick", { bubbles: true, cancelable: true })); }); await settle();
  const rename = column()!.querySelector<HTMLInputElement>('input[aria-label="Rename chat"]');
  expect(rename, "a rename starts in the docked column").not.toBeNull();
  await key(rename!, { key: "Escape" }); await settle();
  expect(column(), "rename Escape cancels the rename only").not.toBeNull();
  expect(column()!.querySelector('input[aria-label="Rename chat"]')).toBeNull();
  // Escape on a row (the column's own key handler, not the search box) closes it.
  await act(async () => { row("Ann chat 1")!.focus(); });
  await key(row("Ann chat 1")!, { key: "Escape" }); await settle();
  expect(column(), "Escape inside the column closes it").toBeNull();
  expect(document.activeElement, "focus returns to the chip").toBe(chip());
  expect(localStorage.getItem("murage.chatListMode"), "Escape keeps the remembered mode").toBe("wide");
}, 60_000);

it("W7c Dock writes wide; after a reload the column is closed and the chip and Mod+J open Wide; X writes popup and they open the pop-up", async () => {
  await draw();
  await dockNow();
  expect(localStorage.getItem("murage.chatListMode")).toBe("wide");
  // Reload: new module state, real localStorage.
  await act(async () => root.unmount());
  vi.resetModules();
  ({ default: App } = await import("@/App"));
  root = createRoot(host);
  await draw();
  expect(column(), "a reload remembers the mode, not an open column").toBeNull();
  await act(async () => { chip().click(); }); await settle();
  expect(column(), "the chip opens the remembered Wide").not.toBeNull();
  await modJ(); await settle();
  expect(column(), "Mod+J closes Wide").toBeNull();
  await modJ(); await settle();
  expect(column(), "Mod+J opens the remembered Wide").not.toBeNull();
  await act(async () => { button("Close the docked list (back to the pop-up)")!.click(); }); await settle();
  expect(column()).toBeNull();
  expect(localStorage.getItem("murage.chatListMode"), "X goes back to the pop-up for good").toBe("popup");
  await act(async () => { chip().click(); }); await settle();
  expect(popup(), "the chip opens the pop-up after X").not.toBeNull();
  expect(column()).toBeNull();
}, 60_000);

it("W7d no room: a 600 px pane gets no Dock and opens a remembered wide as the pop-up; a shrink and grow keep the column", async () => {
  localStorage.setItem("murage.chatListMode", "wide");
  pane = 600; // a 1000 px window with a full sidebar
  await draw();
  await act(async () => { chip().click(); }); await settle();
  expect(column(), "no room: the pop-up, not Wide").toBeNull();
  expect(popup()).not.toBeNull();
  expect(button("Dock the chat list beside the chat"), "no room: no Dock").toBeNull();
  expect(button("Expand to All chats"), "no room: Expand goes to All chats as today").not.toBeNull();
  await act(async () => { chip().click(); }); await settle();
  pane = 1400;
  await act(async () => { chip().click(); }); await settle();
  expect(column(), "with room the chip opens the remembered Wide").not.toBeNull();
  const docked = column();
  pane = 640; // a sidebar drag or window shrink while open: 640 - 300 < 600
  await act(async () => { window.dispatchEvent(new Event("resize")); }); await settle();
  expect(column()).toBe(docked);
  expect(localStorage.getItem("murage.chatListMode"), "the mode is kept").toBe("wide");
  pane = 1400;
  await act(async () => { window.dispatchEvent(new Event("resize")); }); await settle();
  expect(column()).toBe(docked);
}, 60_000);

it("W7e Wide follows the selected bot and lists the new bot's chats", async () => {
  await draw();
  await dockNow();
  expect(row("Ann chat 1")).toBeDefined();
  await act(async () => { fixture.store.dispatch({ type: "select", id: "bea" }); });
  await draw();
  expect(column(), "switching bot keeps Wide").not.toBeNull();
  expect(row("Bea chat 1"), "the column lists the new bot's chats").toBeDefined();
  expect(row("Ann chat 1")).toBeUndefined();
  await act(async () => { fixture.store.dispatch({ type: "showAllChats", botId: "bea" }); });
  await draw();
  expect(column(), "a non-chat view shows no column").toBeNull();
  await act(async () => { fixture.store.dispatch({ type: "select", id: "ann" }); });
  await draw();
  expect(column(), "the column returns with the next chat").not.toBeNull();
}, 60_000);

it("W7f a forgotten line never shows in Wide: forgotten before Dock, forgotten while docked (chats.forgot), and after a reload", async () => {
  // (a) forgotten before Dock: the server no longer has it.
  fixture.server.snippets["a-3"] = "";
  await draw();
  await dockNow();
  await settle();
  expect(column()!.textContent, "an ordinary snippet IS shown in the column (not skip-all)").toContain(ORDINARY);
  expect(column()!.textContent).not.toContain("a third line");
  expect(column()!.textContent).toContain(SECRET); // not forgotten yet
  // (b) forgotten while docked: the server drops it and the stream's chats.forgot steps the generation.
  fixture.server.snippets["a-2"] = "";
  fixture.server.gen = { epoch: "e1", rev: 2 };
  await act(async () => { gen.chatsGenFrame({ epoch: "e1", rev: 2 }, false); });
  expect(column(), "the column stays open").not.toBeNull();
  expect(column()!.textContent, "the held snippet goes at once, before the refetch").not.toContain(SECRET);
  await settle(); await settle(); await settle();
  expect(column()!.textContent, "the refetch shows only what the server has").not.toContain(SECRET);
  expect(column()!.textContent).toContain(ORDINARY);
  // (d) reload with wide remembered: new module state, the server's generation said hello again.
  await act(async () => root.unmount());
  vi.resetModules();
  gen = await import("@/lib/chats-gen");
  gen.chatsGenHello({ epoch: "e1", rev: 2 });
  ({ default: App } = await import("@/App"));
  root = createRoot(host);
  await draw();
  await act(async () => { chip().click(); }); await settle(); await settle();
  expect(column()!.textContent).toContain(ORDINARY);
  expect(column()!.textContent).not.toContain(SECRET);
}, 60_000);

const hit = (threadId: string, task: string, snippet: string) => ({ botId: "ann", name: "Ann", threadId, task, messageId: `m-${threadId}`, role: "assistant", kind: "message", at: 5, snippet, matchStart: snippet.indexOf("line"), matchLength: 4, hits: 1, countComplete: true });
const matches = () => column()?.querySelector<HTMLElement>('section[aria-label="Matches in messages"]') ?? null;
const typeQuery = async (text: string) => {
  const search = column()!.querySelector<HTMLInputElement>('input[aria-label="Search chats"]')!;
  await act(async () => { search.focus(); const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!; set.call(search, text); search.dispatchEvent(new Event("input", { bubbles: true })); });
};

it("W7f (c) a reconnect blanks the column's snippets until the server's new generation answers, and only its lines show", async () => {
  await draw();
  await dockNow();
  await settle();
  expect(column()!.textContent, "both snippets before the drop").toContain(SECRET);
  expect(column()!.textContent).toContain(ORDINARY);
  // The stream drops: nothing held is proven any more.
  await act(async () => { gen.chatsGenUnproven(); });
  expect(column(), "the column stays open over a reconnect").not.toBeNull();
  expect(column()!.textContent, "an unproven list shows no held snippet").not.toContain(SECRET);
  // While it was away the line was forgotten; the server comes back under a new epoch.
  fixture.server.snippets["a-2"] = "";
  fixture.server.gen = { epoch: "e2", rev: 1 };
  await act(async () => { gen.chatsGenHello({ epoch: "e2", rev: 1 }); });
  await settle(); await settle(); await settle();
  expect(column()!.textContent, "the new generation's refetch has the ordinary line (not skip-all)").toContain(ORDINARY);
  expect(column()!.textContent, "the forgotten line never comes back after the reconnect").not.toContain(SECRET);
}, 60_000);

it("W7f (e) a message hit in the column's search shows only the server's hits; a forget while docked drops the hit; a hit pick keeps the column", async () => {
  fixture.server.hits = [hit("a-1", "Ann chat 1", ORDINARY), hit("a-2", "Ann chat 2", SECRET)];
  await draw();
  await dockNow();
  await typeQuery("line");
  await settle(); await settle(); await settle();
  expect(matches(), "the column's search asks the message search").not.toBeNull();
  expect(fixture.api.some((path) => path.startsWith("/api/search")), "the hits come from the server").toBe(true);
  expect(matches()!.textContent, "an ordinary hit IS shown (not skip-all)").toContain(ORDINARY);
  expect(matches()!.textContent).toContain(SECRET); // not forgotten yet
  // Forgotten while docked: the server drops the hit and the stream's chats.forgot steps the generation.
  fixture.server.hits = [hit("a-1", "Ann chat 1", ORDINARY)];
  fixture.server.gen = { epoch: "e1", rev: 2 };
  const commits: string[] = [];
  (globalThis as { __chatsfindCommits?: string[] | null }).__chatsfindCommits = commits;
  await act(async () => { gen.chatsGenFrame({ epoch: "e1", rev: 2 }, false); });
  (globalThis as { __chatsfindCommits?: string[] | null }).__chatsfindCommits = null;
  expect(commits.length, "setup: the commit probe saw the forget's renders").toBeGreaterThan(0);
  expect(commits.filter((text) => text.includes(SECRET)), "no commit after the forget draws the held hit, not even the one before the invalidation effect (ChatPickerSearch.tsx:17)").toEqual([]);
  expect(matches()?.textContent ?? "", "the held hit goes at once, before the refetch").not.toContain(SECRET);
  await settle(); await settle(); await settle();
  expect(matches()!.textContent, "the refetch shows only the server's hit").not.toContain(SECRET);
  expect(matches()!.textContent).toContain(ORDINARY);
  // Picking a hit lands on it and the column stays (a pick never closes Wide).
  const pick = Array.from(matches()!.querySelectorAll("button")).find((b) => b.textContent?.includes(ORDINARY))!;
  await act(async () => { pick.click(); }); await settle(); await settle();
  expect(column(), "a hit pick keeps the column").not.toBeNull();
}, 60_000);

for (const windowed of [true, false]) it(windowed
  ? "W7b (M1) Settings over Wide: Escape closes Settings and the column stays, even when the key starts in the column"
  : "W7b (M1) Settings over Wide: Escape from the focused Settings page returns to the column", async () => {
  if (windowed) localStorage.setItem(SETTINGS_FRAME_KEY, "off");
  await (await import("@/lib/preload-bot-settings")).loadBotSettings();
  await draw();
  await dockNow();
  await act(async () => { row("Ann chat 1")!.focus(); });
  await act(async () => { fixture.store.dispatch({ type: "toggleSettings", open: true }); });
  await draw(); await settle();
  expect(fixture.store.state.settingsOpen, "Settings is open over the column").toBe(true);
  expect(column(), "opening Settings keeps the column").not.toBeNull();
  // The desktop page makes the column inert and takes focus. The floating window still accepts Escape from the row.
  const target = windowed ? row("Ann chat 1")! : document.activeElement!;
  if (windowed) expect(document.querySelector(".settings-dialog[role=dialog]")).not.toBeNull();
  else expect(target.closest("[data-settings-frame]")).not.toBeNull();
  await key(target, { key: "Escape" }); await settle();
  expect(column(), "Escape with Settings on top keeps the column").not.toBeNull();
  expect(localStorage.getItem("murage.chatListMode")).toBe("wide");
  expect(fixture.store.state.settingsOpen, "that Escape closed Settings, the top layer").toBe(false);
  await draw(); await settle();
  expect(column(), "the column is still there after Settings closes").not.toBeNull();
  await key(row("Ann chat 1")!, { key: "Escape" }); await settle();
  expect(column(), "with no layer on top, Escape inside closes the column").toBeNull();
}, 60_000);

it("W7g the later of Files and the chat list covers the other when they cannot share the room", async () => {
  await import("./WorkspacePane");
  pane = 1100; // <main> 1100 px; with the 500 px workspace pane open the transcript has 600 px: 600 - 300 < 600
  await draw();
  await act(async () => { fixture.store.dispatch({ type: "workspacePane", action: { type: "show" } }); });
  await draw(); await settle();
  expect(document.querySelector('[data-testid="workspace-pane"]'), "the workspace pane is drawn beside the transcript").not.toBeNull();
  await act(async () => { chip().click(); }); await settle();
  expect(popup(), "the pop-up opens").not.toBeNull();
  expect(button("Dock the chat list beside the chat"), "the list can fit over Files").not.toBeNull();
  await act(async () => { chip().click(); }); await settle();
  await act(async () => { fixture.store.dispatch({ type: "workspacePane", action: { type: "setOpen", open: false } }); });
  await draw(); await settle();
  expect(document.querySelector('[data-testid="workspace-pane"]')).toBeNull();
  await dockNow(); // 1100 - 300 >= 600 once the pane is gone
  await act(async () => { fixture.store.dispatch({ type: "workspacePane", action: { type: "show" } }); });
  await draw();
  await act(async () => { window.dispatchEvent(new Event("resize")); }); await settle();
  expect(column()?.hasAttribute("inert"), "Files covers the mounted column").toBe(true);
  expect(localStorage.getItem("murage.chatListMode"), "the mode is kept").toBe("wide");
}, 60_000);

it("W7e (M4) Wide follows into a channel and lists its chats; a bot-to-bot DM has no chat list, so no column; back on a bot it returns", async () => {
  const room = (id: string, name: string, threads: string[], dm = false) => ({ id, name, threadId: threads[0], memberIds: ["ann", "bea"], defaultResponder: { kind: "mentions" },
    bulletin: "", unread: false, createdAt: 1, messages: [], busyBotId: null, setupCompletedAt: 1, dm, tasks: threads.map((t, i) => task(t, `${name} chat ${i + 1}`, 900 - i)) });
  fixture.initial = { ...fixture.initial, groups: [room("crew", "Crew", ["g-1", "g-2"]), room("dm-ab", "Ann and Bea", ["d-1"], true)] };
  fixture.server.snippets["g-1"] = "crew line";
  await draw();
  await dockNow();
  await act(async () => { fixture.store.dispatch({ type: "select", id: "crew" }); });
  await draw();
  // GroupView is a lazy chunk: wait for the channel's header chip (a setup wait, before the behaviour assertion).
  for (let i = 0; i < 100 && !chip(); i++) await settle();
  expect(chip(), "the channel view drew its chat list chip").not.toBeNull();
  await settle();
  expect(column(), "the column follows into the channel").not.toBeNull();
  expect(row("Crew chat 1"), "it lists the channel's chats").toBeDefined();
  expect(row("Ann chat 1")).toBeUndefined();
  await act(async () => { fixture.store.dispatch({ type: "select", id: "dm-ab" }); });
  await draw();
  expect(column(), "a bot-to-bot DM has no chat list, so no column").toBeNull();
  await act(async () => { fixture.store.dispatch({ type: "select", id: "ann" }); });
  await draw();
  expect(column(), "back on a bot the column returns").not.toBeNull();
  expect(row("Ann chat 1")).toBeDefined();
}, 60_000);

it("W7j (Astra 79f918b3db High) a channel's Files and Memory tabs have no transcript, so no column there (no pick can mark an unseen chat read); back on Chat it returns", async () => {
  const room = { id: "crew", name: "Crew", threadId: "g-1", memberIds: ["ann", "bea"], defaultResponder: { kind: "mentions" }, bulletin: "", unread: false, createdAt: 1,
    messages: [], busyBotId: null, setupCompletedAt: 1, dm: false, tasks: [task("g-1", "Crew chat 1", 900), task("g-2", "Crew chat 2", 899)] };
  // The channel's project tabs (Chat | Files | Memory) are on: project-client.ts projectSurfaceEnabled.
  fixture.initial = { ...fixture.initial, config: { profile: { subject: "owner" }, features: { projectsLead: false, roomsQueue: true } }, groups: [room] };
  const tab = (name: string) => Array.from(document.querySelectorAll<HTMLButtonElement>('button[role="tab"]')).find((b) => b.textContent === name) ?? null;
  await draw();
  await dockNow();
  await act(async () => { fixture.store.dispatch({ type: "select", id: "crew" }); });
  await draw();
  for (let i = 0; i < 100 && !(chip() && tab("Files")); i++) await settle(); // setup wait: GroupView is a lazy chunk
  expect(tab("Files"), "setup: the channel shows its Files tab").not.toBeNull();
  await settle();
  expect(column(), "setup: on Chat the column follows into the channel").not.toBeNull();
  for (const name of ["Files", "Memory"]) {
    await act(async () => { tab(name)!.click(); }); await draw();
    expect(document.querySelector('[data-testid="chat-scroll"]'), `setup: ${name} replaces the transcript`).toBeNull();
    expect(column(), `${name} has no transcript, so no docked column to pick from`).toBeNull();
    expect(row("Crew chat 2"), `${name}: no chat row is left to pick`).toBeUndefined();
  }
  expect(fixture.actions.some((a) => a.type === "switchGroupTask"), "nothing switched the channel's chat").toBe(false);
  await act(async () => { tab("Chat")!.click(); }); await draw();
  expect(column(), "back on Chat the column returns").not.toBeNull();
  expect(row("Crew chat 2"), "with the channel's chats").toBeDefined();
}, 60_000);

it("W7a (M2) Enter in the column's search picks the first match and the column stays with its query", async () => {
  await draw();
  await dockNow();
  await typeQuery("chat 3");
  await settle();
  await key(column()!.querySelector('input[aria-label="Search chats"]')!, { key: "Enter" }); await settle(); await settle();
  expect(fixture.actions.filter((a) => a.type === "switchTask").map((a) => a.threadId), "Enter picked the first match").toEqual(["a-3"]);
  expect(column(), "an Enter pick keeps the column").not.toBeNull();
  expect(column()!.querySelector<HTMLInputElement>('input[aria-label="Search chats"]')!.value, "an Enter pick keeps the column's query").toBe("chat 3");
  expect(document.activeElement?.closest("[data-chat-list-column]"), "focus stays in the column, not on the chip").not.toBeNull();
}, 60_000);

it("W7g (Astra 239912c84e High) Dock preserves room for the transcript and the minimum Files width", async () => {
  workspace = 360; // the workspace pane at its narrowest
  pane = 1000; // 640 px for the transcript. Docking would leave only 340.
  await draw();
  await act(async () => { fixture.store.dispatch({ type: "workspacePane", action: { type: "show" } }); });
  await draw(); await settle();
  expect(document.querySelector('[data-testid="workspace-pane"]'), "the workspace pane is drawn beside the transcript").not.toBeNull();
  await act(async () => { chip().click(); }); await settle();
  expect(popup(), "the pop-up opens").not.toBeNull();
  await act(async () => { button("Dock the chat list beside the chat")!.click(); }); await settle();
  const files = document.querySelector<HTMLElement>('[data-testid="workspace-pane"]')!;
  expect(files.hasAttribute("inert")).toBe(true);
  expect(column()?.hidden).toBe(false);
  pane = 1260; // 300 for the list, 360 for Files and exactly 600 for chat
  await act(async () => {
    fixture.store.dispatch({ type: "workspacePane", action: { type: "setWidth", width: workspace } });
    window.dispatchEvent(new Event("resize"));
  });
  await draw();
  expect(files.isConnected).toBe(true);
  expect(files.hidden).toBe(false);
  expect(column()?.hidden).toBe(false);
}, 60_000);

// The workspace pane is a lazy chunk: wait for it (a setup wait, before any behaviour assertion).
const paneDrawn = async () => { for (let i = 0; i < 100 && !document.querySelector('[data-testid="workspace-pane"]'); i++) await settle(); };

it("W7h (Opus 2a6fd4c1d1 M1) a compact workspace pane reopened over the transcript covers the column; once it fits the pane is a rail again", async () => {
  pane = 559; // Below 560 Files covers the transcript.
  await draw();
  await act(async () => { fixture.store.dispatch({ type: "workspacePane", action: { type: "show" } }); });
  await draw(); await paneDrawn();
  await resized(shell()); await draw();
  expect(document.querySelector('[data-testid="workspace-pane"]')?.getAttribute("data-layout"), "setup: the pane went compact in the narrow window").toBe("compact");
  await act(async () => { fixture.store.dispatch({ type: "workspacePane", action: { type: "setOpen", open: false } }); });
  await draw();
  pane = 1040; // the window is widened with Files closed; the pane's store still says compact
  await act(async () => { window.dispatchEvent(new Event("resize")); }); await settle();
  await dockNow(); // no workspace pane: 1040 - 300 >= 600, leaving 740 px
  await act(async () => { fixture.store.dispatch({ type: "workspacePane", action: { type: "show" } }); });
  await draw(); await paneDrawn(); // it mounts compact from its stored state
  const aside = document.querySelector<HTMLElement>('[data-testid="workspace-pane"]');
  expect(aside?.getAttribute("data-layout"), "the reopened pane is compact").toBe("compact");
  expect(aside?.hidden, "and drawn over the transcript").toBe(false);
  expect(document.querySelector('[data-testid="chat-column"]')?.getAttribute("aria-hidden"), "the transcript is covered").toBe("true");
  expect(column()?.hasAttribute("inert"), "a covered list cannot take a pick").toBe(true);
  expect(localStorage.getItem("murage.chatListMode"), "the mode is kept").toBe("wide");
  await resized(shell()); await draw();
  expect(aside?.dataset.layout).toBe("over");
  expect(column()?.hasAttribute("inert")).toBe(true);
  pane = 1340; // 300 for the docked list, 440 for Files and 600 for the transcript
  await act(async () => { window.dispatchEvent(new Event("resize")); });
  await resized(shell()); await draw();
  expect(column()?.hidden).toBe(false);
  expect(document.querySelector('[data-testid="workspace-pane"]')?.getAttribute("data-layout"), "the pane is a rail beside the transcript again").toBe("rail");
}, 60_000);

it("W7i (Opus 2a6fd4c1d1 M2) the chat pane's own size change (a sidebar drag, no window resize) keeps the column when the room goes", async () => {
  await draw();
  await dockNow();
  pane = 900; // a smaller drag leaves exactly 600 for the chat
  await resized(document.querySelector('aside[data-native-view-overlay]')!); await settle();
  expect(column(), "a pane resize that keeps the room keeps the column (Opus r9 Low: room still there)").not.toBeNull();
  pane = 600; // the sidebar is dragged wider: only the chat pane changes size
  await resized(document.querySelector('aside[data-native-view-overlay]')!); await settle();
  expect(column()?.hasAttribute("data-over"), "the pane resize raises the open column").toBe(true);
  expect(localStorage.getItem("murage.chatListMode"), "the mode is kept").toBe("wide");
}, 60_000);

it("W7f (b) via the stream (Fable 239912c84e M3) a chats.forgot frame through the store's own stream handler drops the docked column's snippet at once, and the refetch keeps it out", async () => {
  await draw();
  await dockNow();
  // The app's real StoreProvider (loaded against this test's modules) opens the stream; its hello proves the generation.
  const { StoreProvider } = await vi.importActual<typeof import("@/state/store")>("@/state/store");
  const stream = createRoot(document.createElement("div"));
  await act(async () => { stream.render(createElement(StoreProvider, null, null)); });
  for (let i = 0; i < 100 && !fixture.live?.onFrame; i++) await settle(); // setup wait: the provider opened its stream
  expect(gen.chatsGenSnapshot().proven, "setup: the provider's stream shares the column's generation (it starts unproven)").toBe(false);
  await act(async () => { fixture.live!.onHello!(true, { epoch: "e1", rev: 1 }); });
  await settle(); await settle();
  expect(column()!.textContent, "setup: the column shows the line before the forget").toContain(SECRET);
  fixture.server.snippets["a-2"] = "";
  fixture.server.gen = { epoch: "e1", rev: 2 };
  await act(async () => { fixture.live!.onFrame!({ kind: "chats.forgot", gen: { epoch: "e1", rev: 2 } }, {}); });
  expect(column(), "the column stays open").not.toBeNull();
  expect(column()!.textContent, "the stream's chats.forgot drops the held snippet at once").not.toContain(SECRET);
  await settle(); await settle(); await settle();
  expect(column()!.textContent, "the refetch shows only what the server has").not.toContain(SECRET);
  expect(column()!.textContent, "an ordinary snippet is still shown (not skip-all)").toContain(ORDINARY);
  await act(async () => stream.unmount());
}, 60_000);

it("W7b (search) Escape in the column's empty search closes the column to the chip with the mode kept (Astra 2a6fd4c1d1 NOTE: the assertion 239912c84e moved to a row)", async () => {
  await draw();
  await dockNow();
  await typeQuery("chat 3");
  await key(column()!.querySelector<HTMLInputElement>('input[aria-label="Search chats"]')!, { key: "Escape" }); await settle();
  expect(column(), "Escape with a query clears the query only").not.toBeNull();
  await key(column()!.querySelector<HTMLInputElement>('input[aria-label="Search chats"]')!, { key: "Escape" }); await settle();
  expect(column(), "the next Escape in the empty search closes the column").toBeNull();
  expect(document.activeElement, "focus returns to the chip").toBe(chip());
  expect(localStorage.getItem("murage.chatListMode"), "Escape keeps the remembered mode").toBe("wide");
}, 60_000);

it("the chat list offers All chats alongside Dock and opens the row actions by keyboard", async () => {
  await draw();
  await act(async () => chip().click());
  await settle();
  expect(button("Dock the chat list beside the chat")).toBeTruthy();
  expect(button("Expand to All chats")).toBeTruthy();
  const options = button("Actions for Ann chat 2");
  expect(options).toBeTruthy();
  await key(options!, { key: "ArrowDown" });
  expect(document.activeElement?.textContent).toContain("Rename");
});
