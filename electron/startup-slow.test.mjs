// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// A server child that stays alive and silent to the end of the limit is doing slow work: another fork would start that work over, so it gets
// one stop and the recovery page says so. A child that exited, or a port another program owns, still moves on to the next port.
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import path, { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import vm from "node:vm";
import { JSDOM } from "jsdom";
import { describe, expect, it } from "vitest";
import { LOW_DISK_START_EXIT } from "../server/boot-writer-wait.ts";
import { createServerSupervisor } from "./server-supervisor.mjs";
import { openInstallationRecoveryWindow } from "./installation-recovery-window.mjs";

const text = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "main.mjs"), "utf8");
const start = text.indexOf("async function startServerPackaged()");
const source = text.slice(start, text.indexOf("function syncManagedComposioCredentials()", start));

function run(reasons) {
  const forks = [];
  const scope = {
    assertDesktopStartupActive: () => {},
    startServerOn: async (port) => { forks.push(port); return { proc: null, reason: reasons(forks.length) }; },
    superviseServerChild: () => {}, mcpServers: { resume: async () => {} }, slog: () => {},
    setTimeout: (done) => { done(); return 0; },
  };
  const body = `let startupSplash=null,lastBootStepLine="",memoryUpgradeBlocked=null, serverStartSlow=false, serverStartLowDisk=false, serverStartConflictOnly=false, serverProc=null, SERVER_PORT=0;
    ${source}
    return startServerPackaged().then((ready) => ({ ready, serverStartSlow, serverStartConflictOnly }));`;
  return new Function(...Object.keys(scope), body)(...Object.values(scope)).then((result) => ({ ...result, forks }));
}

// W3b (LOWDISK-DESIGN rev3a DESIGN 5, MAIN-RULING n4:16053 Q2): a child that met a full disk while starting exits 74. If no fork comes up, ANY 74 in the
// launch (here the first of six exits, the rest code 1) picks the disk-full recovery page through the real start loop and the real pick; base drops the
// exit code (startServerOn returned only the outcome) and showed STARTUP_FAILED.
const pick = text.slice(text.indexOf("  if (app.isPackaged && !serverReady) {"), text.indexOf("  if (serverReady && companionEnabledAtRest())"));
function recoveryAfter(steps) {
  const scope = {
    assertDesktopStartupActive: () => {}, superviseServerChild: () => {}, mcpServers: { resume: async () => {} }, slog: () => {},
    setTimeout: (done) => { done(); return 0; }, steps,
  };
  // The stub lives in the body so it can report as the real startServerOn does: a number is a child that exited with that code; "timeout" and
  // "memory-blocked" end the loop (the latter also sets memoryUpgradeBlocked, as the real one does).
  const body = `let startupSplash=null,lastBootStepLine="",memoryUpgradeBlocked=null, serverStartSlow=false, serverStartLowDisk=false, serverStartConflictOnly=false, serverProc=null, SERVER_PORT=0, forks=0;
    async function startServerOn() {
      const step = steps[forks++] ?? 1;
      if (step === "memory-blocked") { memoryUpgradeBlocked = { code: "fixture-blocked" }; return { proc: null, reason: step }; }
      if (step === "memory-blocked-74") { memoryUpgradeBlocked = { code: "fixture-blocked" }; return { proc: null, reason: "memory-blocked", exitCode: steps.low }; }
      return typeof step === "number" ? { proc: null, reason: "exited", exitCode: step } : { proc: null, reason: step };
    }
    ${source}
    return startServerPackaged().then((serverReady) => { const shown = []; const app = { isPackaged: true }; const showDesktopRecovery = (code) => shown.push(code);
      (() => { ${pick} })(); return { serverReady, shown, forks }; });`;
  return new Function(...Object.keys(scope), body)(...Object.values(scope));
}
// The disk-full words as the person sees them: the real start loop, the real pick (main.mjs app.isPackaged && !serverReady), the real
// showDesktopRecovery, the real recovery window and its IPC reply, rendered by the real recovery page (index.html + renderer.js) in a DOM.
// Only the child is a fixture: startServerOn reports each exit code as the real one does.
const here = dirname(fileURLToPath(import.meta.url));
const recoveryFunction = text.slice(text.indexOf("function showDesktopRecovery("), text.indexOf("function canSetAsideForeignLease("));
async function renderedRecoveryAfter(steps) {
  let handler = null, loaded = null;
  class Window extends EventEmitter {
    webContents = Object.assign(new EventEmitter(), { mainFrame: {}, setWindowOpenHandler() {} });
    isDestroyed() { return false; }
    loadFile(file) { loaded = file; this.webContents.mainFrame.url = pathToFileURL(file).href; return Promise.resolve(); }
  }
  const none = () => {};
  const scope = {
    steps, path, setTimeout: (done) => { done(); return 0; }, assertDesktopStartupActive: none, superviseServerChild: none, mcpServers: { resume: async () => {} }, slog: none,
    app: { isPackaged: true, getVersion: () => "1.0.0", getLocale: () => "en", getPath: () => "/fixture/user-data", on: none },
    showsNewerDataScreen: () => false, readDataVersion: () => null, desktopRequestedDataDir: "/fixture/data", desktopDataDir: "/fixture/data", desktopDataOwner: {}, desktopShutdownStarted: false,
    recoveryWindow: null, backupScheduleHost: null, updateRecoveryWords: () => ({}), memoryUpgradeBlockedSentence: () => "", LOG_DIR: "/fixture/logs",
    openInstallationRecoveryWindow, BrowserWindow: Window, electronIpcMain: { handle: (_channel, fn) => { handler = fn; }, removeHandler: none }, dialog: {}, __dirname: here,
    returnAuthority: { userQuitRequested: false }, updateRequester: false, readPersistedSkin: () => null, nativeTheme: {}, MEMORY_INDEX_STOPPED: "fixture-stopped",
    canRestoreSeparateInstallation: () => false, canSetAsideForeignLease: () => false, canCaptureSeparateInstallation: () => false, runSnapshotDesktopRecovery: none,
    runSeparateDesktopRecovery: none, runEncryptedSeparateDesktopRecovery: none, runDesktopRecovery: none, requireDesktopBackupTool: none, desktopBackupTool: { currentTool: () => null },
    deferredStartup: { presented: none }, closeStartupSplash: none, recordStartupRefusal: none, fallbackDesktopStartup: none, terminalDesktopStartup: none,
    recoveryActivateRegistered: true, recoveryAttempt: null, retainedSeparateDirectory: null, desktopRecoveryMode: false, startupDecisionPending: false, updateRecoveryDescriptor: null, serverReady: false,
  };
  const ctx = vm.createContext(scope);
  vm.runInContext(`let startupSplash=null,lastBootStepLine="",memoryUpgradeBlocked=null, serverStartSlow=false, serverStartLowDisk=false, serverStartConflictOnly=false, serverProc=null, SERVER_PORT=0, forks=0;
    async function startServerOn() { const step = steps[forks++] ?? 1; return { proc: null, reason: "exited", exitCode: step }; }
    ${source}
    ${recoveryFunction}
    globalThis.launch = () => startServerPackaged().then((serverReady) => { (() => { ${pick} })(); });`, ctx);
  await ctx.launch();
  const trusted = () => ({ sender: ctx.recoveryWindow.webContents, senderFrame: ctx.recoveryWindow.webContents.mainFrame });
  const dom = new JSDOM(readFileSync(loaded, "utf8"), { runScripts: "outside-only" });
  try {
    // A reply that throws is a broken fixture, never a pass or a fail of the words: it is rethrown below.
    const failed = [];
    dom.window.murageRecovery = { action: (action) => handler(trusted(), { action }).catch((error) => { failed.push(error); throw error; }) };
    dom.window.eval(readFileSync(join(here, "recovery", "messages.js"), "utf8"));
    dom.window.eval(readFileSync(join(here, "recovery", "renderer.js"), "utf8"));
    await new Promise((resolve) => setImmediate(resolve));
    if (failed.length) throw failed[0];
    return { loaded, reason: dom.window.document.getElementById("reason").textContent };
  } finally { dom.window.close(); }
}
describe("W3b a start that met a full disk", () => {
  it("any exit 74 in the launch shows the disk-full page; only code 1 stays STARTUP_FAILED", async () => {
    // the server's own code (server/boot-writer-wait.ts), not a copy: the desktop and the server must agree on it. A server without the export
    // (the base) is fed the design's 74, so the base row fails at the recovery pick, not at a missing name.
    const low = LOW_DISK_START_EXIT ?? 74;
    expect({
      lowDiskFirst: await recoveryAfter([low, 1, 1, 1, 1, 1]), lowDiskLast: await recoveryAfter([1, 1, 1, 1, 1, low]), plain: await recoveryAfter([1, 1, 1, 1, 1, 1]),
      // an attempt that ends the loop after a 74 (Astra pass 2 High 1): the remembered 74 still names the disk
      lowDiskThenSlow: await recoveryAfter([low, "timeout"]), lowDiskThenBlocked: await recoveryAfter([low, "memory-blocked"]),
      slow: await recoveryAfter(["timeout"]), blocked: await recoveryAfter(["memory-blocked"]),
      // the same child left a blocked note and ended 74 (Astra pass 3 High)
      blockedSameChild: await recoveryAfter(Object.assign(["memory-blocked-74"], { low })),
    }).toEqual({
      lowDiskFirst: { serverReady: false, shown: ["DISK_FULL"], forks: 6 }, lowDiskLast: { serverReady: false, shown: ["DISK_FULL"], forks: 6 }, plain: { serverReady: false, shown: ["STARTUP_FAILED"], forks: 6 },
      lowDiskThenSlow: { serverReady: false, shown: ["DISK_FULL"], forks: 2 }, lowDiskThenBlocked: { serverReady: false, shown: ["DISK_FULL"], forks: 2 },
      slow: { serverReady: false, shown: ["STARTUP_SLOW"], forks: 1 }, blocked: { serverReady: false, shown: ["MEMORY_UPGRADE_BLOCKED"], forks: 1 },
      blockedSameChild: { serverReady: false, shown: ["DISK_FULL"], forks: 1 },
    });
  });
  it("after a child exit 74 the recovery window the page renders says so in the ruled words", async () => {
    const { reason, loaded } = await renderedRecoveryAfter([LOW_DISK_START_EXIT ?? 74, 1, 1, 1, 1, 1]);
    expect(loaded).toBe(join(here, "recovery", "index.html"));
    expect(reason).toBe("Your disk is full. Free some space, then open Murage again.");
  });
});

describe("a server child that is slow to answer", () => {
  it("gets one fork, then the slow recovery page", async () => {
    const result = await run(() => "timeout");
    expect(result.forks).toEqual([8799]);
    expect(result).toMatchObject({ ready: false, serverStartSlow: true, serverStartConflictOnly: false });
  });
  it("after an exited child on the first port, the timeout on the next ends it there", async () => {
    const result = await run((fork) => fork === 1 ? "exited" : "timeout");
    expect(result.forks).toEqual([8799, 18799]);
    expect(result.serverStartSlow).toBe(true);
  });
  it("a child that exits still tries every port, twice", async () => {
    const result = await run(() => "exited");
    expect(result.forks).toHaveLength(6);
    expect(result).toMatchObject({ ready: false, serverStartSlow: false, serverStartConflictOnly: false });
  });
  it("ports another program owns still hop, and read as a port conflict", async () => {
    const result = await run(() => "foreign-owner");
    expect(result.forks).toHaveLength(6);
    expect(result).toMatchObject({ serverStartSlow: false, serverStartConflictOnly: true });
  });
  it("the limit is five minutes, and the page names the log", () => {
    expect(text).toMatch(/const SERVER_BOOT_SLOW_LIMIT_MS = 5 \* 60_000;/);
    expect(text).toMatch(/bootTimeoutMs: SERVER_BOOT_SLOW_LIMIT_MS/);
    expect(text).toMatch(/serverStartSlow \? "STARTUP_SLOW"/);
    expect(text).toMatch(/reasonCode === "STARTUP_SLOW"\n\s*\? `Murage is taking longer than usual to start\. Your data is kept as it is\. Choose Retry startup\. If this keeps happening, the details are in \$\{path\.join\(LOG_DIR, "server\.log"\)\}\.`/);
  });
});

// LOWDISK-DESIGN rev3a W3a (guard, green on v6a 667b31e785): a start that met a full disk ends 74 and relies on its restarter. The desktop supervisor
// (main.mjs superviseServerChild -> serverSupervisor.decide) restarts any exit it did not ask for, 74 included, and stays down when asked.
describe("W3a the desktop supervisor restarts a 74", () => {
  it("W3a an unasked 74 is restarted like any crash; an asked stop stays down", () => {
    const supervisor = createServerSupervisor({ now: () => 1_000 });
    expect({ lowDisk: supervisor.decide({ code: LOW_DISK_START_EXIT }).action, asked: supervisor.decide({ code: LOW_DISK_START_EXIT, intentional: true }).action })
      .toEqual({ lowDisk: "restart", asked: "stay-down" });
  });
});
