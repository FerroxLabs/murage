// 1.0.25 R3 (MAIN-RULING n4 2026-11-30T17:58Z, q1024-winupdate): the win32 update/quit cleanup stops the harness
// before its computer-use stage. The harness exit must not restart the driver mid-cleanup (onHarnessExit ->
// restart -> a fresh pre-spawn check the stage then waits on past its 6 s budget = "Murage could not finish closing").
// Owners: this test = q1024-winupdate; the Windows runtime = build-1022-cua-windows; main's cleanup order = desktop main.
// W1 runs main.mjs's own cleanupDesktopForExit body (the gh21 idiom) over the real Windows runtime; only process
// creation, the OS probes and the exe hashes are faked. W2 loads the real cua.mjs (Electron stubbed) and proves its
// beginCuaShutdown export reaches the runtime main uses.
import assert from "node:assert/strict";
import { test } from "node:test";
import { EventEmitter } from "node:events";
import { createRequire, registerHooks } from "node:module";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { safeWipeSync } from "../server/testing/safe-wipe.mjs";
import { awaitOwnedWork, SERVER_CHILD_STOP_TIMEOUT_MS } from "./server-child-lifecycle.mjs";
import * as messages from "../shared/cua-host-messages.mjs";

const require = createRequire(import.meta.url);
const { createWindowsCuaRuntime, cuaCleanupStage, cuaStopStageMs } = require("./cua-windows-runtime.cjs");

const MEDIUM = '"Mandatory Label\\Medium Mandatory Level","Label","S-1-16-8192","Mandatory group, Enabled by default, Enabled group"\r\n';
const IDENTITY = { dev: "1", ino: "2", size: "3", mtimeNs: "4", ctimeNs: "5" };
const realClock = { now: () => Date.now(), setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (t) => clearTimeout(t) };

/** The real runtime, its driver ready, the harness that asked for it named. Every exe hash after the first check holds
 * until release(): a fresh pre-spawn check that cannot finish (a cold, antivirus-scanned read). */
async function readyRuntime({ left, native, tasklist, ready = true } = {}) {
  const spawned = [], killed = [], posted = [], holds = [];
  let verifies = 0;
  const files = new Map(Object.entries(left ?? {}));
  const runtime = createWindowsCuaRuntime({
    resourcesPath: "C:\\R", runtimeDir: "C:\\U\\cua",
    preferenceStore: { read: () => true, write() {} },
    port: { postMessage: (message) => posted.push(message) },
    spawn: () => {
      const child = Object.assign(new EventEmitter(), { pid: 5000 + spawned.length, exitCode: null });
      child.exit = () => { if (child.exitCode === null) { child.exitCode = 0; child.emit("exit", 0); } };
      spawned.push(child);
      return child;
    },
    // a driver exits 50 ms after taskkill (process teardown is not instant)
    taskkill: (pid) => { killed.push(pid); const child = spawned.find((c) => c.pid === pid); if (child) setTimeout(child.exit, 50); },
    runProbe: async () => ({ code: 0, stdout: MEDIUM }),
    runTasklist: async () => ({ code: 0, stdout: tasklist ?? "INFO: No tasks are running which match the specified criteria.\r\n" }),
    native: { processStart: (pid) => String(132000000000000000n + BigInt(pid)), terminateIfStart: () => "unknown", ...native },
    verifyExeIdentity: () => {
      verifies += 1;
      if (verifies <= 2) return Promise.resolve({ ok: true, identity: IDENTITY });
      return new Promise((resolve) => holds.push(() => resolve({ ok: true, identity: IDENTITY })));
    },
    statIdentity: () => IDENTITY,
    pins: { driver: "a".repeat(64), cursor: "b".repeat(64) },
    handshake: async () => true,
    writeDescriptor() {}, deleteDescriptor() {},
    fs: { readFileSync(f) { if (!files.has(f)) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" }); return files.get(f); },
      writeFileSync(f, d) { files.set(f, String(d)); }, rmSync(f) { files.delete(f); }, mkdirSync() {} },
    clock: realClock, env: {}, processId: 4242,
    generationId: (() => { let n = 0; return () => (n += 1).toString(16).padStart(12, "0"); })(),
  });
  await runtime.initialize();
  const harness = { postMessage() {} };
  runtime.onHarnessMessage(messages.hostDesktopReadyMessage(), harness);
  if (ready) assert.equal(runtime.getStatus().status, "ready", "setup: G is ready before cleanup");
  return { runtime, harness, spawned, killed, posted, verifies: () => verifies, release: () => holds.splice(0).forEach((go) => go()) };
}

/** main.mjs's own cleanupDesktopForExit, run with synthetic owned resources on win32. The one owned harness child's
 * stop() ends the harness process, which main routes to the runtime (main.mjs proc "exit" -> onCuaHarnessExit). The
 * owned browser host takes 300 ms to stop, so stages between the harness stop and the computer-use stage take longer
 * than a driver's exit, as on a real box (with nothing in between, the computer-use stage sets quitting first). */
function mainCleanup(r) {
  const source = readFileSync(new URL("./main.mjs", import.meta.url), "utf8");
  const start = source.indexOf("function cleanupDesktopForExit(");
  const end = source.indexOf("// Electron restarts a lost GPU", start);
  assert.ok(start > 0 && end > start, "setup: cleanupDesktopForExit found in main.mjs");
  const done = () => Promise.resolve();
  const harnessChild = { stop: async () => { r.runtime.onHarnessExit(r.harness); } };
  const deps = {
    process: { platform: "win32" },
    backupScheduleHost: null, serverStopReason: { logOnce() {} }, stopDeskPresence() {}, sentinelHost: null,
    stopAutomaticRemoteBackups() {}, desktopShutdownStarted: false,
    localEngineLogin: { shutdown: done }, modelSignIn: { dispose() {} }, mcpServers: { dispose() {} },
    notificationAuthorization: { invalidate() {} }, showApprovalNotification: { dispose() {} }, bannerNative: null,
    attentionMain: null, attentionSurfaces: null, desktopBackupTool: { invalidate() {}, settled: done }, desktopResticTool: null,
    remoteBackupAttestation: { abort() {} }, managedComposioShutdown: { abort() {} },
    cuaCleanedUp: false, desktopCleanup: null, syncCompanionKeepAwake() {}, androidDevice: { stop: done },
    nativeActions: { appleSpeech: false }, stopRecorder: done, browserSurface: null,
    desktopCleanupStage: "", ownedRelaunchHelpers: new Set(), awaitOwnedWork, ownedServerChildren: new Set([harnessChild]),
    SERVER_CHILD_STOP_TIMEOUT_MS: 17000, desktopStartup: Promise.resolve(), backupToolCheck: Promise.resolve(),
    backupRemoteOperations: new Set(), credentialWrites: new Set(), companionStarts: new Set(),
    stopDesktopCompanion: done, browserLifecycleCleanups: new Map(),
    browserHost: { stop: () => new Promise((resolve) => setTimeout(resolve, 300)) },
    cuaReady: Promise.resolve(), CUA_STOP_TIMEOUT_MS: 2500, cuaCleanupStage, cuaStopStageMs,
    // cua.mjs's two exports, exactly as they forward on win32 (W2 runs the real forwarder)
    beginCuaShutdown: () => { r.runtime.beginShutdown(); },
    stopCua: (cause = "quit") => r.runtime.shutdown(cause),
    desktopDataOwner: { release() {} }, exitedServerChildren: new Set(),
  };
  const cleanup = new Function("deps", `with (deps) { ${source.slice(start, end)}; return cleanupDesktopForExit; }`)(deps);
  return { deps, run: () => cleanup("internal") };
}

test("W1 update cleanup on win32: the harness exit it causes starts no new driver check, and cleanup finishes inside the computer-use budget", { timeout: 20_000 }, async () => {
  const r = await readyRuntime();
  const g = r.spawned[0].pid;
  const m = mainCleanup(r);
  const began = Date.now();
  let outcome = "pending", failure = null;
  try {
    await m.run().then(() => { outcome = "done"; }, (error) => { outcome = "failed"; failure = error; });
    const elapsed = Date.now() - began;
    assert.equal(r.verifies(), 2, "a harness exit during cleanup must not start a fresh driver check (no exe hash after G's own two)");
    assert.equal(r.spawned.length, 1, "no second driver is spawned during cleanup");
    assert.equal(outcome, "done", `cleanup must finish, not refuse the update (stage=${m.deps.desktopCleanupStage}: ${failure?.message})`);
    assert.ok(elapsed < cuaStopStageMs("win32"), `cleanup took ${elapsed} ms, past the ${cuaStopStageMs("win32")} ms computer-use budget`);
    assert.deepEqual(r.killed, [g], "G is stopped once, on its exact pid");
    assert.deepEqual(r.posted.filter((msg) => msg.withdrawn !== undefined), [messages.withdrawnMessage("000000000001", "quit")],
      "G is withdrawn once, by the cleanup's computer-use stage (cause quit for an internal cleanup), never by a harness-exit restart");
    assert.equal(m.deps.cuaCleanedUp, true);
  } finally { r.release(); }
});

// GitHub #50: the report's own sentence. A pid a Windows service took over after a force quit is no driver of ours, so the close a
// backup needs finishes instead of refusing with BACKUP_UPGRADE_CLEANUP_FAILED.
test("a killed app's leftover driver files do not stop the close before a backup on win32", { timeout: 20_000 }, async () => {
  const ownerRecord = path.join("C:\\U\\cua", "driver.owner.json");
  const r = await readyRuntime({ ready: false, left: { [ownerRecord]: JSON.stringify({ pid: 777, start: "131111111111111111", generation: "00000000000f" }) },
    native: { processStart: (pid) => (pid === 777 ? null : String(132000000000000000n + BigInt(pid))), processPresence: () => "unknown",
      processes: () => [{ pid: 4242, exe: "C:\\R\\Murage.exe" }, { pid: 777, exe: null, comm: "svchost.exe" }] },
    tasklist: '"svchost.exe","777","Services","0","10,000 K"\r\n' });
  const m = mainCleanup(r);
  try {
    assert.equal(await m.run().then(() => "done", (error) => `${m.deps.desktopCleanupStage}: ${error.message}`), "done");
    assert.equal(m.deps.cuaCleanedUp, true);
    assert.equal(r.killed.includes(777), false);
  } finally { r.release(); }
});

test("W2 cua.mjs beginCuaShutdown reaches the Windows runtime main uses: no Local control start after it", { timeout: 20_000 }, async () => {
  const home = mkdtempSync(path.join(tmpdir(), "murage-cua-race-"));
  const handlers = new Map();
  globalThis.__cuaRaceFixture = { home, handlers };
  const sources = {
    electron: "export const app={isPackaged:true,runningUnderARM64Translation:false,getPath:()=>globalThis.__cuaRaceFixture.home}; export const ipcMain={handle:(name,fn)=>globalThis.__cuaRaceFixture.handlers.set(name,fn)}; export const systemPreferences={isTrustedAccessibilityClient:()=>false}; export const desktopCapturer={getSources:async()=>[]};",
    "./windows-native.mjs": "export const windowsNative=()=>({});",
  };
  registerHooks({
    resolve(specifier, context, next) {
      if (context.parentURL?.endsWith("/electron/cua.mjs") && specifier in sources) return { url: `cua-race-fixture:${specifier}`, shortCircuit: true };
      return next(specifier, context);
    },
    load(url, context, next) {
      if (url.startsWith("cua-race-fixture:")) return { format: "module", source: sources[url.slice(17)], shortCircuit: true };
      return next(url, context);
    },
  });
  const cua = await import("./cua.mjs");
  const platform = Object.getOwnPropertyDescriptor(process, "platform");
  const hadResources = "resourcesPath" in process;
  try {
    Object.defineProperty(process, "platform", { value: "win32", configurable: true });
    if (!hadResources) process.resourcesPath = home;
    cua.registerCuaIpc({ handle: (name, fn) => handlers.set(name, fn) });
    assert.equal(typeof handlers.get("cua:linux-enable"), "function", "setup: the win32 IPC is registered");
    handlers.get("cua:linux-status")(); // creates the one Windows runtime (ensureWindowsRuntime)
    cua.beginCuaShutdown?.();
    await handlers.get("cua:linux-enable")();
    assert.equal(existsSync(path.join(home, "cua-local-control-win32.json")), false,
      "after beginCuaShutdown the runtime is quitting: Enable neither saves the switch nor starts a driver check");
  } finally {
    Object.defineProperty(process, "platform", platform);
    if (!hadResources) delete process.resourcesPath;
    safeWipeSync(home);
  }
});

test("W3 recovery 'Prepare and quit' on win32 (runDesktopRecovery): its harness stop starts no new driver check, and stopCua settles", { timeout: 30_000 }, async () => {
  const r = await readyRuntime();
  const source = readFileSync(new URL("./main.mjs", import.meta.url), "utf8");
  const start = source.indexOf("async function runDesktopRecovery(");
  const end = source.indexOf("function initializeBackgroundLifecycle()", start);
  assert.ok(start > 0 && end > start, "setup: runDesktopRecovery found in main.mjs");
  let forks = 0;
  const scope = {
    desktopRecoveryMode: true, desktopShutdownStarted: false, desktopDataDir: "/owned/installation",
    desktopDataOwner: { release() {}, utilityServerLeaseEnvironment: () => ({}) }, canRestoreSeparateInstallation: () => false,
    desktopStartup: Promise.resolve(), credentialWrites: new Set(), companionStarts: new Set(),
    // the one owned harness: its stop ends the process, which main routes to the runtime (main.mjs proc "exit")
    ownedServerChildren: new Set([{ stop: async () => { r.runtime.onHarnessExit(r.harness); } }]),
    browserLifecycleCleanups: new Map(), browserSurface: null,
    browserHost: { stop: () => new Promise((resolve) => setTimeout(resolve, 300)) }, cuaReady: Promise.resolve(),
    awaitOwnedWork, SERVER_CHILD_STOP_TIMEOUT_MS, stopDesktopCompanion: async () => {},
    beginCuaShutdown: () => { r.runtime.beginShutdown(); }, stopCua: (cause = "quit") => r.runtime.shutdown(cause),
    process: { platform: "win32", resourcesPath: "/package", env: {} }, path,
    utilityProcess: { fork() {} }, trackOwnedServerChild() {},
    runInstallationRecoveryWorker: async () => { forks += 1; return { ok: true }; },
  };
  const run = new Function(...Object.keys(scope), "let serverProc = {}; " + source.slice(start, end) + "; return runDesktopRecovery;")(...Object.values(scope));
  let outcome = "pending", failure = null;
  try {
    await run("backup", { output: "/chosen/new.zip" }).then(() => { outcome = "done"; }, (error) => { outcome = "failed"; failure = error; });
    assert.equal(r.verifies(), 2, "a harness exit during recovery's stop must not start a fresh driver check (no exe hash after G's own two)");
    assert.equal(r.spawned.length, 1, "no second driver is spawned");
    assert.equal(outcome, "done", `recovery must reach its worker, not refuse on computer-use cleanup (${failure?.message})`);
    assert.equal(forks, 1);
  } finally { r.release(); }
});
