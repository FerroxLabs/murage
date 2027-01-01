import { readFileSync } from "node:fs";
import { expect, it, vi } from "vitest";
import { BACKUP_PROGRESS_STEPS, backupProgressKind, backupWorkerView, openBackupProgressWindow } from "./backup-progress-window.mjs";
import { BACKUP_WORKER_STEPS } from "../shared/backup-progress.mjs";
import { JSDOM } from "jsdom";
import { EventEmitter } from "node:events";
import vm from "node:vm";
import * as progressWindow from "./backup-progress-window.mjs";
import { desktopStepUpLanguage, STEP_UP_LANGUAGES } from "./step-up-locale.mjs";
import { createBackupReturn, runOfflineBackup } from "./backup-offline-return.mjs";
import { createStartupSplash } from "./startup-splash.mjs";
import { backupStartupDispatch } from "./backup-startup.mjs";

function fakeWindow() {
  const scripts = [];
  class BrowserWindow extends EventEmitter {
    constructor(options) {
      super();
      this.options = options;
      this.webContents = Object.assign(new EventEmitter(), { setWindowOpenHandler() {}, executeJavaScript: async code => { scripts.push(code); } });
    }
    loadFile(file, options) { this.file = file; this.loadOptions = options; return Promise.resolve(); }
    isDestroyed() { return Boolean(this.destroyed); }
    async loadURL() {}
    show() { this.emit("show"); }
    close() {
      let cancelled = this.options.closable === false;
      this.emit("close", { preventDefault() { cancelled = true; } });
      if (!cancelled) { this.closed = true; this.destroy(); }
    }
    destroy() { if (!this.destroyed) { this.destroyed = true; this.emit("closed"); } }
  }
  return { BrowserWindow, scripts };
}

it("shows real stages in order, ignores repeats and steps backwards, and closes", async () => {
  const { BrowserWindow, scripts } = fakeWindow();
  const progress = openBackupProgressWindow({ BrowserWindow, baseDir: "/app/electron", skin: "light" });
  expect(progress.window.file.endsWith("progress.html")).toBe(true);
  expect(progress.window.options.closable).toBe(false);
  progress.stage("references"); progress.stage("capture"); progress.stage("capture"); progress.stage("references"); progress.stage("nonsense"); progress.stage("artifact-readback"); progress.stage("return");
  await new Promise(resolve => setTimeout(resolve, 10));
  expect(scripts.map(code => Number(/setBackupProgress\((\d)/.exec(code)[1]))).toEqual([1, 2, 3, 4]);
  // The app tears it down with destroy(): close() on a closable:false window is ignored (RC6, backup-offline-return.test.mjs).
  progress.close(); expect(progress.window.destroyed).toBe(true); expect(progress.window.closed).toBeUndefined();
  expect(Object.values(BACKUP_PROGRESS_STEPS)).toEqual([1, 2, 3, 4]);
});

it("the first armed backup opens the screen before the capture and the capture reports each stage", async () => {
  const run = launch(["--backup"], "handoff-armed");
  await run.start();
  await run.finished;
  expect(run.events).toEqual(["progress", "tool", "capture"]);
  expect(main.indexOf("openBackupProgressWindow({BrowserWindow")).toBeGreaterThan(0);
  expect(main.indexOf("openBackupProgressWindow({BrowserWindow")).toBeLessThan(main.indexOf("backupProgress=openProgress();"));
  expect(main.indexOf("backupProgress=openProgress();")).toBeLessThan(main.indexOf("backupScheduleHost.resumeOffline()"));
  expect(main).toContain("reportProgress:name=>backupProgress?.stage(name)");
  const host = readFileSync(new URL("./backup-schedule-host.mjs", import.meta.url), "utf8");
  for (const name of ["references", "capture", "artifact-readback", "return"]) expect(host).toContain(`stage("${name}")`);
  const html = readFileSync(new URL("./recovery/progress.html", import.meta.url), "utf8");
  // 1.0.7: the page no longer says "first backup" for every backup.
  expect(html).toContain("<title>Murage</title>");
  expect(html).not.toContain("Setting up your first backup");
  expect(main).toContain("kind:backupProgressKind(backupScheduleHost.internalStatus())");
  for (const [kind, label] of [["first", "First backup"], ["backup", "Backup"], ["update", "Backup before the update"]]) {
    expect(progressPage({ kind }).text("kind")).toBe(label);
  }
  expect(readFileSync(new URL("./recovery/progress.css", import.meta.url), "utf8")).toContain("prefers-reduced-motion");
});

it("1.0.7: the heading follows the kind of backup, and anything unreadable reads as an ordinary backup", () => {
  const verified = { lastVerified: { jobId: "a".repeat(64) } };
  expect(backupProgressKind({ job: { occurrence: "3:manual:x" } })).toBe("first");
  expect(backupProgressKind({ ...verified, job: { occurrence: "3:manual:x" } })).toBe("backup");
  expect(backupProgressKind({ ...verified, job: { occurrence: "3:daily:2026-10-26" } })).toBe("backup");
  expect(backupProgressKind({ job: { occurrence: "3:upgrade:update-1:h" } })).toBe("update");
  expect(backupProgressKind(null)).toBe("backup");
  expect(backupProgressKind({ ...verified, job: { occurrence: 7 } })).toBe("backup");
  for (const [kind, shown] of [["first", "first"], ["update", "update"], ["backup", "backup"], ["<script>", "backup"], [undefined, "backup"]]) {
    const { BrowserWindow } = fakeWindow();
    const progress = openBackupProgressWindow({ BrowserWindow, baseDir: "/app/electron", kind });
    expect(progress.window.loadOptions).toEqual({ query: { kind: shown } });
  }
});

it("1.0.12: every worker step has a place on the bar, always inside the capture's stretch of it", () => {
  let previous = 2;
  for (const step of BACKUP_WORKER_STEPS) {
    const start = backupWorkerView({ step }), end = backupWorkerView({ step, done: 5, total: 5 });
    expect(start, step).not.toBeNull();
    expect(start.step).toBeGreaterThanOrEqual(previous);
    expect(end.step).toBe(start.step);
    expect(end.step).toBeLessThanOrEqual(3);
    expect(start).not.toHaveProperty("percent");
    expect(end).toEqual(["encrypt", "readback"].includes(step) ? { ...start, done: 5, total: 5 } : start);
    previous = end.step;
  }
  expect(backupWorkerView({ step: "nonsense" })).toBeNull();
  expect(backupWorkerView(null)).toBeNull();
  expect(backupWorkerView({ step: "__proto__" })).toBeNull();
});

it("1.0.12: Checking lights up when the worker's own check starts, and a note from an earlier step can't move it back", async () => {
  const { BrowserWindow, scripts } = fakeWindow();
  const progress = openBackupProgressWindow({ BrowserWindow, baseDir: "/app/electron", skin: "light" });
  progress.stage("references"); progress.stage("capture");
  progress.worker({ step: "encrypt", elapsedMs: 1, done: 10, total: 100 });
  progress.worker({ step: "readback", elapsedMs: 2, done: 0, total: 100 });
  progress.stage("artifact-readback");
  progress.worker({ step: "encrypt", elapsedMs: 3, done: 90, total: 100 });
  progress.stage("return");
  progress.worker({ step: "publish", elapsedMs: 4 });
  await new Promise(resolve => setTimeout(resolve, 10));
  expect(scripts.filter(code => code.includes("setBackupProgress")).map(code => Number(/setBackupProgress\((\d)/.exec(code)[1]))).toEqual([1, 2, 3, 4]);
  expect(scripts.filter(code => code.includes("setBackupDetail"))).toHaveLength(2);
  progress.destroy();
  expect(() => progress.worker({ step: "readback", elapsedMs: 9 })).not.toThrow();
});

function progressPage(query = {}) {
  const page = new JSDOM(readFileSync(new URL("./recovery/progress.html", import.meta.url), "utf8"), {
    url: "file:///app/electron/recovery/progress.html?" + new URLSearchParams(query), runScripts: "outside-only",
  });
  const { window } = page;
  const node = id => window.document.getElementById(id);
  const text = id => node(id)?.textContent.trim();
  let time = new Date(2026, 0, 1, 14, 12).getTime(), tick;
  window.Date = class extends Date { constructor() { super(time); } static now() { return time; } };
  window.setInterval = fn => { tick = fn; };
  window.eval(readFileSync(new URL("./recovery/progress.js", import.meta.url), "utf8"));
  return { window, node, text, advance(ms) { time += ms; tick?.(); } };
}

it("four labelled parts use only measured bytes and discard obsolete counts", () => {
  const { window, node, text } = progressPage();
  const bar = node("bar");
  const parts = () => [...bar.children].map(part => part.className);
  const show = note => { window.setBackupDetail(backupWorkerView(note)); return text("detail"); };
  window.setBackupProgress(2, "dark");
  expect(parts()).toEqual(["sg done", "sg now unc", "sg todo", "sg todo"]);
  expect(show({ step: "database-copy", done: 1, total: 2 })).toBe("Copying your conversations and records");
  expect(show({ step: "inventory" })).toBe("Getting your files ready");
  expect(show({ step: "encrypt", done: 3_100_000_000, total: 9_300_000_000 })).toBe("Locking the copy: 3.1 of 9.3 GB");
  expect(bar.getAttribute("aria-valuetext")).toBe("Step 2 of 4. Copying your work. 3.1 of 9.3 GB");
  expect(parseFloat(bar.querySelector(".now i").style.width)).toBeCloseTo(100 / 3);
  expect(show({ step: "encrypt", done: 1e9, total: 9_300_000_000 })).toBe("Locking the copy: 3.1 of 9.3 GB");
  expect(parseFloat(bar.querySelector(".now i").style.width)).toBeCloseTo(100 / 3);
  expect(show({ step: "encrypt", done: 212e6, total: 640e6 })).toBe("Locking the copy: 212 of 640 MB");
  expect(parseFloat(bar.querySelector(".now i").style.width)).toBeCloseTo(100 * 212 / 640);
  window.setBackupProgress(3, "dark");
  expect(parts()).toEqual(["sg done", "sg done", "sg now unc", "sg todo"]);
  expect(show({ step: "readback", done: 0, total: 100e6 })).toBe("Reading the copy back: 0 of 100 MB");
  expect(bar.querySelector(".now i").style.width).toBe("0%");
  expect(show({ step: "readback", done: 3_100_000_000, total: 9_300_000_000 })).toBe("Reading the copy back: 3.1 of 9.3 GB");
  for (const step of ["readback-hash", "readback"]) {
    expect(show({ step })).toBe("Reading the copy back");
    expect(parts()[2]).toBe("sg now unc");
    expect(bar.getAttribute("aria-valuetext")).toBe("Step 3 of 4. Checking the copy opens");
  }
  window.setBackupProgress(4, "dark");
  expect(text("heading")).toBe("Backup saved and checked");
  expect(text("detail")).toBe("Murage is reopening now.");
  expect(parts()).toEqual(["sg done", "sg done", "sg done", "sg now unc"]);
  window.setBackupDetail({ phase: "constructor" });
  window.setBackupDetail(null);
  expect(text("detail")).toBe("Murage is reopening now.");
});

it("first backup explains the wait, changes after ten minutes even across sleep, and stays done", () => {
  const { text, window, advance, node } = progressPage({ kind: "first" });
  expect(text("status")).toBe("Murage reopens by itself. It is closed so nothing changes while your work is copied. The first backup can take a while.");
  expect(text("started")).toBe("Started 14:12");
  advance(599999);
  expect(text("status")).toContain("The first backup can take a while.");
  advance(120000);
  expect(text("status")).toBe("Still working. A large workspace takes longer. Murage reopens by itself.");
  expect(window.document.body.textContent).not.toMatch(/a moment|minutes left|%/);
  expect(window.document.querySelectorAll('[role="status"],[aria-live]')).toHaveLength(1);
  expect(node("bar").getAttribute("aria-valuemin")).toBe("1");
  expect(node("bar").getAttribute("aria-valuemax")).toBe("4");
  window.setBackupProgress(4, "light");
  advance(600000);
  expect(text("status")).toBe("The copy is in your backup folder.");
  expect(node("started").hidden).toBe(true);
});

it("desktop languages reach the offline page, including decimal commas and English fallback", () => {
  const headings = new Set();
  for (const language of [...STEP_UP_LANGUAGES, "constructor"]) {
    const { BrowserWindow } = fakeWindow();
    const progress = openBackupProgressWindow({ BrowserWindow, baseDir: "/app", language, kind: "update" });
    const { window, text } = progressPage(progress.window.loadOptions.query);
    expect(window.document.documentElement.lang).toBe(language === "constructor" ? "en" : language);
    window.setBackupProgress(2, "light");
    window.setBackupDetail(backupWorkerView({ step: "encrypt", done: 5.8e9, total: 7.2e9 }));
    headings.add(text("heading"));
    if (language === "de") {
      expect(text("kind")).toBe("Sicherung vor dem Update");
      expect(text("detail")).toBe("Kopie wird verschlossen: 5,8 von 7,2 GB");
    }
    if (language === "constructor") expect(text("heading")).toBe("Copying your work");
  }
  expect(headings.size).toBe(STEP_UP_LANGUAGES.length);
});

it("the fixed window can be minimized without allowing close or adding a bridge", () => {
  const { BrowserWindow } = fakeWindow();
  const { window } = openBackupProgressWindow({ BrowserWindow, baseDir: "/app" });
  expect(window.options).toMatchObject({ width: 520, height: 420, minimizable: true, closable: false, resizable: false,
    webPreferences: { sandbox: true, nodeIntegration: false, contextIsolation: true, webviewTag: false } });
  expect(window.options.webPreferences).not.toHaveProperty("preload");
});

// Execute the desktop return and the next launch's routing with Electron at the edge.
const main = readFileSync(new URL("./main.mjs", import.meta.url), "utf8");
const between = (from, to) => {
  const start = main.indexOf(from);
  expect(start, from).toBeGreaterThanOrEqual(0);
  const end = main.indexOf(to, start + from.length);
  expect(end, to).toBeGreaterThan(start);
  return main.slice(start, end);
};
function launch(args, phase, duringInit, mode = "first") {
  const opened = [], events = [];
  const { promise: finished, resolve, reject } = Promise.withResolvers();
  class BrowserWindow extends fakeWindow().BrowserWindow {
    loadFile(...args) { opened.push(this); events.push("progress"); return super.loadFile(...args); }
    static getAllWindows() { return [...opened, scope.startupSplash?.win, scope.win].filter(Boolean); }
  }
  const scope = vm.createContext({ ...progressWindow, backupStartupDispatch, BrowserWindow, __dirname: "/app",
    process: { argv: ["app", ...args], platform: "darwin", uptime: () => 0 },
    withoutBackupBudgetArgument: a => a, BACKUP_MODE_ARGUMENT: "--backup", LANDED_ARGUMENT_PREFIX: "--landed", backupProgress: null,
    backupScheduleHost: { reconcileStartup: () => ({}), internalStatus: () => ({ phase, lastVerified: {} }), pendingUpgrade() {}, publishCommitted() {},
      offlineCeilingMs: () => 1000, resumeOffline: () => { events.push("capture"); return { status: "stopped" }; } },
    desktopStepUpLanguage, systemLanguage: () => "en", ownedDesktopDataDir: () => "/app",
    fs: { readFileSync: () => '{"language":"de"}' }, path: { join: (...parts) => parts.join("/") }, readPersistedSkin: () => "light",
    app: { isPackaged: true, whenReady: () => Promise.resolve(), getLoginItemSettings: () => ({}), getVersion: () => "1.0.28" },
    takeLaunchCloudLink() {}, cloudLive: { start() {} }, desktopMark() {}, assertDesktopStartupActive() {}, closedBackupRequested: false,
    desktopUpdateLaunchPause: () => ({ resume() {} }), readStartupPicture() {}, splashMode: () => mode, createStartupSplash,
    nativeTheme: {}, APP_ICON: null, requestOwnerQuit() {}, session: {}, createServerConnections() {},
    Menu: { buildFromTemplate: () => ({ items: [] }), getApplicationMenu: () => null, setApplicationMenu() {} }, helpStepBacks: () => [],
    acquireDesktopDataOwner() {}, reconcileCompanionOrphans() {}, safeStorageSeal() {}, safeStorage: {},
    initializeSentinelHost() {}, initializeBackupScheduleHost: async () => duringInit?.(scope.startupSplash.win),
    initializeNotifySurfaces() {}, initializeAttentionActions() {}, announceLastBackupFailure() {}, announceLastBackupResult() {}, slog() {},
    desktopBackupTool: { waitReady: async () => { events.push("tool"); } }, runOfflineBackup, returnToWorkspaceAfterBackup() {},
    deferredStartup: { begin: () => ({ assertActive() {}, terminal() {}, observe: resolve, fail: reject }) }, cleanupFailed() {},
    setTimeout, clearTimeout, setImmediate, startupSplash: null, startupSplashClosing: false, startupSplashCloseAttempt: null });
  vm.runInContext(between("const takeBackupProgress=", "function finishUpdateWait(") + between("function closeStartupSplash(", "/** Help menu:"), scope);
  return { opened, scope, events, finished, get splash() { return scope.startupSplash.win; },
    start: () => vm.runInContext(between("const desktopStartup = app.whenReady()", "const upgrade=backupScheduleHost?.pendingUpgrade();") + "}); desktopStartup", scope),
    workspace() {
      Object.assign(scope, { win: new BrowserWindow({}), quiet: false, restored: {}, pendingRevealWindows: new Set(), noteVersionStarted() {} });
      vm.runInContext(between("mainWindow = win;", "win.deferSettingsClose ="), scope);
      expect(scope.mainWindow).toBe(scope.win);
      return scope.win;
    } };
}

it("a splash closed during host initialization cannot leave a stopped window on macOS", async () => {
  const run = launch(["--murage-backup-stopped=2"], "needs-review", splash => splash.close());
  await run.start();
  expect(run.splash.isDestroyed()).toBe(true);
  expect(run.opened).toHaveLength(0);
  run.workspace().emit("ready-to-show");
});

for (const end of ["workspace show", "first paint", "parent close", "owner close", "deadline"]) {
  it(`stopped backup ends on ${end}`, async () => {
    vi.useFakeTimers();
    try {
      const run = launch(["--murage-backup-stopped=3"], "needs-review", undefined, end === "deadline" ? "classic" : "first");
      await run.start();
      const [frame] = run.opened;
      expect(frame?.isDestroyed()).toBe(false);
      if (end === "workspace show") run.workspace().show();
      if (end === "first paint") run.workspace().emit("ready-to-show");
      if (end === "parent close") run.splash.close();
      if (end === "owner close") frame.close();
      if (end === "deadline") {
        vi.advanceTimersByTime(2999);
        expect(frame.isDestroyed()).toBe(false);
        vi.advanceTimersByTime(1);
      }
      expect(frame.isDestroyed()).toBe(true);
      if (end === "owner close") expect(run.splash.isDestroyed()).toBe(false);
    } finally { vi.useRealTimers(); }
  });
}

const finishing = {
  en: "Saving the copy", de: "Kopie wird gespeichert", es: "Guardando la copia", fr: "Enregistrement de la copie",
  hi: "कॉपी सहेज रहे हैं", ja: "コピーを保存中", "pt-br": "Salvando a cópia", zh: "正在保存副本",
};
for (const language of STEP_UP_LANGUAGES) {
  it(`stopped before Inbox delivery only says reopening in ${language}`, () => {
    const active = progressPage({ language });
    active.window.setBackupProgress(4);
    expect(progressPage({ language, failedStep: 2 }).text("detail")).toBe(active.text("detail"));
  });
  it(`saving follows readback without claiming success in ${language}`, async () => {
    const { BrowserWindow, scripts } = fakeWindow();
    const progress = openBackupProgressWindow({ BrowserWindow, baseDir: "/app", language });
    const { window, text, node } = progressPage(progress.window.loadOptions.query);
    const paint = async () => { await Promise.resolve(); for (const script of scripts.splice(0)) window.eval(script); };
    progress.worker({ step: "readback", done: 5, total: 10 });
    await paint();
    const checking = text("heading");
    for (const step of ["flush", "publish", "done"]) {
      progress.worker({ step });
      await paint();
      expect(text("detail"), step).toBe(finishing[language]);
      expect(text("heading")).not.toBe(checking);
      expect(node("bar").getAttribute("aria-valuetext")).toContain(text("heading"));
      expect(node("bar").getAttribute("aria-valuenow")).toBe("3");
      expect(node("bar").children[2].className).toBe("sg now unc");
    }
    progress.stage("artifact-readback");
    await paint();
    expect(text("heading")).toBe(checking);
    expect(text("detail")).not.toBe(finishing[language]);
  });
}

for (const ending of ["failure", "timeout", "visible", "verified", "waiting", "cleanup", "refused"]) {
  it(`only an actual workspace return shows the stopped step: ${ending}`, async () => {
    const offline = launch(["--backup"], "handoff-armed");
    await offline.start();
    await offline.finished;
    const { scope } = offline;
    const relaunches = [];
    expect(offline.opened).toHaveLength(1);
    scope.backupProgress.stage("capture");
    if (ending !== "timeout") scope.backupProgress.worker({ step: "readback" });
    if (ending === "verified") scope.backupProgress.stage("return");
    let shutdown = false, ceiling;
    Object.assign(scope, { app: { quit() {} }, createBackupReturn: options => createBackupReturn({ ...options, setTimer() {} }),
      returnAuthority: {}, desktopShutdownStarted: false, noteShutdownCause() {}, serverStopReason: { note() {} }, cleanupFailed() {}, finishUpdateWait() {},
      cleanupDesktopForExit: async () => { shutdown = true; if (ending === "cleanup") throw Error("cleanup"); },
      relaunchDesktop: ({ args }) => relaunches.push(args) });
    const back = vm.runInContext(main.slice(main.indexOf("const returnToWorkspaceAfterBackup="), main.indexOf("function settleUpdate(")) + "returnToWorkspaceAfterBackup", scope);
    const result = runOfflineBackup({ run: async () => {
      if (ending === "refused") throw Error("busy");
      if (ending === "timeout") return new Promise(() => {});
      await back();
      if (ending !== "verified") throw Error("stopped");
    }, returnToWorkspace: back, shutdownStarted: () => shutdown, abandon() {}, showBackupMode() {}, destroyProgress() {},
    setTimer(fn) { ceiling = fn; }, clearTimer() {} });
    if (ending === "timeout") ceiling();
    await result;
    if (ending === "cleanup" || ending === "refused") return expect(relaunches).toHaveLength(0);
    expect(relaunches).toHaveLength(1);
    const next = launch(relaunches[0], ending === "waiting" ? "waiting" : ending === "verified" ? "return-pending" : "needs-review", undefined, ending === "visible" ? "classic" : "first");
    await next.start();
    if (ending === "verified" || ending === "waiting") return expect(next.opened).toHaveLength(0);
    expect(next.opened).toHaveLength(1);
    const win = next.opened[0];
    const { text, node, advance } = progressPage(win.loadOptions.query);
    expect(text("heading")).toBe("Sicherung nicht abgeschlossen");
    expect(text("detail")).toBe("Murage öffnet sich jetzt wieder.");
    expect(node("bar").getAttribute("aria-valuenow")).toBe(ending === "timeout" ? "2" : "3");
    expect(node("bar").children[ending === "timeout" ? 1 : 2].className).toBe("sg fail");
    advance(600000);
    expect(text("status")).toBe("Vorhandene Sicherungen wurden nicht ersetzt.");
    expect(next.scope.process.argv).toEqual(["app"]);
    if (ending === "visible") next.splash.close(); else next.splash.show();
    expect(win.isDestroyed()).toBe(true);
  });
}

it("the window ships its offline Inter face and license", async () => {
  const { isPackaged } = await import("../scripts/check-packaged-shared-imports.mjs");
  for (const asset of ["Inter-Variable.ttf", "OFL.txt"]) expect(isPackaged("scripts/sidepanel-mock/fonts/" + asset)).toBe(true);
});
