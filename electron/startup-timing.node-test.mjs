// SPDX-License-Identifier: AGPL-3.0-or-later
// FIRSTRUN-1019 slice A: the splash's clock. Grace, dwell, the stage line and the hand-off to the main window (tests A1 to A9, A14).
// Fake timers and fake windows throughout: nothing here waits in real time.

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { EventEmitter } from "node:events";
import vm from "node:vm";
import path from "node:path";
import { guardSettingsWindowClose } from "./window-chrome.mjs";
import {
  SPLASH_FADE_AT_MS, SPLASH_FADE_MS, SPLASH_GRACE_MS, SPLASH_MIN_DWELL_MS, createStartupSplash, splashMode,
} from "./startup-splash.mjs";

const main = readFileSync(new URL("./main.mjs", import.meta.url), "utf8");

function fakeClock() {
  let now = 0, id = 0;
  const queue = [];
  const timers = {
    now: () => now,
    setTimeout: (fn, ms) => { const handle = { id: ++id, at: now + ms, fn }; queue.push(handle); return handle; },
    clearTimeout: (handle) => { const at = queue.indexOf(handle); if (at >= 0) queue.splice(at, 1); },
  };
  const advance = (to) => {
    for (;;) {
      queue.sort((a, b) => a.at - b.at || a.id - b.id);
      const next = queue[0];
      if (!next || next.at > to) break;
      queue.shift(); now = next.at; next.fn();
    }
    now = to;
  };
  return { timers, advance, pending: () => queue.length, get now() { return now; } };
}

function fixture(options = {}) {
  const clock = fakeClock();
  const log = { shown: [], js: [], marks: [], reveals: [], windows: [] };
  class Window extends EventEmitter {
    constructor(opts) { super(); this.opts = opts; this.dead = false; log.windows.push(this); this.webContents = Object.assign(new EventEmitter(), { setWindowOpenHandler() {}, executeJavaScript: (code) => { log.js.push({ at: clock.now, code }); return Promise.resolve(); } }); }
    loadURL() { return Promise.resolve(); }
    show() { log.shown.push(clock.now); }
    isDestroyed() { return this.dead; }
    destroy() { this.dead = true; }
  }
  const splash = createStartupSplash({ BrowserWindow: Window, mode: "tip", timers: clock.timers, onMark: (name) => log.marks.push([name, clock.now]), ...options });
  const reveal = () => log.reveals.push(clock.now);
  const lines = () => log.js.filter((entry) => entry.code.includes('"kind":"line"'));
  return { clock, log, splash, reveal, lines };
}

test("A0 the constants are the spec's: 600 grace, 1200 dwell, stage line at 1600, same daily handoff", () => {
  assert.deepEqual([SPLASH_GRACE_MS, SPLASH_MIN_DWELL_MS, SPLASH_FADE_AT_MS, SPLASH_FADE_MS], [600, 1200, 1600, 800]);
});

test("A1 grace: a window ready at 400 ms never shows the splash", () => {
  const f = fixture();
  assert.equal(f.log.windows[0].opts.show, false, "created hidden");
  f.clock.advance(400);
  assert.deepEqual(f.log.shown, []);
  f.splash.whenRevealable(f.reveal);
  assert.deepEqual(f.log.reveals, [400], "the window opens at once");
  f.clock.advance(5000);
  assert.deepEqual(f.log.shown, [], "the grace timer was cancelled: nothing of ours ever appears");
  assert.deepEqual(f.log.marks, []);
});

test("A2 grace: a window ready at 700 ms shows the splash at 600 ms and reveals at 1800 ms (dwell)", () => {
  const f = fixture();
  f.clock.advance(599);
  assert.deepEqual(f.log.shown, []);
  f.clock.advance(600);
  assert.deepEqual(f.log.shown, [600]);
  assert.deepEqual(f.log.marks, [["splash.shown", 600]]);
  f.clock.advance(700);
  f.splash.whenRevealable(f.reveal);
  f.clock.advance(1799);
  assert.deepEqual(f.log.reveals, []);
  f.clock.advance(1800);
  assert.deepEqual(f.log.reveals, [1800]);
  f.clock.advance(10000);
  assert.deepEqual(f.log.reveals, [1800], "once");
});

test("A3 dwell never delays the reveal by more than 1200 ms", () => {
  for (const ready of [601, 700, 900, 1500, 1700, 1900, 2300, 2500, 3000, 9000]) {
    const f = fixture();
    f.clock.advance(ready);
    f.splash.whenRevealable(f.reveal);
    f.clock.advance(ready + 5000);
    assert.equal(f.log.reveals.length, 1, `ready ${ready}`);
    assert.ok(f.log.reveals[0] >= ready, `ready ${ready}: never before the window is ready`);
    assert.ok(f.log.reveals[0] - ready <= SPLASH_MIN_DWELL_MS, `ready ${ready}: held ${f.log.reveals[0] - ready}`);
  }
});

test("A4 the line appears at 1600 and the daily handoff keeps its original deadline", () => {
  const f = fixture();
  f.clock.advance(1599);
  assert.equal(f.lines().length, 0);
  f.clock.advance(1600);
  assert.deepEqual(f.lines().map((entry) => entry.at), [1600]);
  assert.deepEqual(f.log.marks.map((entry) => entry[0]), ["splash.shown", "splash.line"]);
  f.clock.advance(9000);
  assert.equal(f.lines().length, 1, "one line reveal, never a second");
  // a window that becomes ready in the middle of the fade is shown when the fade is done
  const g = fixture();
  g.clock.advance(2000);
  g.splash.whenRevealable(g.reveal);
  g.clock.advance(3000);
  assert.deepEqual(g.log.reveals, [1600 + SPLASH_FADE_MS]);
  // and one that is ready well after it is shown at once
  const h = fixture();
  h.clock.advance(5000);
  h.splash.whenRevealable(h.reveal);
  assert.deepEqual(h.log.reveals, [5000]);
});

test("A4b a window ready before 1600 ms (even at 1599) cancels the line", () => {
  const f = fixture();
  f.clock.advance(1599);
  f.splash.whenRevealable(f.reveal);
  f.clock.advance(5000);
  assert.equal(f.lines().length, 0);
  assert.deepEqual(f.log.reveals, [1800]);
});

test("A5 first install and update show the line without a hold, never over a memory upgrade", () => {
  for (const mode of ["first", "update"]) {
    const f = fixture({ mode });
    f.clock.advance(6000);
    assert.deepEqual(f.lines().map(entry => entry.at), [1600], mode);
    assert.deepEqual(f.log.shown, [600], mode);
  }
  const memory = fixture();
  memory.clock.advance(300);
  memory.splash.set({ mode: "blocking", keepOpen: true, title: "x" });
  memory.clock.advance(6000);
  assert.equal(memory.lines().length, 0, "an upgrade view never fades");
  assert.deepEqual(memory.log.shown, [300], "an upgrade is not held back by the grace");
  const classic = fixture({ mode: undefined });
  assert.equal(classic.log.windows[0].opts.show, true, "the window made for a memory upgrade when there was no splash is drawn at once");
  classic.clock.advance(6000);
  assert.equal(classic.lines().length, 0);
});

test("A6 reduced motion: no fade, reveal not held for a fade", () => {
  const f = fixture({ reducedMotion: true });
  f.clock.advance(1700);
  f.clock.advance(2000);
  assert.deepEqual(f.lines().map(entry => entry.at), [1600]);
  f.splash.whenRevealable(f.reveal);
  assert.deepEqual(f.log.reveals, [2000], "dwell long over, nothing else holds it");
  const g = fixture({ reducedMotion: true });
  g.clock.advance(700);
  g.splash.whenRevealable(g.reveal);
  g.clock.advance(3000);
  assert.deepEqual(g.log.reveals, [1800], "the dwell still applies");
});

test("A7 nothing but the main window's own ready-to-show ever reveals it, and the hold is bounded and fires once", () => {
  // rc7 deliberately has no timer that shows a window that has not painted (startup-paint.test.mjs): the splash must not add one
  const f = fixture();
  f.clock.advance(60000);
  assert.deepEqual(f.log.reveals, [], "no reveal without the window's ready");
  f.splash.whenRevealable(f.reveal);
  assert.deepEqual(f.log.reveals, [60000]);
  f.clock.advance(120000);
  assert.deepEqual(f.log.reveals, [60000], "exactly once");
  const late = fixture();
  late.clock.advance(700);
  late.splash.whenRevealable(late.reveal);
  late.clock.advance(701);
  late.splash.close();
  late.clock.advance(60000);
  assert.deepEqual(late.log.reveals, [], "closing the splash during the dwell drops the pending reveal (the caller's own paths close and reveal)");
});

// ---- the real createWindow from main.mjs, with a real splash on a fake clock

const createWindowBody = main.slice(main.indexOf("function createWindow("), main.indexOf("// Local-control screen preview"));
function windowFixture({ quiet = false, onUserClose } = {}) {
  const f = fixture({ onUserClose });
  const marks = [];
  class MainWindow extends EventEmitter {
    visible = false;
    destroyed = false;
    webContents = Object.assign(new EventEmitter(), { setWindowOpenHandler() {}, getURL: () => "" });
    isDestroyed() { return this.destroyed; }
    show() { this.visible = true; this.shownAt = f.clock.now; }
    loadURL() { return new Promise(() => {}); }
  }
  const noop = () => {};
  const ctx = vm.createContext({
    BrowserWindow: MainWindow, app: { isPackaged: true }, desktopRecoveryMode: false,
    screen: { getPrimaryDisplay: () => ({ id: 1, workArea: {} }), getAllDisplays: () => [] },
    resolveWindowState: () => ({ bounds: {} }), readWindowState: noop, readPersistedSkin: noop,
    nativeTheme: {}, skinChrome: () => ({}), windowChromeOptions: () => ({}), APP_ICON: "",
    guardSettingsWindowClose,
    path, __dirname: "/fixture", process: { platform: "linux", env: {} },
    rendererOriginArguments: () => [], trustedRendererOrigin: noop, cloudHome: null, cloudLive: {},
    slog: noop, desktopMark: (name) => marks.push([name, f.clock.now]), startupSplash: f.splash,
    closeStartupSplash: () => { f.splash.close(); ctx.startupSplash = null; ctx.splashClosedAt = f.clock.now; },
    pendingRevealWindows: new Set(), attachUpdaterWindow: noop, installWindowStatePersistence: noop,
    applyUnreadBadge: noop, createMainWindowOpenHandler: noop, createMainNavigationGuard: () => ({ willNavigate: noop, willRedirect: noop }),
    createRendererRecovery: () => ({}), attachLoadFailureRecovery: () => ({}), loadFailureRecoveries: new WeakMap(), serverReady: true, SERVER_PORT: 8799, noteVersionStarted: noop,
    startupIpc: { deliver: noop }, setTimeout: noop,
    appReadiness: { track: noop, flush: noop, ready: () => true, defer: noop }, cloudLinks: { drain: noop }, rendererSessions: { track: noop }, deliverPackageInstall: noop, flushCloudLinkEvent: noop,
  });
  vm.runInContext(createWindowBody, ctx);
  const win = ctx.createWindow({ quiet });
  return { ...f, ctx, win, marks };
}

test("A7b a window closed or swapped during a scheduled dwell is never shown; the swap still takes the reveal over", () => {
  const closed = windowFixture();
  closed.clock.advance(700);
  closed.win.emit("ready-to-show");
  assert.equal(closed.win.visible, false, "held for the dwell");
  closed.win.destroyed = true;
  closed.clock.advance(5000);
  assert.equal(closed.win.visible, false, "a destroyed window is never shown");

  const swapped = windowFixture();
  swapped.clock.advance(700);
  swapped.win.emit("ready-to-show");
  assert.equal(swapped.ctx.pendingRevealWindows.has(swapped.win), true, "still pending (a swap can take it over) until the moment it is shown");
  swapped.ctx.pendingRevealWindows.delete(swapped.win); // what replaceMainWindow does
  swapped.clock.advance(5000);
  assert.equal(swapped.win.visible, false, "the swapped-out window is never shown");

  const normal = windowFixture();
  normal.clock.advance(700);
  normal.win.emit("ready-to-show");
  normal.clock.advance(1799);
  assert.equal(normal.win.visible, false);
  normal.clock.advance(1800);
  assert.equal(normal.win.visible, true);
  assert.equal(normal.win.shownAt, 1800);
  assert.equal(normal.ctx.splashClosedAt, 1800, "the splash closes in the same moment as the show");
  assert.deepEqual(normal.marks.filter((m) => m[0] === "splash.handoff"), [["splash.handoff", 1800]]);
  assert.equal(normal.ctx.pendingRevealWindows.has(normal.win), false);
});

test("A7c quiet launches close the splash at ready-to-show with no dwell", () => {
  const f = windowFixture({ quiet: true });
  f.clock.advance(700);
  f.win.emit("ready-to-show");
  assert.equal(f.ctx.splashClosedAt, 700);
  assert.equal(f.win.visible, false, "a quiet window is not shown");
  const fast = windowFixture();
  fast.win.emit("ready-to-show");
  assert.equal(fast.win.visible, true, "ready inside the grace: shown at once");
  assert.equal(fast.log.shown.length, 0, "and the splash was never drawn");
});

test("A8 login launch and backup-mode relaunch create no splash (existing behaviour pinned)", () => {
  const at = main.lastIndexOf("startupSplash = createStartupSplash({ BrowserWindow, dark:");
  assert.ok(at > 0, "the packaged start creates the splash here");
  const before = main.slice(Math.max(0, at - 1400), at);
  assert.match(before, /app\.isPackaged && !process\.argv\.includes\(BACKUP_MODE_ARGUMENT\) && !process\.argv\.includes\("--murage-login"\)/);
  assert.match(before, /if \(!wasOpenedAtLogin\) \{/);
  assert.match(before, /getLoginItemSettings\(\)\.wasOpenedAtLogin === true/);
  assert.equal(main.split("startupSplash = createStartupSplash(").length - 1, 2, "one at start, one for a memory upgrade that has no splash");
});

test("A9 mode is first with no last-started-version and no picture, update when firstStartOfVersion, else tip", () => {
  const dir = path.resolve("/fixture/userData");
  const files = new Map();
  const fsImpl = { existsSync: (file) => files.has(file), readFileSync: (file) => files.get(file) };
  const version = "1.0.19", record = path.join(dir, "last-started-version"), picture = { v: 1 };
  assert.equal(splashMode({ userData: dir, appVersion: version, picture: null, fsImpl }), "first");
  assert.equal(splashMode({ userData: dir, appVersion: version, picture, fsImpl }), "tip", "a saved picture means it has started before");
  files.set(record, "1.0.18\n");
  assert.equal(splashMode({ userData: dir, appVersion: version, picture: null, fsImpl }), "update");
  assert.equal(splashMode({ userData: dir, appVersion: version, picture, fsImpl }), "update");
  files.set(record, "1.0.19\n");
  assert.equal(splashMode({ userData: dir, appVersion: version, picture: null, fsImpl }), "tip");
  assert.equal(splashMode({ userData: () => dir, appVersion: () => version, picture, fsImpl }), "tip");
  assert.equal(splashMode({ userData: "relative", appVersion: version, fsImpl }), "tip", "an unreadable location is a daily start");
  assert.doesNotMatch(main, /readStartupPicture/);
  assert.match(main, /const mode = splashMode\(\{ userData: splashUserData, appVersion: splashVersion \}\)/);
  assert.match(main, /startupSplash = createStartupSplash\(\{ BrowserWindow, dark: [^\n]*mode, picture, workArea:/);
});

test("A14 closing the splash clears the grace, line and slow timers", () => {
  const f = fixture();
  assert.equal(f.clock.pending(), 3, "grace, line and slow timers");
  f.splash.close();
  assert.equal(f.clock.pending(), 0);
  f.clock.advance(10000);
  assert.deepEqual(f.log.shown, []);
  assert.equal(f.lines().length, 0);
  const shown = fixture();
  shown.clock.advance(700);
  shown.splash.close();
  assert.equal(shown.clock.pending(), 0, "the line timer is gone too once drawn");
  shown.clock.advance(10000);
  assert.equal(shown.lines().length, 0);
});

test("A14b the 1.0.18 timeline marks are kept: created in main, shown and line from the splash clock, handoff at the reveal", () => {
  assert.match(main, /desktopMark\("splash\.created"\)/);
  assert.match(main, /desktopMark\("splash\.handoff"\)/);
  assert.match(main, /onMark: desktopMark/);
  assert.doesNotMatch(main, /desktopMark\("splash\.shown"\)/, "shown is marked when the grace draws the window");
});

// Run the packaged creation, attempt loop and recovery path with the actual data page.
import { JSDOM } from "jsdom";
import { startupFailedSentence } from "./installation-recovery-controller.mjs";
import { openInstallationRecoveryWindow } from "./installation-recovery-window.mjs";
import { explicitBackupReturn } from "./backup-startup.mjs";

function launch(t, { mode = "tip", language = "en", skin = "dark", loadFails = false, retry } = {}) {
  const events = [], clock = fakeClock();
  let page;
  class Window extends EventEmitter {
    constructor(opts) {
      super(); this.opts = opts;
      this.webContents = Object.assign(new EventEmitter(), {
        setWindowOpenHandler() {}, executeJavaScript: async code => page.eval(code),
      });
    }
    loadURL(url) {
      page = new JSDOM(decodeURIComponent(url.slice(url.indexOf(",") + 1)), { runScripts: "dangerously" }).window;
      t.after(() => page.close());
      if (loadFails) return Promise.reject(Error("load failed"));
    }
    async loadFile(file) { this.file = file; }
    show() { events.push("show"); }
    isDestroyed() { return this.closed === true; }
    close() {
      this.emit("close", { preventDefault: () => assert.fail("close cancelled") });
      this.closed = true;
      this.emit("closed");
      ctx.app.emit("window-all-closed");
    }
    setMinimizable(value) { this.minimizable = value; }
    setSkipTaskbar(value) { this.skip = value; }
  }
  const noop = () => {};
  const ctx = vm.createContext({
    createStartupSplash: opts => createStartupSplash({ ...opts, timers: clock.timers }),
    BrowserWindow: Window, nativeTheme: { shouldUseDarkColors: false }, readPersistedSkin: () => skin,
    app: Object.assign(new EventEmitter(), {
      isPackaged: true, getLocale: () => language, quit: () => events.push("quit"),
      getPath(name) { assert.equal(name, "userData"); return "/fixture/profile"; },
    }),
    process: { platform: "darwin", uptime: () => 0 }, mode, picture: null, APP_ICON: "", splashVersion: () => "1.0.28", reducedMotion: true,
    desktopMark: noop, startupSplash: null, startupIpc: { requestWhatsNew: () => events.push("new") },
    setTimeout: fn => fn(), desktopShutdownStarted: false,
    serverStartFailureCode: null, serverReady: false, desktopDataDir: null, desktopRequestedDataDir: null, updateRecoveryDescriptor: null,
    backgroundLifecycle: null, startupSplashClosing: false, startupDecisionPending: false, desktopStartupFulfilled: true, mainWindow: null,
    deferredStartup: { size: 0, presented: noop }, updateRecoveryWords: () => ({}), backupScheduleHost: null,
    returnAuthority: {}, explicitBackupReturn, returnToWorkspaceAfterBackup: { retry: retry ?? (() => events.push("retry")) },
    startupFailedSentence, LOG_DIR: "/fixture", path, __dirname: "", electronIpcMain: { handle: noop, removeHandler: noop }, dialog: {},
    canRestoreSeparateInstallation: noop, canSetAsideForeignLease: noop, canCaptureSeparateInstallation: noop,
    runSnapshotDesktopRecovery: noop, runSeparateDesktopRecovery: noop, runEncryptedSeparateDesktopRecovery: noop,
    runDesktopRecovery: noop, requireDesktopBackupTool: noop, closeStartupSplash: () => events.push("close"),
    openInstallationRecoveryWindow(options) { events.push(options.context); return openInstallationRecoveryWindow(options); },
  });
  const part = (from, to) => main.slice(main.indexOf(from), main.indexOf(to, main.indexOf(from)));
  vm.runInContext(part("let shutdownCause = null;", "function recordStartupRefusal")
    + part("let desktopRecoveryMode = false;", "let secureCredentials =")
    + part("function reopenUpdateRecoveryIfNeeded(", "let backupToolSettleUntil")
    + part('app.on("window-all-closed"', 'app.on("will-quit"')
    + `function failStart(serverStartLowDisk) { ${part("if (app.isPackaged && !serverReady)", "if (serverReady && companionEnabledAtRest())")} }`
    + part("function showDesktopRecovery(", "function canRestoreSeparateInstallation")
    + part("function closeSplashWhenNoMainWindow(", "// A Cloud link")
    + main.split("\n").find(line => line.includes("startupSplash = createStartupSplash(") && line.includes("version: splashVersion")), ctx);
  const splash = ctx.startupSplash, doc = page.document;
  const click = id => {
    doc.getElementById(id)?.click();
    splash.win.webContents.emit("page-title-updated", { preventDefault() {} }, doc.title);
  };
  return { ctx, splash, doc, click, clock, events, parts: () => [...doc.querySelectorAll(".sg")].map(el => el.className) };
}

test("B1 the saved skin wins", t => {
  assert.equal(launch(t).splash.win.opts.backgroundColor, "#0a0a0a");
});

test("B1 each part is earned by a real milestone", t => {
  const { splash, parts, doc, clock } = launch(t);
  assert.deepEqual(parts(), ["sg now", "sg", "sg", "sg"]);
  clock.advance(600);
  splash.stage("module.loaded");
  clock.advance(1599);
  assert.equal(doc.getElementById("p").textContent, "");
  clock.advance(1600);
  assert.equal(doc.getElementById("p").textContent, "Opening your conversations");
  for (const [name, done] of [["database.open", 1], ["store.ready", 2], ["skillSweep.done", 3], ["listen", 3], ["ready", 4]]) {
    splash.stage(name);
    assert.deepEqual(parts(), Array.from({ length: 4 }, (_, i) => i < done ? "sg done" : i === done ? "sg now" : "sg"));
    assert.equal(doc.getElementById("pb").hasAttribute("aria-valuenow"), false);
  }
  assert.equal(doc.getElementById("p").textContent, "");
});

test("B2 slow at fifteen seconds, including update and first install, without adding a quit action", t => {
  for (const mode of ["tip", "first", "update"]) {
    const { splash, clock, events, doc, click } = launch(t, { mode });
    clock.advance(14999);
    click("slowQuit");
    assert.deepEqual(events, ["show"]);
    clock.advance(15000);
    assert.equal(splash.win.minimizable, true);
    assert.equal(splash.win.skip, false);
    assert.equal(doc.querySelector("h1").textContent, mode === "update" ? "Finishing the update" : "Murage is still working");
    assert.match(doc.getElementById("e").textContent, /15/);
    assert.equal(doc.getElementById("slowQuit"), null);
    splash.win.webContents.emit("page-title-updated", {}, "murage-splash:quit:1");
    assert.deepEqual(events, ["show"]);
  }
});

test("B3 the rescue copy alone earns a percentage and clears it on the next step", t => {
  const { splash, clock, doc, parts } = launch(t);
  clock.advance(16000);
  splash.bootStep("database.memory-rescue-copy:42");
  assert.equal(doc.getElementById("pb").getAttribute("aria-valuenow"), "42");
  assert.equal(parts()[0], "sg num");
  assert.equal(doc.getElementById("e").textContent, "42%");
  splash.step("Opening your memory");
  assert.equal(parts()[0], "sg now");
  assert.equal(doc.getElementById("pb").hasAttribute("aria-valuenow"), false);
});

for (const mode of ["tip", "first", "update"]) test(`B4 native close stays available on ${mode} starts`, t => {
  for (const ms of [600, 15000]) {
    const { splash, clock, events } = launch(t, { mode });
    clock.advance(ms);
    splash.win.emit("close", { preventDefault: () => assert.fail("native close was cancelled") });
    assert.deepEqual(events, ["show"]);
  }
});

for (const [reason, phrase] of [["STARTUP_FAILED", "More options has the details"], ["DISK_FULL", "disk is full"], ["PORT_CONFLICT", "ports"], ["STARTUP_SLOW", "longer than usual"]]) {
  test(`B5 ${reason} inside grace stays visible until More options opens the original recovery`, async t => {
    const { ctx, events, splash, parts, doc, clock, click } = launch(t);
    splash.stage("database.open");
    ctx.showDesktopRecovery(reason, { startupCode: "SERVER_EXIT_1" });
    ctx.closeSplashWhenNoMainWindow();
    await new Promise(setImmediate); // let the page acknowledge the failure before advancing its clock
    clock.advance(16000);
    assert.deepEqual(events, ["show"]);
    assert.equal(doc.querySelector("h1").textContent, "Murage couldn't finish starting");
    assert.ok(doc.getElementById("why").textContent.includes(phrase));
    assert.equal(doc.getElementById("code").textContent.includes("SERVER_EXIT_1"), reason === "STARTUP_FAILED");
    assert.deepEqual(parts(), ["sg done", "sg fail", "sg", "sg"]);
    assert.equal(splash.win.skip, false);
    click("more");
    assert.equal(events[1]?.startupFailure, reason === "STARTUP_FAILED" ? "unnamed" : "not-data");
    assert.equal(events[2], "close");
  });
}

test("B11 macOS Dock reopens an acknowledged disk-full failure once after close", async t => {
  const { ctx, splash, clock, events, doc } = launch(t);
  ctx.app.emit("activate");
  ctx.failStart(true);
  ctx.app.emit("activate");
  await new Promise(setImmediate);
  clock.advance(3001);
  assert.match(doc.getElementById("why").textContent, /disk is full/);
  ctx.app.emit("activate");
  assert.deepEqual(events, ["show"]);
  splash.win.close();
  assert.deepEqual(events, ["show"]);
  ctx.app.emit("activate");
  assert.equal(events[1]?.startupFailure, "not-data");
  assert.match(events[1].reason, /disk is full/);
  const recovery = vm.runInContext("recoveryWindow", ctx);
  assert.equal(recovery.file, path.join("recovery", "index.html"));
  ctx.app.emit("activate");
  assert.equal(events.filter(e => e?.startupFailure).length, 1);
  assert.equal(ctx.app.listenerCount("activate"), 1);
});

test("B6 retry uses the normal return once and failure Quit remains available", async t => {
  const a = launch(t);
  a.click("retry");
  assert.deepEqual(a.events, []);
  a.ctx.showDesktopRecovery("STARTUP_FAILED", { startupCode: "invalid path" });
  a.click("retry"); a.click("retry");
  assert.deepEqual(a.events, ["show", "retry"]);
  assert.ok(!a.doc.body.textContent.includes("invalid path"));
  const b = launch(t);
  b.ctx.showDesktopRecovery("PORT_CONFLICT");
  b.click("failedQuit");
  assert.deepEqual(b.events, ["show", "quit"]);
});

test("B7 the live bar names the current work without inventing a percent", t => {
  const { splash, clock, doc } = launch(t);
  clock.advance(1600);
  splash.stage("database.open");
  assert.equal(doc.getElementById("pb").getAttribute("aria-valuetext"), "Opening Murage. Loading your memory.");
  assert.equal(doc.getElementById("pb").hasAttribute("aria-valuenow"), false);
  splash.stage("ready");
  assert.equal(doc.getElementById("pb").getAttribute("aria-valuetext"), "Opening Murage.");
});

test("B8 a refused retry still reaches the full recovery page", async t => {
  const { ctx, click, events } = launch(t, { retry: async () => { throw Error("unavailable"); } });
  ctx.showDesktopRecovery("DISK_FULL");
  click("retry");
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(events.map(e => e?.startupFailure ?? e), ["show", "not-data", "close"]);
});

test("B9 a slow first paint adds no Quit while the main window loads", () => {
  let quits = 0;
  const f = windowFixture({ onUserClose: () => { quits++; } });
  f.clock.advance(15_000);
  f.splash.win.webContents.emit("page-title-updated", { preventDefault() {} }, "murage-splash:quit:1");
  assert.equal(quits, 0);
  assert.equal(f.win.visible, false);
  f.win.emit("ready-to-show");
  assert.equal(f.win.shownAt, 15_000);
});

for (const loss of ["load", "rejection", "timeout", "crash", "hang"]) {
  test(`B10 ${loss} on the failure page opens the original recovery once`, async t => {
    const { ctx, splash, clock, events } = launch(t, { loadFails: loss === "load" });
    const contents = splash.win.webContents;
    const reply = Promise.withResolvers();
    if (loss === "load") await new Promise(setImmediate);
    if (loss === "rejection") contents.executeJavaScript = async () => { throw Error("renderer gone"); };
    if (loss === "timeout") contents.executeJavaScript = () => reply.promise;
    ctx.showDesktopRecovery("DISK_FULL");
    await new Promise(setImmediate);
    if (loss === "timeout") {
      clock.advance(2999);
      assert.deepEqual(events, ["show"]);
      clock.advance(3000);
      reply.resolve(270);
    }
    if (loss === "crash" || loss === "hang") {
      clock.advance(3000);
      assert.deepEqual(events, ["show"]);
      if (loss === "crash") contents.emit("render-process-gone");
      else splash.win.emit("unresponsive");
    }
    await new Promise(setImmediate);
    assert.deepEqual(events.map(e => e?.startupFailure ?? e), [...(loss === "load" ? [] : ["show"]), "not-data", "close"]);
    assert.match(events.at(-2).reason, /disk is full/);
    contents.emit("render-process-gone");
    clock.advance(16000);
    assert.equal(events.filter(e => e?.startupFailure).length, 1);
  });
}
