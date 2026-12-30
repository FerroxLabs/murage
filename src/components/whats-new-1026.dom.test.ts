// @vitest-environment jsdom
// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// MAIN ruling (F6): 1.0.26 shows its own What's new page, covering 1.0.20 to 1.0.26.
// Every way in goes through the real Sidebar (Sidebar.tsx), built as 1.0.26 (the version is
// package.json's, set here as the release cut sets it): the You menu, Settings (the open event), the
// automatic open after an update, and the What's new button on the update screen. For the update
// screen the bridge is the real electron/preload.cjs, wired to the real main-side handlers
// (electron/startup-ipc.mjs behind createOwnedMainIpc); only Electron's IPC transport is a relay.
// The store is a recorder, as in src/e2e/whats-new-fixture.tsx.
import { afterEach, expect, it, vi } from "vitest";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { setLocale, t } from "@/lib/i18n";
import { localeChoices } from "@/locales";

vi.mock("../../package.json", () => ({ version: "1.0.26", default: { version: "1.0.26" } }));
// What the server answers for this install's What's new check ("already seen" unless a test says not),
// and every path the app asked for.
const server = vi.hoisted(() => ({ show: false, asked: [] as string[], available: false }));
vi.mock("@/state/store", async (original) => {
  const real = await original<typeof import("@/state/store")>();
  return {
    ...real,
    useStore: () => ({ state: real.initialState, dispatch: () => {}, refreshAfterKey: () => {} }),
    useStoreActions: () => ({ dispatch: () => {} }),
    useStoreIfAny: () => null,
    api: async (path: string) => {
      server.asked.push(String(path));
      if (path === "/api/claude-code-import") return { available: server.available };
      return String(path).startsWith("/api/whats-new?") ? { version: "1.0.26", show: server.show } : {};
    },
  };
});

// Vite rewrites `new URL("./look.css", import.meta.url)` to a web address in a jsdom test; the same stylesheet is read by its path here.
vi.mock("../../electron/look.mjs", async (original) => ({
  ...(await original<Record<string, unknown>>()),
  windowStyles: () => readFileSync(join(process.cwd(), "electron/look.css"), "utf8"),
}));

// jsdom has no modal dialogs; the What's new dialog opens with showModal and closes on unmount.
HTMLDialogElement.prototype.showModal ??= function (this: HTMLDialogElement) { this.open = true; };
HTMLDialogElement.prototype.close ??= function (this: HTMLDialogElement) { this.open = false; };
const { APP_VERSION } = await import("@/lib/whats-new");
const { Sidebar } = await import("./Sidebar");
const { openWhatsNew } = await import("@/lib/app-events");
// @ts-expect-error Native ESM has no declaration file.
const { registerStartupIpc } = await import("../../electron/startup-ipc.mjs");
// @ts-expect-error Native ESM has no declaration file.
const { createOwnedMainIpc } = await import("../../electron/main-ipc-trust.mjs");
// The start-up splash, as main creates it (openUpdateScreenThroughMain).
const { createStartupSplash } = await import("../../electron/startup-splash.mjs");
// @ts-expect-error jsdom ships no declaration file.
const { JSDOM } = await import("jsdom");

let root: Root | null = null;
afterEach(async () => {
  await act(async () => root?.unmount());
  root = null;
  document.body.innerHTML = "";
  delete (window as { muragebox?: unknown }).muragebox;
  server.show = false;
  server.asked.length = 0;
  await setLocale("en");
  vi.unstubAllGlobals();
});
const shown = () => document.body.textContent ?? "";
const settle = { timeout: 10_000, interval: 25 };

// The real Sidebar (Sidebar.tsx), as the app mounts it. The network answers that this is the desktop
// (/api/config, the harness's answer in src/lib/surface.ts) and nothing else.
async function mountSidebar() {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("fetch", async (url: unknown) => String(url) === "/api/config"
    ? new Response(JSON.stringify({ surface: "desktop", computer: true }), { status: 200, headers: { "content-type": "application/json" } })
    : new Response("{}", { status: 404 }));
  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root!.render(createElement(Sidebar, { open: true, onClose: () => {} })));
}
// q1026-wnlayout (MAIN-RULING r168 F1): Next twice, past the six tiles, to the list card; its full list is the folded one.
let highlights = "";
async function fullList() {
  for (const card of ["hero", "highlights"]) {
    if (card === "highlights") highlights = document.querySelector('[data-whats-new-card="highlights"]')?.textContent ?? "";
    const next = [...document.querySelectorAll<HTMLElement>(`[data-whats-new-card="${card}"] button`)].find((button) => button.textContent === t("ux.face-g5.news.next"));
    expect(next).toBeDefined();
    await act(async () => next!.click());
  }
  return [...document.querySelectorAll('[data-whats-new-card="more"] [data-whats-new-all] li')].map((row) => row.textContent);
}
const youMenuRow = (label: string) => [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((el) => el.textContent?.trim() === label);

it("opens 1.0.26's own page from the What's new row of the Sidebar's You menu", async () => {
  await mountSidebar();
  const trigger = await vi.waitFor(() => { const el = document.querySelector<HTMLButtonElement>("[data-sidebar-you-trigger]"); expect(el).not.toBeNull(); return el!; }, settle);
  await act(async () => trigger.click());
  // The row is there once the harness has said this is the desktop.
  const more = await vi.waitFor(() => { const el = youMenuRow("More"); expect(el).toBeDefined(); return el!; }, settle);
  await act(async () => more.click());
  const row = await vi.waitFor(() => { const el = youMenuRow("What's new"); expect(el).toBeDefined(); return el!; }, settle);
  expect(shown()).not.toContain("New in Murage");
  await act(async () => row.click());
  await vi.waitFor(() => expect(shown()).toContain("New in Murage 1.0.26"), settle);
});

it("opens 1.0.26's own page when Settings > About & updates asks for it (the open-What's-new event the Sidebar listens for)", async () => {
  await mountSidebar();
  await vi.waitFor(() => expect(document.querySelector("[data-sidebar-you-trigger]")).not.toBeNull(), settle);
  expect(shown()).not.toContain("New in Murage");
  await act(async () => openWhatsNew());
  await vi.waitFor(() => expect(shown()).toContain("New in Murage 1.0.26"), settle);
});

/**
 * The desktop app's update-screen path: main's startup channels (registerStartupIpc, as main.mjs registers them) and the real
 * preload, which exposes window.muragebox. Electron's IPC is a relay between the two. Returns main's handle; pressing What's new
 * on the update screen is `requestWhatsNew()` (main.mjs: the splash's onWhatsNew).
 */
function bootDesktopBridge() {
  const handlers = new Map<string, (event: unknown, ...args: unknown[]) => unknown>();
  const listeners = new Map<string, Set<(event: unknown) => void>>();
  const page = { isDestroyed: () => false, isLoadingMainFrame: () => false, send: (channel: string) => { for (const fn of listeners.get(channel) ?? []) fn({}); } };
  const gate = createOwnedMainIpc({ ipcMain: { handle: (channel: string, fn: (event: unknown, ...args: unknown[]) => unknown) => handlers.set(channel, fn), on() {} }, isTrusted: (event: { sender?: unknown }) => event.sender === page });
  const startup = registerStartupIpc({ gate, userData: () => "/nonexistent", getMainContents: () => page, readPicture: () => null, writePicture: () => false });
  const ipcRenderer = {
    invoke: async (channel: string, ...args: unknown[]) => { const fn = handlers.get(channel); return fn ? fn({ sender: page }, ...args) : undefined; },
    on: (channel: string, fn: (event: unknown) => void) => { if (!listeners.has(channel)) listeners.set(channel, new Set()); listeners.get(channel)!.add(fn); },
    removeListener: (channel: string, fn: (event: unknown) => void) => { listeners.get(channel)?.delete(fn); },
    send() {}, sendSync: () => undefined,
  };
  const preload = join(process.cwd(), "electron/preload.cjs"); // vitest runs from the repo root
  runInNewContext(readFileSync(preload, "utf8"), {
    require: () => ({ contextBridge: { exposeInMainWorld: (name: string, bridge: unknown) => { (window as unknown as Record<string, unknown>)[name] = bridge; } }, ipcRenderer, webUtils: {} }),
    process: { argv: [`--murage-renderer-origin=${window.location.origin}`], platform: "linux", arch: "x64" },
    location: window.location, URL, URLSearchParams, Buffer, setTimeout, clearTimeout, queueMicrotask, console,
  });
  expect((window as { muragebox?: { startup?: { pendingWhatsNew?: unknown } } }).muragebox?.startup?.pendingWhatsNew).toBeTypeOf("function");
  return startup;
}

it("A13 an update offers a found setup only once across reopens", async () => {
  localStorage.clear();
  server.show = true;
  server.available = true;
  try {
    await mountSidebar();
    await vi.waitFor(() => expect(shown()).toContain("Claude Code found. Open import settings"), settle);
    const dialog = document.querySelector("dialog[open]")!;
    await act(async () => dialog.querySelector<HTMLButtonElement>('button[aria-label="Close"]')!.click());
    await act(async () => { openWhatsNew(); });
    await vi.waitFor(() => expect(shown()).toContain("New in Murage"), settle);
    expect(shown()).not.toContain("Claude Code found");
    expect(server.asked.filter(path => path === "/api/claude-code-import")).toHaveLength(1);
  } finally { server.available = false; localStorage.clear(); }
});

it("is built as 1.0.26", () => {
  expect(APP_VERSION).toBe("1.0.26");
});

it("opens 1.0.26's page by itself when the server says this install has not seen it", async () => {
  server.show = true;
  await mountSidebar();
  await vi.waitFor(() => expect(shown()).toContain("New in Murage 1.0.26"), settle);
  expect(server.asked).toContain("/api/whats-new?version=1.0.26");
});

it.each(localeChoices)("shows the 1.0.26 and earlier release list in $code", async ({ code }) => {
  expect(await setLocale(code)).toBe(code);
  server.show = true;
  await mountSidebar();
  const hero = await vi.waitFor(() => {
    const card = document.querySelector<HTMLElement>('[data-whats-new-card="hero"][data-whats-new-version="1.0.26"]');
    expect(card).not.toBeNull();
    return card!;
  }, settle);
  expect.soft(hero.textContent).toContain("Chats that pick up where you left off");
  const entries = await fullList();
  // MAIN-RULING r247 (1): the tile names only the engine the shipped defaults keep running; the 1.0.23 history line below stays.
  expect.soft(highlights).toContain("The next reply starts sooner");
  expect.soft(highlights).toContain("On Mac and Linux, an active Claude chat can use the engine that's already running.");
  expect.soft(highlights).not.toContain("Claude, Codex and Fuigo");
  expect.soft(entries[0]).toBe("1.0.26: Open a project on one page and choose New thread to start a new chat right from it.");
  // WN237 (MAIN-RULING :32762): the release copy no longer names the delegation chip, so the list never claims See what was prepared.
  expect.soft(entries.filter((line) => /see what was prepared/i.test(line ?? ""))).toEqual([]);
  expect.soft(entries).toContain("1.0.23: Claude, Codex and Fuigo can reuse a running engine for recently active bots on supported platforms.");
  expect.soft(entries.filter((line) => line?.startsWith("1.0.22: "))).toEqual([
    "1.0.22: People in a shared chat can see a notice when Murage withholds private text or a whole reply.",
    "1.0.22: In your own chat, a bot can keep using its tools while Murage checks memory.",
  ]);
  expect.soft(entries.filter((line) => line?.includes("stays quick with a large memory"))).toEqual([]);
  expect(entries).toEqual(expect.arrayContaining([expect.stringMatching(/^1\.0\.25: /), expect.stringMatching(/^1\.0\.20: /)]));
});

// MAIN r4 (q1026-gapsmall): SU11 shipped "sign in again with another account" (473638d48b), never a sign-out, so the page
// never claims one.
it("never claims a local-engine sign-out on 1.0.26's page", async () => {
  server.show = true;
  await mountSidebar();
  const hero = await vi.waitFor(() => {
    const card = document.querySelector<HTMLElement>('[data-whats-new-card="hero"][data-whats-new-version="1.0.26"]');
    expect(card).not.toBeNull();
    return card!;
  }, settle);
  expect(hero).not.toBeNull();
  const entries = (await fullList()).map((row) => row ?? "");
  expect(entries.length).toBeGreaterThan(20);
  expect(entries.filter((row) => /sign out of a local engine/i.test(row))).toEqual([]);
});

// LEDGER-1026 H98b (DECIDED :25677): the page says the restart recovery is Mac and Linux, and Windows keeps 1.0.25's behaviour.
it("tells the restart recovery and its Windows limit on 1.0.26's page", async () => {
  server.show = true;
  await mountSidebar();
  const hero = await vi.waitFor(() => {
    const card = document.querySelector<HTMLElement>('[data-whats-new-card="hero"][data-whats-new-version="1.0.26"]');
    expect(card).not.toBeNull();
    return card!;
  }, settle);
  expect(hero).not.toBeNull();
  const entries = (await fullList()).map((row) => row ?? "");
  expect(entries.length).toBeGreaterThan(20);
  expect(entries).toContain("1.0.26: On Mac and Linux, if Murage closes unexpectedly with a message waiting in a chat, restarting your computer can let that message go through. On Windows, that message still waits after a restart, as in 1.0.25.");
});

it("opens 1.0.26's page from the What's new button pressed on the update screen before the app loaded", async () => {
  const startup = bootDesktopBridge();
  startup.requestWhatsNew();
  await mountSidebar();
  await vi.waitFor(() => expect(shown()).toContain("New in Murage 1.0.26"), settle);
  await vi.waitFor(() => expect(startup.pending).toBe(false), settle);
});

it("opens 1.0.26's page when the update screen's button is pressed after the app has loaded", async () => {
  const startup = bootDesktopBridge();
  await mountSidebar();
  await vi.waitFor(() => expect(document.querySelector("[data-sidebar-you-trigger]")).not.toBeNull(), settle);
  await new Promise((resolve) => setTimeout(resolve, 200));
  expect(shown()).not.toContain("New in Murage");
  await act(async () => startup.requestWhatsNew());
  await vi.waitFor(() => expect(shown()).toContain("New in Murage 1.0.26"), settle);
  await vi.waitFor(() => expect(startup.pending).toBe(false), settle);
});

/**
 * The update screen itself: main's own statement that creates the start-up splash (electron/main.mjs, `startupSplash =
 * createStartupSplash({ ... onWhatsNew ... })`), run as written against the real createStartupSplash. The window is a relay: it
 * renders the real splash page (its own script included) and hands the page's title changes to the shell, as Electron does.
 */
function openUpdateScreenThroughMain(startupIpc: unknown) {
  const main = readFileSync(join(process.cwd(), "electron/main.mjs"), "utf8"); // vitest runs from the repo root
  const statement = main.split("\n").find((line) => line.trimStart().startsWith("startupSplash = createStartupSplash(") && line.includes("version: splashVersion"));
  expect(statement).toBeDefined();
  const pages: { window: { document: Document } }[] = [];
  const titleListeners: ((event: unknown, title: string) => void)[] = [];
  class Window {
    webContents = {
      setWindowOpenHandler() {},
      on: (name: string, fn: (event: unknown, title: string) => void) => { if (name === "page-title-updated") titleListeners.push(fn); },
      executeJavaScript: async () => undefined,
      isDestroyed: () => false,
    };
    on() {} show() {} minimize() {} close() {} isDestroyed() { return false; }
    loadURL(url: string) { pages.push(new JSDOM(decodeURIComponent(url.slice(url.indexOf(",") + 1)), { runScripts: "dangerously", pretendToBeVisual: true })); return Promise.resolve(); }
  }
  const scope = { createStartupSplash, BrowserWindow: Window, nativeTheme: { shouldUseDarkColors: false }, APP_ICON: null, app: { getLocale: () => "en" }, requestOwnerQuit: () => {}, mode: "update", picture: null, splashVersion: () => "1.0.26", reducedMotion: true, process, startupIpc, desktopMark: () => {} };
  new Function(...Object.keys(scope), `let startupSplash; ${statement} return startupSplash;`)(...Object.values(scope));
  expect(pages).toHaveLength(1);
  const document = pages[0].window.document;
  const button = document.getElementById("wn");
  expect(button).not.toBeNull();
  return { press() { button!.click(); for (const fn of titleListeners) fn({ preventDefault() {} }, document.title); } };
}

it("opens 1.0.26's page when the What's new button on the update screen itself is pressed", async () => {
  const startup = bootDesktopBridge();
  const updateScreen = openUpdateScreenThroughMain(startup);
  await mountSidebar();
  await vi.waitFor(() => expect(document.querySelector("[data-sidebar-you-trigger]")).not.toBeNull(), settle);
  await new Promise((resolve) => setTimeout(resolve, 200));
  expect(shown()).not.toContain("New in Murage");
  await act(async () => updateScreen.press());
  await vi.waitFor(() => expect(shown()).toContain("New in Murage 1.0.26"), settle);
  await vi.waitFor(() => expect(startup.pending).toBe(false), settle);
});
