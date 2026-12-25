// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Closing the last workspace window with "Keep running when the window closes" off ends Murage, also while the dock, bubble, pill or menu bar
// panel exist. The real close rules of main.mjs, the real background lifecycle and the real attention surfaces, on window doubles that follow
// Electron: closing emits close, then closed, and window-all-closed comes only when no window at all is left.
import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { createBackgroundLifecycle } from "./background-lifecycle.mjs";
import { createAttentionSurfaces } from "./attention-surfaces.mjs";

const main = readFileSync(new URL("./main.mjs", import.meta.url), "utf8");
const between = (from, to) => {
  const start = main.indexOf(from), end = main.indexOf(to, start);
  assert.ok(start >= 0 && end > start, `main.mjs block moved: ${from}`);
  return main.slice(start, end);
};
const settle = () => new Promise(resolve => setTimeout(resolve, 20));

async function desktop({ keepRunning, surfaces = { bubble: true, dock: true }, startupSplashClosing = false }) {
  const app = new EventEmitter(), live = new Set(), quits = [];
  let ids = 0, focused = null;
  class Window extends EventEmitter {
    constructor(options = {}) {
      super(); this.options = options; this.visible = options.show !== false; this.gone = false;
      this.webContents = Object.assign(new EventEmitter(), { id: ++ids, send() {}, setWindowOpenHandler() {} });
      live.add(this); app.emit("browser-window-created", {}, this);
    }
    static getAllWindows() { return [...live]; }
    static getFocusedWindow() { return focused; }
    isDestroyed() { return this.gone; }
    isVisible() { return this.visible; }
    isMinimized() { return false; } isMaximized() { return false; } isFocused() { return focused === this; }
    show() { this.visible = true; } showInactive() { this.visible = true; } hide() { this.visible = false; } focus() {}
    loadURL() { return Promise.resolve(); }
    getBounds() { return { ...this.bounds }; } setBounds(bounds) { this.bounds = bounds; }
    setContentProtection() {} setAlwaysOnTop() {} setVisibleOnAllWorkspaces() {} setFocusable() {} setSkipTaskbar() {}
    close() {
      const event = { defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } };
      this.emit("close", event);
      if (!event.defaultPrevented) this.destroy();
    }
    destroy() {
      if (this.gone) return;
      this.gone = true; live.delete(this); this.emit("closed");
      if (!live.size) app.emit("window-all-closed");
    }
  }
  const area = { x: 0, y: 0, width: 1200, height: 800 }, display = { id: 1, bounds: area, workArea: area };
  const screen = Object.assign(new EventEmitter(), { getAllDisplays: () => [display], getPrimaryDisplay: () => display, getDisplayNearestPoint: () => display, getCursorScreenPoint: () => ({ x: 5, y: 5 }) });
  const attentionSurfaces = createAttentionSurfaces({ electron: { BrowserWindow: Window, screen }, ipcMain: { handle() {} }, platform: "linux", tray: { getBounds: () => ({ x: 0, y: 0, width: 16, height: 16 }) },
    actions: { mint: () => "t".repeat(32), invalidateSurface() {}, act: async () => ({ ok: true }) },
    prefs: () => ({ surfaces, pinnedBotId: "alpha", dockBots: ["beta"] }), capabilities: () => ({ session: "x11", surfaces: {} }),
    presence: () => ({ fullscreen: false, sharing: false, locked: false }), transportFor: () => null,
    readLocal: async route => route === "/api/desktop/attention" ? { open: [] } : { needsYou: 0, items: [], working: [], bots: ["alpha", "beta"].map(id => ({ id, name: id })) },
    readPreviews: async () => true, openApp() {}, openTarget() {}, sendToBot: async () => ({ ok: true }), pauseAutomations: async () => ({ ok: true }), loadUrlFor: kind => `file:///fixture/${kind}.html` });
  let mainWindow = null;
  const lifecycle = createBackgroundLifecycle({ platform: "linux", loadPreferences: () => ({ keepRunning, closeExplained: true }), savePreferences() {}, window: () => mainWindow,
    login: { read: () => ({ supported: false, openAtLogin: false }) }, createTray: () => Object.assign(new EventEmitter(), { isDestroyed: () => false, destroy() {} }), setTrayMenu() {}, probeTray: async () => true,
    openWindow() {}, openInbox() {}, automationStatus: async () => ({ paused: false }), setAutomationsPaused: async paused => ({ paused }), quit() {}, setInterval: () => ({ unref() {} }), clearInterval() {} });
  await lifecycle.start();
  const scope = { app: Object.assign(app, { quit: () => quits.push(rules.cause()) }), BrowserWindow: Window, attentionSurfaces, backgroundLifecycle: lifecycle, sessionEnd: { query() {}, end() {} },
    desktopShutdownStarted: false, startupSplashClosing, desktopStartupFulfilled: true, recordStartupRefusal() {}, process: { platform: "linux" }, slog() {}, openMain: () => openMain() };
  const rules = new Function(...Object.keys(scope), `let shutdownCause = null, quitRequested = false, mainWindow = null, pendingSwap = null, replacingMainWindow = false, lastWindowReplaceAt = 0;
    const pendingRevealWindows = new Set(), maximizeOnShow = new Set(), createWindow = () => mainWindow = openMain();
    ${between("function noteShutdownCause(", "function requestOwnerQuit(")}
    ${between("let sessionStandIn = null;", "/** Windows tells only top-level windows")}
    ${between('app.on("window-all-closed", ', 'app.on("will-quit",()=>backgroundLifecycle')}
    ${between("function replaceMainWindow(", 'app.on("before-quit", () => { browserPopouts')}
    return { cause: () => shutdownCause, swap: old => { mainWindow = old; return replaceMainWindow("gpu-lost"); } };`)(...Object.values(scope));
  const openMain = () => { const win = new Window(); win.on("close", event => lifecycle.handleClose(event)); win.once("closed", () => { if (mainWindow === win) mainWindow = null; }); return mainWindow = win; };
  return { Window, attentionSurfaces, quits, cause: rules.cause, swap: rules.swap, live, openMain, lifecycle, focus(win) { focused = win; attentionSurfaces.floatWindows.present(); }, dispose() { attentionSurfaces.dispose(); lifecycle.dispose(); } };
}

for (const [name, inMurage, visible] of [["on screen", false, 2], ["hidden while the owner works in Murage", true, 0]]) test(`keep running off: closing the window ends Murage with the dock and bubble ${name}`, async () => {
  const f = await desktop({ keepRunning: false });
  try {
    const win = f.openMain();
    await f.attentionSurfaces.sync(); await settle();
    if (inMurage) f.focus(win);
    const floats = [...f.live].filter(each => each !== win);
    assert.deepEqual([floats.length, floats.filter(each => each.visible).length], [2, visible]);
    win.close(); await settle();
    assert.deepEqual(f.quits, ["owner"]);
  } finally { f.dispose(); }
});

test("keep running on: closing the window hides it and nothing ends", async () => {
  const f = await desktop({ keepRunning: true });
  try {
    const win = f.openMain();
    await f.attentionSurfaces.sync(); await settle();
    win.close(); await f.lifecycle.settledClose(); await settle();
    assert.deepEqual([f.quits.length, win.isDestroyed(), win.isVisible()], [0, false, false]);
  } finally { f.dispose(); }
});

test("another workspace window keeps Murage open, and closing that one ends it", async () => {
  const f = await desktop({ keepRunning: false });
  try {
    const win = f.openMain(), viewer = new f.Window();
    await f.attentionSurfaces.sync(); await settle();
    win.close(); await settle();
    assert.deepEqual(f.quits, []);
    viewer.close(); await settle();
    assert.deepEqual(f.quits, ["owner"]);
  } finally { f.dispose(); }
});

test("a swapped main window, a closing splash and a closing bubble never end Murage", async () => {
  const f = await desktop({ keepRunning: false });
  try {
    const splash = new f.Window();
    await f.attentionSurfaces.sync(); await settle();
    const old = f.openMain(); splash.destroy(); await settle();
    const fresh = f.openMain(); old.destroy(); await settle();
    assert.equal(fresh.isDestroyed(), false);
    for (const each of [...f.live]) if (each !== fresh) each.close();
    await settle();
    assert.deepEqual([f.quits, f.cause()], [[], null]);
    fresh.close(); await settle();
    assert.deepEqual(f.quits, ["owner"]);
  } finally { f.dispose(); }
});

test("a splash that closes for the window that follows it does not end the start, with floats up", async () => {
  const f = await desktop({ keepRunning: false, startupSplashClosing: true });
  try {
    const splash = new f.Window();
    await f.attentionSurfaces.sync(); await settle();
    splash.destroy(); await settle();
    assert.deepEqual(f.quits, []);
  } finally { f.dispose(); }
});

test("a main window closed before its first paint takes the splash with it, and Murage ends", async () => {
  const f = await desktop({ keepRunning: false });
  try {
    const splash = new f.Window(), win = f.openMain();
    win.once("closed", () => splash.destroy());
    await f.attentionSurfaces.sync(); await settle();
    win.close(); await settle();
    assert.equal(f.quits.length, 1);
  } finally { f.dispose(); }
});

for (const keepRunning of [false, true]) test(`closing the window while it is being replaced, keep running ${keepRunning ? "on: hidden, nothing ends" : "off: ends Murage with the dock and bubble on"}`, async () => {
  const f = await desktop({ keepRunning });
  try {
    const old = f.openMain();
    await f.attentionSurfaces.sync(); await settle();
    assert.equal(f.swap(old), true);
    old.close(); await settle();
    assert.deepEqual([f.quits, old.isDestroyed(), old.isVisible()], keepRunning ? [[], false, false] : [["owner"], true, true]);
  } finally { f.dispose(); }
});
