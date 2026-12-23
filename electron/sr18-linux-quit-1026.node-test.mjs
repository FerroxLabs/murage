// SR18 Linux (DESIGN CUARETIRE-1026, MAIN-RULING n4:22494): desktop Quit and update while a Linux daemon stop is in flight.
// Owners: this test + the Linux runtime's quit fence = q1026-fix-unstick4; main's cleanup order = desktop main; the Windows
// runtime (cua-windows-runtime.cjs) is unchanged. Entry point: main.mjs's own cleanupDesktopForExit body (the gh21 idiom,
// as cua-cleanup-race.node-test.mjs runs it), with main's own CUA_STOP_TIMEOUT_MS line and cua.mjs's own beginCuaShutdown
// and stopCua bodies over the REAL Linux runtime. Only the daemon child, the driver inspection and the socket probe are faked.
// Q1: a Retry's stop that finishes during cleanup starts no daemon after cleanup began (beginCuaShutdown fences Linux).
// Q2: cleanup waits for the Linux stop (stdin close, SIGTERM, SIGKILL), fresh or joined, instead of refusing at 2.5 s.
import assert from "node:assert/strict";
import { test } from "node:test";
import { EventEmitter } from "node:events";
import { createRequire } from "node:module";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { safeWipeSync } from "../server/testing/safe-wipe.mjs";
import { simulatePosixAccountOnWindows } from "../server/testing/posix-host.mjs";
import { awaitOwnedWork } from "./server-child-lifecycle.mjs";

// The Linux runtime pins its driver and folders to a private POSIX account; a Windows runner answers as one, so the quit fence itself runs.
simulatePosixAccountOnWindows();
const require = createRequire(import.meta.url);
const { createCuaConnectionStore } = require("./cua-connection.cjs");
const { validateDriverCandidate } = require("./cua-linux.cjs");
const { createLinuxCuaPreferenceStore, createLinuxCuaRuntime, LINUX_CUA_STOP_MS } = require("./cua-linux-runtime.cjs");
const { cuaCleanupStage, cuaStopStageMs } = require("./cua-windows-runtime.cjs");

const G1 = "0123456789ab";
const G2 = "ba9876543210";
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const slice = (source, start, end) => {
  const first = source.indexOf(start);
  const last = source.indexOf(end, first);
  assert.ok(first >= 0 && last > first, `setup: ${start} found`);
  return source.slice(first, last);
};
const mainSource = readFileSync(new URL("./main.mjs", import.meta.url), "utf8");
const cuaSource = readFileSync(new URL("./cua.mjs", import.meta.url), "utf8").replaceAll("export ", "");

/** The real Linux runtime with G1 ready. `exitOn` = the stop step that ends each daemon; `exitDelayMs` = its exit latency. */
async function readyRuntime({ exitOn = "stdin", exitDelayMs = 0 } = {}) {
  const home = mkdtempSync(path.join(realpathSync(tmpdir()), "murage-sr18q-"));
  const runtimeRoot = path.join(home, "session");
  mkdirSync(runtimeRoot, { mode: 0o700 });
  mkdirSync(path.join(home, "driver"), { mode: 0o700 });
  const binary = path.join(home, "driver", "cua-driver");
  writeFileSync(binary, "#!/bin/sh\nexit 0\n", { mode: 0o700 });
  const order = [];
  const children = [];
  const spawnProcess = () => {
    const child = Object.assign(new EventEmitter(), { pid: 5000 + children.length, exitCode: null, signalCode: null, stderr: new EventEmitter() });
    const exit = (signal) => setTimeout(() => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      child.exitCode = signal ? null : 0; child.signalCode = signal;
      order.push(`exit:${child.pid}`);
      child.emit("exit", child.exitCode, signal);
    }, exitDelayMs);
    child.stdin = { end: () => { if (exitOn === "stdin") exit(null); } };
    child.kill = (signal) => { if (signal === exitOn) exit(signal); return true; };
    children.push(child);
    order.push(`spawn:${child.pid}`);
    return child;
  };
  const generations = [G1, G2];
  const runtime = createLinuxCuaRuntime({
    getUserData: () => home,
    connectionStore: createCuaConnectionStore({ getUserData: () => home }),
    preferenceStore: createLinuxCuaPreferenceStore({ getUserData: () => home }),
    platform: "linux",
    env: { HOME: home, PATH: "/usr/bin", DISPLAY: ":0", XDG_SESSION_TYPE: "x11", XDG_RUNTIME_DIR: runtimeRoot },
    inspect: async () => ({
      status: "ready", path: binary, fileIdentity: validateDriverCandidate(binary).fileIdentity, source: "environment",
      driverVersion: "0.73.7", manifestSchema: "1", mcp: { command: binary, args: ["mcp"] }, doctor: { ok: true, probes: [], warnings: [] }, session: "x11",
    }),
    spawnProcess,
    probe: async (_socket, { childPid }) => ({
      metadata: { driver_version: "0.73.7", contract_version: "0.9.0", tools_list_schema_version: "1", capability_version: "1", mcp_protocol_version: "2025-06-18", pid: childPid, embedded: true, host_bundle_id: "com.murage.app" },
      tools: ["click", "get_window_state", "list_apps", "type_text"],
    }),
    healthCheckIntervalMs: 0,
    identifier: () => generations.shift(),
    processId: process.pid,
    port: { postMessage: (message) => {
      if (message.withdrawn) order.push(`withdrawn:${message.withdrawn}:${message.cause}`);
      else if (message.retired) order.push(`retired:${message.retired}`);
    } },
  });
  assert.equal((await runtime.enable()).status, "ready", "setup: G1 is ready before cleanup");
  return { runtime, order, children, home };
}

/** main.mjs's own cleanupDesktopForExit on linux; its computer-use stage calls cua.mjs's own beginCuaShutdown/stopCua over
 * the runtime. The one owned harness child takes `harnessStopMs` to stop (the stages before the computer-use stage). */
function mainCleanup(r, { harnessStopMs }) {
  const cua = new Function("deps", `with (deps) { ${slice(cuaSource, "function beginCuaShutdown()", "async function macEnable(")}; return { beginCuaShutdown, stopCua }; }`)(
    { windowsRuntime: null, linuxRuntime: r.runtime, linuxBundleStage: null });
  const CUA_STOP_TIMEOUT_MS = new Function("LINUX_CUA_STOP_MS", `${slice(mainSource, "const CUA_STOP_TIMEOUT_MS =", "\n")}; return CUA_STOP_TIMEOUT_MS;`)(LINUX_CUA_STOP_MS);
  const done = () => Promise.resolve();
  const deps = {
    process: { platform: "linux" },
    backupScheduleHost: null, serverStopReason: { logOnce() {} }, stopDeskPresence() {}, sentinelHost: null,
    stopAutomaticRemoteBackups() {}, desktopShutdownStarted: false,
    localEngineLogin: { shutdown: done }, modelSignIn: { dispose() {} }, mcpServers: { dispose() {} },
    notificationAuthorization: { invalidate() {} }, showApprovalNotification: { dispose() {} }, bannerNative: null,
    attentionMain: null, attentionSurfaces: null, desktopBackupTool: { invalidate() {}, settled: done }, desktopResticTool: null,
    remoteBackupAttestation: { abort() {} }, managedComposioShutdown: { abort() {} },
    cuaCleanedUp: false, desktopCleanup: null, syncCompanionKeepAwake() {}, androidDevice: { stop: done },
    nativeActions: { appleSpeech: false }, stopRecorder: done, browserSurface: null,
    desktopCleanupStage: "", ownedRelaunchHelpers: new Set(), awaitOwnedWork,
    ownedServerChildren: new Set([{ stop: () => sleep(harnessStopMs) }]),
    SERVER_CHILD_STOP_TIMEOUT_MS: 17000, desktopStartup: Promise.resolve(), backupToolCheck: Promise.resolve(),
    backupRemoteOperations: new Set(), credentialWrites: new Set(), companionStarts: new Set(),
    stopDesktopCompanion: done, browserLifecycleCleanups: new Map(), browserHost: null,
    cuaReady: Promise.resolve(), CUA_STOP_TIMEOUT_MS, cuaCleanupStage, cuaStopStageMs,
    beginCuaShutdown: cua.beginCuaShutdown, stopCua: cua.stopCua,
    desktopDataOwner: { release() {} }, exitedServerChildren: new Set(),
  };
  const cleanup = new Function("deps", `with (deps) { ${slice(mainSource, "function cleanupDesktopForExit(", "// Electron restarts a lost GPU")}; return cleanupDesktopForExit; }`)(deps);
  return { deps, run: (reason) => cleanup(reason).then(() => "done", (error) => `failed: ${error?.message}`) };
}

// Quit (window Quit / SIGTERM) and update (an internal cleanup) take the same cleanupDesktopForExit.
const REASONS = [["quit", "user-stop"], ["update", "internal"]];

// cua.mjs starts the Linux runtime on Linux only, and that runtime refuses a preference file or driver without POSIX owners
// and modes, so a Windows host has no Linux daemon to stop. The Windows runtime's own cleanup is cua-cleanup-race.node-test.mjs W1-W3.
const posix = { skip: process.platform === "win32" && "the Linux runtime needs POSIX owners and modes", timeout: 20_000 };

test("cua.mjs starts the Linux runtime on Linux only; Windows starts its own", async () => {
  const started = async (platform) => {
    const calls = [];
    const runtime = (name) => () => ({ initialize: async () => { calls.push(name); } });
    const startCua = new Function("deps", `with (deps) { ${slice(cuaSource, "async function startCua(", "  if (macShuttingDown)")} calls.push("mac"); } return startCua; }`)(
      { process: { platform }, calls, ensureLinuxRuntime: runtime("linux"), ensureWindowsRuntime: runtime("windows") });
    await startCua();
    return calls;
  };
  assert.deepEqual([await started("linux"), await started("win32"), await started("darwin")], [["linux"], ["windows"], ["mac"]]);
});

for (const [name, reason] of REASONS) {
  test(`Q1 ${name}: a Retry whose stop finishes while cleanup still stops the harness starts no daemon after cleanup began`, posix, async () => {
    const r = await readyRuntime({ exitOn: "stdin", exitDelayMs: 300 });
    try {
      const m = mainCleanup(r, { harnessStopMs: 900 });
      const retried = r.runtime.retry(); // the stuck message's Retry: withdrawn(restart), its daemon exits 300 ms later
      await sleep(50);
      const outcome = await m.run(reason); // cleanup began 250 ms before that exit; its computer-use stage runs at ~900 ms
      await retried;
      await sleep(100);
      assert.deepEqual({ outcome, order: r.order, reasonCode: r.runtime.getConnection().reasonCode },
        { outcome: "done", order: ["spawn:5000", `withdrawn:${G1}:restart`, "exit:5000", `retired:${G1}`], reasonCode: "app-stopped" });
    } finally { safeWipeSync(r.home); }
  });

  for (const joined of [false, true]) {
    test(`Q2 ${name}${joined ? " joined" : ""}: cleanup waits for a daemon that exits only on SIGKILL instead of refusing at 2.5 s`, posix, async () => {
      const r = await readyRuntime({ exitOn: "SIGKILL" });
      try {
        const m = mainCleanup(r, { harnessStopMs: 0 });
        // joined: a Retry's stop is already waiting on the daemon when cleanup begins, and the computer-use stage joins it
        const retried = joined ? r.runtime.retry() : Promise.resolve();
        if (joined) await sleep(100);
        const outcome = await m.run(reason);
        const atCleanupEnd = [...r.order]; // joined: cleanup returns only once the stop it joined has seen the exit
        await retried;
        assert.deepEqual({ outcome, order: atCleanupEnd },
          { outcome: "done", order: ["spawn:5000", `withdrawn:${G1}:${joined ? "restart" : "quit"}`, "exit:5000", `retired:${G1}`] });
      } finally { safeWipeSync(r.home); }
    });
  }
}
