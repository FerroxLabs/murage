import { EventEmitter } from "node:events";
import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const require = createRequire(import.meta.url);
const { createCuaConnectionStore } = require("./cua-connection.cjs");
const { validateDriverCandidate } = require("./cua-linux.cjs");
const {
  cleanupStaleRuntimeDirectories,
  createLinuxCuaPreferenceStore,
  createLinuxCuaRuntime,
  createUnavailableLinuxRuntime,
  probePrivateDaemon,
  validateDaemonMetadata,
  validateToolSurface,
  validateWaylandHealthReport,
  writePrivateJson,
} = require("./cua-linux-runtime.cjs");

const temporaryDirectories = [];

function temporaryDirectory() {
  const base = process.platform === "win32" ? os.tmpdir() : fs.realpathSync("/tmp");
  const directory = fs.mkdtempSync(path.join(base, "murage-cua-runtime-"));
  temporaryDirectories.push(directory);
  return directory;
}

function executable(directory) {
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const binary = path.join(directory, "cua-driver");
  fs.writeFileSync(binary, "#!/bin/sh\nexit 0\n", { mode: 0o700 });
  return binary;
}

function linuxDriverStats(x11Socket = false) {
  const windows = process.platform === "win32";
  const methods = windows ? ["lstatSync", "statSync", "fstatSync"] : x11Socket ? ["lstatSync"] : [];
  return methods.map(method => {
    const original = fs[method];
    return vi.spyOn(fs, method).mockImplementation((...args) => {
      if (x11Socket && method === "lstatSync" && args[0] === "/tmp/.X11-unix/X0") return { uid: 0, isSocket: () => true };
      const info = original(...args);
      if (windows && info) info.mode = typeof info.mode === "bigint" ? (info.mode & ~0o777n) | 0o700n : (info.mode & ~0o777) | 0o700;
      return info;
    });
  });
}

function fakeChild(pid = 4321) {
  const child = new EventEmitter();
  child.pid = pid;
  child.exitCode = null;
  child.signalCode = null;
  child.stderr = new EventEmitter();
  child.stdin = {
    end: vi.fn(() => {
      if (child.exitCode !== null) return;
      child.exitCode = 0;
      queueMicrotask(() => child.emit("exit", 0, null));
    }),
  };
  child.kill = vi.fn((signal) => {
    if (child.exitCode !== null) return true;
    child.exitCode = signal === "SIGKILL" ? 137 : 0;
    queueMicrotask(() => child.emit("exit", child.exitCode, signal));
    return true;
  });
  child.crash = () => {
    child.exitCode = 1;
    child.emit("exit", 1, null);
  };
  return child;
}

function handshake(pid = 4321) {
  return {
    metadata: {
      driver_version: "0.84.1",
      contract_version: "0.9.0",
      tools_list_schema_version: "1",
      capability_version: "1",
      mcp_protocol_version: "2025-06-18",
      pid,
      embedded: true,
      host_bundle_id: "com.murage.app",
    },
    tools: ["click", "get_window_state", "list_apps", "type_text"],
  };
}

function healthyWaylandHealth() {
  return {
    ok: true,
    result: {
      structuredContent: {
        schema_version: "1",
        platform: "linux",
        driver_version: "0.84.1",
        overall: "ok",
        checks: [
          { name: "binary_version", status: "pass", message: "cua-driver 0.84.1" },
          { name: "platform_supported", status: "pass", message: "Ubuntu 24.04" },
          { name: "session_active", status: "pass", message: "MCP session is active." },
          { name: "ax_capability", status: "pass", message: "AT-SPI is reachable." },
          {
            name: "screen_capture_capability",
            status: "pass",
            message: "Screenshot portal is reachable.",
          },
          {
            name: "wayland_backend",
            status: "pass",
            message: "Portal/libei and verified target activation are reachable.",
          },
        ],
      },
    },
  };
}

function harness({
  preferenceEnabled = false,
  afterIdentityCaptured,
  session = "x11",
  runtimeOptions = {},
} = {}) {
  const userData = temporaryDirectory();
  const runtimeRoot = path.join(userData, "session");
  fs.mkdirSync(runtimeRoot, { mode: 0o700 });
  const binary = executable(path.join(userData, "driver"));
  const connectionStore = createCuaConnectionStore({ getUserData: () => userData });
  const preferenceStore = createLinuxCuaPreferenceStore({ getUserData: () => userData });
  if (preferenceEnabled) preferenceStore.write(true);
  const child = fakeChild();
  const fileIdentity = validateDriverCandidate(binary).fileIdentity;
  const inspect = vi.fn(async () => {
    afterIdentityCaptured?.(binary);
    return {
      status: "ready",
      path: binary,
      fileIdentity,
      source: "environment",
      driverVersion: "0.84.1",
      manifestSchema: "1",
      mcp: { command: binary, args: ["mcp"] },
      doctor: { ok: true, probes: [], warnings: [] },
      session,
      ...(session === "wayland" ? { compositor: "gnome-mutter" } : {}),
    };
  });
  const spawnProcess = vi.fn(() => child);
  const probe = vi.fn(async () => handshake(child.pid));
  const changes = [];
  const runtime = createLinuxCuaRuntime({
    getUserData: () => userData,
    connectionStore,
    preferenceStore,
    platform: "linux",
    env: {
      HOME: userData,
      PATH: "/usr/bin",
      DISPLAY: ":0",
      XDG_SESSION_TYPE: session,
      ...(session === "wayland"
        ? {
            WAYLAND_DISPLAY: "wayland-0",
            XDG_CURRENT_DESKTOP: "ubuntu:GNOME",
            DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1000/bus",
          }
        : {}),
      XDG_RUNTIME_DIR: runtimeRoot,
      OPENAI_API_KEY: "must-not-leak",
    },
    inspect,
    spawnProcess,
    probe,
    healthCheckIntervalMs: 0,
    identifier: () => "0123456789ab",
    processId: 1234,
    onChange: (connection) => changes.push(connection),
    ...runtimeOptions,
  });
  return {
    binary,
    changes,
    child,
    connectionStore,
    inspect,
    preferenceStore,
    probe,
    runtime,
    spawnProcess,
    userData,
  };
}

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

describe("X11 background input on the supervised driver", () => {
  it("only releases unmatched daemon presses on Stop and exit, across drag connections", async () => {
    const net = require("node:net");
    const socket = () => Object.assign(new EventEmitter(), {
      writable: true, write: vi.fn(() => true), end: vi.fn(), resume: vi.fn(), pipe: vi.fn(),
      destroy: vi.fn(), setTimeout: vi.fn(), unref: vi.fn(),
    });
    const control = socket();
    let accept = () => {};
    const server = Object.assign(new EventEmitter(), { listen: vi.fn(), listening: true, close: vi.fn() });
    const listener = vi.spyOn(net, "createServer").mockImplementation(callback => { accept = callback; return server; });
    const sockets = vi.spyOn(net, "createConnection").mockReturnValueOnce(control).mockImplementation(socket);
    // Windows reports no POSIX execute bits and writable parents for the simulated Linux driver.
    const modes = linuxDriverStats(true);
    const { runtime, child, binary, spawnProcess } = harness();
    const exists = fs.existsSync, open = fs.openSync;
    const library = vi.spyOn(fs, "existsSync").mockImplementation(file => String(file).endsWith("cua-x11.so") || exists(file));
    const handle = vi.spyOn(fs, "openSync").mockImplementation((file, ...args) =>
      String(file).endsWith("cua-x11.so") ? open(binary, "r") : open(file, ...args));
    try {
      const ready = await runtime.enable();
      expect(ready.status, ready.reasonCode).toBe("ready");
      const { generation } = ready;
      const { env } = spawnProcess.mock.calls[0][2];
      const authority = env.MURAGE_X11_AUTHORITY;
      const connect = (trusted = true) => {
        const peer = socket();
        accept(peer);
        const cookie = trusted && authority ? fs.readFileSync(authority).subarray(-16) : Buffer.alloc(16);
        const hello = Buffer.concat([Buffer.from([108, 0, 11, 0, 0, 0, 18, 0, 16, 0, 0, 0]), Buffer.from("MIT-MAGIC-COOKIE-1"), Buffer.alloc(2), cookie]);
        peer.emit("data", hello.subarray(0, 8));
        peer.emit("data", hello.subarray(8));
        return peer;
      };
      const send = (peer, type, detail, x = 0) => {
        const event = Buffer.alloc(44);
        event.set([25, 0, 11, 0, 42], 0);
        event[12] = type;
        event[13] = detail;
        event[24] = 42;
        event[36] = x;
        peer.emit("data", event.subarray(0, 20));
        peer.emit("data", event.subarray(20));
      };
      const stranger = connect(false);
      send(stranger, 2, 37);
      const first = connect();
      send(first, 4, 1);
      first.emit("close");
      const next = connect();
      send(next, 6, 0, 70);
      send(next, 2, 65);
      send(next, 2, 50);
      runtime.onHarnessMessage({ type: "murage:cua-release", generation });
      send(next, 3, 50);
      const releases = () => control.write.mock.calls.map(([b]) => b).filter(b => b[0] === 25)
        .map(b => [b[4], b[8], b[12], b[13], b[36]]);
      await vi.waitFor(() => expect(releases()).toEqual([[42, 2, 3, 65, 0], [42, 8, 5, 1, 70]]));
      expect(stranger.destroy).toHaveBeenCalled();
      expect(env.DISPLAY).toBe(":0");
      expect(env.XAUTHORITY).toBeUndefined();
      send(next, 4, 3);
      runtime.onHarnessMessage({ type: "murage:cua-release", generation: "aaaaaaaaaaaa" });
      await new Promise(resolve => setTimeout(resolve, 120));
      expect(releases()).toHaveLength(2);
      child.crash();
      expect(releases().slice(2)).toEqual([[42, 8, 5, 3, 0]]);
      expect(fs.existsSync(authority)).toBe(false);
    } finally {
      for (const mock of [library, handle, sockets, listener, ...modes]) mock.mockRestore();
      await runtime.shutdown();
    }
  });
});

describe("unavailable Linux CUA runtime", () => {
  it("fails closed without rejecting any IPC-facing operation", async () => {
    const persisted = [];
    const changed = [];
    const runtime = createUnavailableLinuxRuntime({
      connectionStore: { persist: (connection) => persisted.push(connection) },
      onChange: (connection) => changed.push(connection),
      processId: 1234,
    });

    for (const operation of ["initialize", "enable", "retry", "disable", "shutdown"]) {
      await expect(runtime[operation]()).resolves.toMatchObject({
        mode: "unavailable",
        status: "unavailable",
        reasonCode: "bundled-driver-invalid",
      });
    }
    expect(runtime.getStatus()).toEqual({
      enabled: false,
      status: "unavailable",
      reasonCode: "bundled-driver-invalid",
      message: "The bundled Cua Driver failed integrity validation.",
      driverPath: undefined,
      driverVersion: undefined,
      driverSource: undefined,
      session: undefined,
      compositor: undefined,
      warnings: [],
    });
    expect(persisted).toHaveLength(1);
    expect(changed).toHaveLength(1);
  });

  it("still returns a typed status if persisting the failure is unavailable", () => {
    const runtime = createUnavailableLinuxRuntime({
      connectionStore: {
        persist() {
          throw new Error("read-only user data");
        },
      },
    });
    expect(runtime.getStatus()).toMatchObject({
      enabled: false,
      status: "unavailable",
      reasonCode: "bundled-driver-invalid",
    });
  });

  it("clears a durable opt-in when the Wayland safety gate blocks startup", async () => {
    const preferenceStore = { write: vi.fn() };
    const runtime = createUnavailableLinuxRuntime({
      connectionStore: { persist: (connection) => connection },
      preferenceStore,
      clearPreference: true,
      reasonCode: "linux-wayland-seat-safety-blocked",
      message: "Local control is not available on Wayland yet.",
    });

    await expect(runtime.initialize()).resolves.toMatchObject({
      enabled: false,
      status: "unavailable",
      reasonCode: "linux-wayland-seat-safety-blocked",
    });
    await expect(runtime.enable()).resolves.toMatchObject({
      enabled: false,
      reasonCode: "linux-wayland-seat-safety-blocked",
    });
    expect(preferenceStore.write).toHaveBeenCalledOnce();
    expect(preferenceStore.write).toHaveBeenCalledWith(false);
  });
});

// Windows does not provide the POSIX executable and Unix-socket semantics this
// lifecycle contract exercises. Canonical short temp paths keep it portable
// across Linux and macOS.
describe.skipIf(process.platform === "win32")("Linux CUA opt-in and lifecycle", () => {
  it("cleans only known private runtime files from a dead owner", () => {
    const root = temporaryDirectory();
    const stale = path.join(root, "99999999-01234567-89a");
    const suspicious = path.join(root, "99999998-01234567-89a");
    fs.mkdirSync(stale, { mode: 0o700 });
    fs.writeFileSync(path.join(stale, "driver.pid"), "99999999\n", { mode: 0o600 });
    fs.mkdirSync(suspicious, { mode: 0o700 });
    fs.writeFileSync(path.join(suspicious, "unexpected"), "preserve", { mode: 0o600 });

    expect(
      cleanupStaleRuntimeDirectories(root, { isProcessAlive: () => false }),
    ).toBe(1);
    expect(fs.existsSync(stale)).toBe(false);
    expect(fs.readFileSync(path.join(suspicious, "unexpected"), "utf8")).toBe("preserve");
  });

  it("preserves a certified runtime directory while its owner is alive", () => {
    const root = temporaryDirectory();
    const live = path.join(root, "1234-01234567-89a");
    fs.mkdirSync(live, { mode: 0o700 });
    fs.writeFileSync(path.join(live, "driver.pid"), "1234\n", { mode: 0o600 });

    expect(cleanupStaleRuntimeDirectories(root, { isProcessAlive: () => true })).toBe(0);
    expect(fs.existsSync(path.join(live, "driver.pid"))).toBe(true);
  });

  // GitHub #50: a leftover whose pid another program took over keeps its own folder, and holds up nothing.
  it.each([true, false])("files a killed app left are no driver of this run (local control %s): the stop before a backup ends", async (preferenceEnabled) => {
    const context = harness({ preferenceEnabled });
    const stale = path.join(context.userData, "session", "murage-cua", `${process.pid}-01234567-89a`);
    fs.mkdirSync(stale, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(stale, "driver.pid"), `${process.pid}\n`, { mode: 0o600 });
    const descriptor = path.join(context.userData, "cua-connection.json");
    fs.writeFileSync(descriptor, JSON.stringify({ mode: "linux-supervised", status: "ready", generation: "00000000000f" }));
    const signals = vi.spyOn(process, "kill");
    try {
      await context.runtime.initialize();
      expect(JSON.parse(fs.readFileSync(descriptor, "utf8")).generation).not.toBe("00000000000f");
      expect(context.spawnProcess).toHaveBeenCalledTimes(preferenceEnabled ? 1 : 0);
      await expect(context.runtime.shutdown()).resolves.toMatchObject({ status: "stopped" });
      expect(signals.mock.calls.filter(([, signal]) => signal !== 0)).toEqual([]);
    } finally { signals.mockRestore(); }
  });

  it("does not inspect or execute a driver before explicit opt-in", async () => {
    const context = harness();
    await context.runtime.initialize();
    expect(context.inspect).not.toHaveBeenCalled();
    expect(context.spawnProcess).not.toHaveBeenCalled();
    expect(context.runtime.getStatus()).toMatchObject({
      enabled: false,
      status: "disabled",
      reasonCode: "opt-in-required",
    });
  });

  it("passes the exact packaged candidate and architecture into inspection", async () => {
    const bundledDriverPath = "/opt/Murage/resources/cua-linux-x64/cua-driver";
    const context = harness({
      runtimeOptions: { bundledDriverPath, arch: "x64" },
    });
    await context.runtime.enable();
    expect(context.inspect).toHaveBeenCalledWith(
      expect.objectContaining({
        platform: "linux",
        arch: "x64",
        bundledDriverPath,
      }),
    );
  });

  it("publishes a retryable error when driver inspection throws", async () => {
    const inspectError = Object.assign(new Error("probe failed"), {
      code: "driver-inspection-failed",
    });
    const context = harness({
      runtimeOptions: { inspect: vi.fn(async () => Promise.reject(inspectError)) },
    });

    await expect(context.runtime.enable()).resolves.toMatchObject({
      status: "error",
      reasonCode: "driver-inspection-failed",
    });
    expect(context.runtime.getStatus()).toMatchObject({
      status: "error",
      reasonCode: "driver-inspection-failed",
    });
    expect(context.spawnProcess).not.toHaveBeenCalled();
  });

  it("coalesces starts, verifies a private daemon, and publishes a strict ready descriptor", async () => {
    const context = harness();
    const [first, second] = await Promise.all([context.runtime.enable(), context.runtime.enable()]);
    expect(first).toEqual(second);
    expect(context.inspect).toHaveBeenCalledTimes(1);
    expect(context.spawnProcess).toHaveBeenCalledTimes(1);
    expect(context.spawnProcess).toHaveBeenCalledWith(
      context.binary,
      expect.arrayContaining([
        "serve",
        "--embedded",
        "--no-overlay",
        "--socket",
        "--permission-mode",
        "standard",
      ]),
      expect.objectContaining({ shell: false, stdio: ["pipe", "ignore", "pipe"] }),
    );
    const daemonArgs = context.spawnProcess.mock.calls[0][1];
    expect(daemonArgs.filter((argument) => argument === "--no-overlay")).toHaveLength(1);
    const spawnOptions = context.spawnProcess.mock.calls[0][2];
    expect(spawnOptions.env).toMatchObject({
      CUA_DRIVER_EMBEDDED: "1",
      CUA_DRIVER_PARENT_LIVENESS_STDIN: "1",
      CUA_DRIVER_HOST_BUNDLE_ID: "com.murage.app",
      CUA_DRIVER_RS_UPDATE_CHECK: "false",
      CUA_DRIVER_RS_TELEMETRY_ENABLED: "false",
    });
    expect(spawnOptions.env.OPENAI_API_KEY).toBeUndefined();
    expect(context.probe).toHaveBeenCalledWith(expect.stringMatching(/driver\.sock$/), {
      childPid: context.child.pid,
      driverVersion: "0.84.1",
      session: "x11",
    });
    expect(context.runtime.getConnection()).toMatchObject({
      schemaVersion: 1,
      mode: "linux-x11-supervised",
      platform: "linux",
      session: "x11",
      enabled: true,
      status: "ready",
      ownerPid: 1234,
      generation: "0123456789ab",
      driver: {
        path: context.binary,
        version: "0.84.1",
        source: "environment",
        manifestSchema: "1",
        fileIdentity: validateDriverCandidate(context.binary).fileIdentity,
      },
      daemon: { pid: 4321, contractVersion: "0.9.0" },
      mcp: {
        command: context.binary,
        args: ["mcp", "--embedded", "--socket", expect.stringMatching(/driver\.sock$/)],
        env: {
          CUA_DRIVER_EMBEDDED: "1",
          CUA_DRIVER_HOST_BUNDLE_ID: "com.murage.app",
          CUA_DRIVER_RS_UPDATE_CHECK: "false",
          CUA_DRIVER_RS_TELEMETRY_ENABLED: "false",
        },
      },
    });
    const descriptor = path.join(context.userData, "cua-connection.json");
    expect(fs.statSync(descriptor).mode & 0o777).toBe(0o600);
    expect(fs.statSync(context.userData).mode & 0o777).toBe(0o700);
    expect(JSON.parse(fs.readFileSync(descriptor, "utf8"))).toMatchObject({
      driver: { fileIdentity: validateDriverCandidate(context.binary).fileIdentity },
    });
    expect(context.runtime.getStatus()).not.toHaveProperty("fileIdentity");
    expect(context.runtime.getStatus()).not.toHaveProperty("driver.fileIdentity");
  });

  it("refuses to spawn when the inspected executable identity changes", async () => {
    const context = harness({
      afterIdentityCaptured(binary) {
        fs.appendFileSync(binary, "# changed after inspection\n");
      },
    });
    await context.runtime.enable();
    expect(context.spawnProcess).not.toHaveBeenCalled();
    expect(context.probe).not.toHaveBeenCalled();
    expect(context.runtime.getConnection()).toMatchObject({
      mode: "unavailable",
      status: "error",
      reasonCode: "driver-changed",
    });
    expect(fs.readFileSync(path.join(context.userData, "cua-connection.json"), "utf8")).not.toContain(
      "fileIdentity",
    );
  });

  it("invalidates readiness immediately when the owned daemon exits", async () => {
    const context = harness();
    await context.runtime.enable();
    context.child.crash();
    expect(context.runtime.getConnection()).toMatchObject({
      mode: "unavailable",
      status: "error",
      reasonCode: "daemon-exited",
      generation: "0123456789ab",
    });
    expect(
      JSON.parse(fs.readFileSync(path.join(context.userData, "cua-connection.json"), "utf8")),
    ).toMatchObject({ mode: "unavailable", reasonCode: "daemon-exited" });
  });

  it("closes the parent-liveness pipe on shutdown without clearing durable opt-in", async () => {
    const context = harness();
    await context.runtime.enable();
    await context.runtime.shutdown();
    expect(context.child.stdin.end).toHaveBeenCalledOnce();
    expect(context.child.kill).not.toHaveBeenCalled();
    expect(context.preferenceStore.read()).toBe(true);
    expect(context.runtime.getConnection()).toMatchObject({
      mode: "unavailable",
      status: "stopped",
      reasonCode: "app-stopped",
    });
  });

  it("does not wait again for a child that was already reaped by a signal", async () => {
    const context = harness();
    await context.runtime.enable();
    context.child.signalCode = "SIGTERM";
    context.child.stdin.end = vi.fn();
    vi.useFakeTimers();
    try {
      const shutdown = context.runtime.shutdown();
      await vi.advanceTimersByTimeAsync(0);
      await expect(shutdown).resolves.toMatchObject({
        status: "stopped",
        reasonCode: "app-stopped",
      });
      expect(context.child.kill).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("serializes an in-flight start before retrying with a fresh runtime", async () => {
    let releaseFirstProbe;
    const firstProbeGate = new Promise((resolve) => {
      releaseFirstProbe = resolve;
    });
    const firstChild = fakeChild(4321);
    const children = [firstChild, fakeChild(4322)];
    const spawnProcess = vi.fn(() => children.shift());
    const probe = vi
      .fn()
      .mockImplementationOnce(async () => {
        await firstProbeGate;
        return handshake(4321);
      })
      .mockResolvedValueOnce(handshake(4322));
    const context = harness({ runtimeOptions: { spawnProcess, probe } });

    const firstStart = context.runtime.enable();
    await vi.waitFor(() => expect(probe).toHaveBeenCalledTimes(1));
    const retry = context.runtime.retry();
    releaseFirstProbe();

    await expect(firstStart).resolves.toMatchObject({ status: "ready" });
    await expect(retry).resolves.toMatchObject({ status: "ready", daemon: { pid: 4322 } });
    expect(spawnProcess).toHaveBeenCalledTimes(2);
    expect(firstChild.exitCode !== null || firstChild.signalCode !== null).toBe(true);
  });

  it("starts on launch only after a durable prior opt-in and supports explicit disable", async () => {
    const context = harness({ preferenceEnabled: true });
    await context.runtime.initialize();
    expect(context.runtime.getConnection().mode).toBe("linux-x11-supervised");
    await context.runtime.disable();
    expect(context.preferenceStore.read()).toBe(false);
    expect(context.runtime.getStatus()).toMatchObject({ enabled: false, status: "disabled" });
  });

  it("publishes the distinct GNOME Wayland contract and propagates the opt-in environment", async () => {
    const context = harness({ session: "wayland" });
    await context.runtime.enable();
    expect(context.probe).toHaveBeenCalledWith(expect.stringMatching(/driver\.sock$/), {
      childPid: context.child.pid,
      driverVersion: "0.84.1",
      session: "wayland",
    });
    expect(context.spawnProcess.mock.calls[0][2].env.CUA_DRIVER_RS_ENABLE_WAYLAND).toBe("1");
    expect(context.runtime.getConnection()).toMatchObject({
      mode: "linux-wayland-gnome-supervised",
      session: "wayland",
      compositor: "gnome-mutter",
      mcp: {
        env: {
          CUA_DRIVER_RS_ENABLE_WAYLAND: "1",
          CUA_DRIVER_RS_TELEMETRY_ENABLED: "false",
          CUA_DRIVER_RS_UPDATE_CHECK: "false",
        },
      },
    });
  });

  it("revokes Wayland readiness when a prompt-free health recheck fails", async () => {
    let healthTick = null;
    const timer = { unref: vi.fn() };
    const clearRecurring = vi.fn();
    const context = harness({
      session: "wayland",
      runtimeOptions: {
        healthCheckIntervalMs: 30_000,
        healthProbe: vi.fn(async () => {
          throw Object.assign(new Error("The Cua WinRects helper is no longer active."), {
            code: "wayland-helper-required",
          });
        }),
        setRecurring: vi.fn((callback) => {
          healthTick = callback;
          return timer;
        }),
        clearRecurring,
      },
    });
    await context.runtime.enable();
    expect(context.runtime.getConnection().status).toBe("ready");
    healthTick();
    await vi.waitFor(() => {
      expect(context.runtime.getConnection()).toMatchObject({
        mode: "unavailable",
        status: "error",
        reasonCode: "wayland-helper-required",
      });
    });
    expect(clearRecurring).toHaveBeenCalledWith(timer);
    expect(context.child.stdin.end).toHaveBeenCalledOnce();
  });
});

// POSIX modes and symlink guarantees are available on Linux and macOS.
describe.skipIf(process.platform === "win32")("Linux CUA private data", () => {
  it("uses strict preference schema and private atomic files", () => {
    const userData = temporaryDirectory();
    const store = createLinuxCuaPreferenceStore({ getUserData: () => userData });
    store.write(true);
    const file = path.join(userData, "cua-local-control.json");
    expect(store.read()).toBe(true);
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(JSON.parse(fs.readFileSync(file, "utf8"))).toEqual({
      schemaVersion: 2,
      linuxLocalControlEnabled: true,
    });
    fs.writeFileSync(file, JSON.stringify({ schemaVersion: 1, linuxLocalControlEnabled: true }), {
      mode: 0o600,
    });
    expect(store.read()).toBe(false);
    fs.writeFileSync(file, JSON.stringify({ schemaVersion: 2, linuxLocalControlEnabled: true, extra: true }), {
      mode: 0o600,
    });
    expect(store.read()).toBe(false);
  });

  it("does not follow a symlink when creating private state", () => {
    const root = temporaryDirectory();
    const target = path.join(root, "target.json");
    const link = path.join(root, "state.json");
    fs.writeFileSync(target, "untouched", { mode: 0o600 });
    fs.symlinkSync(target, link);
    writePrivateJson(link, { ok: true });
    expect(fs.readFileSync(target, "utf8")).toBe("untouched");
    expect(JSON.parse(fs.readFileSync(link, "utf8"))).toEqual({ ok: true });
  });
});

describe("Linux CUA handshake validation", () => {
  it("pins metadata to the certified child and contract", () => {
    const valid = { ok: true, result: handshake(99).metadata };
    expect(validateDaemonMetadata(valid, { childPid: 99 })).toEqual(valid.result);
    expect(() => validateDaemonMetadata(valid, { childPid: 100 })).toThrow(/PID/);
    expect(() =>
      validateDaemonMetadata({ ok: true, result: { ...valid.result, contract_version: "9" } }),
    ).toThrow(/contract_version/);
  });

  it("requires the inspect and mutation tool surface", () => {
    const tools = handshake().tools.map((name) => ({ name }));
    const manifest = { schema_version: "1", capability_version: "1", tools };
    expect(validateToolSurface({ ok: true, result: manifest })).toEqual([...handshake().tools].sort());
    expect(() =>
      validateToolSurface({
        ok: true,
        result: {
          ...manifest,
          tools: tools.filter((tool) => tool.name !== "type_text"),
        },
      }),
    ).toThrow(/type_text/);
    expect(() =>
      validateToolSurface({ ok: true, result: { ...manifest, capability_version: "2" } }),
    ).toThrow(/could not be verified/);
  });

  it("accepts only a healthy certified Wayland report", () => {
    expect(validateWaylandHealthReport(healthyWaylandHealth())).toEqual({
      schemaVersion: "1",
      overall: "ok",
      requiredChecks: ["ax_capability", "screen_capture_capability", "wayland_backend"],
    });
    const unhealthy = healthyWaylandHealth();
    const check = unhealthy.result.structuredContent.checks.find(
      (entry) => entry.name === "wayland_backend",
    );
    check.status = "fail";
    check.message = "The compositor has no verified target-activation adapter.";
    check.hint = "Install and enable the bundled WinRects Shell helper.";
    unhealthy.result.structuredContent.overall = "degraded";
    expect(() => validateWaylandHealthReport(unhealthy)).toThrowError(
      expect.objectContaining({ code: "wayland-helper-required" }),
    );
    expect(() =>
      validateWaylandHealthReport({
        ...healthyWaylandHealth(),
        result: {
          structuredContent: {
            ...healthyWaylandHealth().result.structuredContent,
            schema_version: "2",
          },
        },
      }),
    ).toThrowError(expect.objectContaining({ code: "invalid-health-report" }));
  });

  it("calls health_report during the private daemon handshake only on Wayland", async () => {
    const calls = [];
    const request = vi.fn(async (_socket, payload) => {
      calls.push(payload);
      if (payload.method === "metadata") return { ok: true, result: handshake(99).metadata };
      if (payload.method === "list") {
        return {
          ok: true,
          result: {
            schema_version: "1",
            capability_version: "1",
            tools: handshake().tools.map((name) => ({ name })),
          },
        };
      }
      return healthyWaylandHealth();
    });

    await expect(
      probePrivateDaemon("/tmp/cua.sock", {
        childPid: 99,
        session: "wayland",
        request,
        timeoutMs: 100,
      }),
    ).resolves.toMatchObject({ health: { overall: "ok" } });
    expect(calls.at(-1)).toEqual({ method: "call", name: "health_report", args: {} });
  });
});

it("retires the current X11 generation before selecting the bundled previous driver", async () => {
  const root = temporaryDirectory();
  const current = fs.realpathSync(executable(path.join(root, "current")));
  const previous = fs.realpathSync(executable(path.join(root, "previous")));
  const events = [];
  const modes = linuxDriverStats();
  const { runtime } = harness({ runtimeOptions: {
    bundledDriverPath: current, previousDriverPath: previous,
    inspect: async ({ bundledDriverPath: file }) => ({
      status: "ready", path: file, source: "bundled", fileIdentity: validateDriverCandidate(file).fileIdentity,
      driverVersion: file === current ? "0.87.0" : "0.73.7", manifestSchema: "1", doctor: { warnings: [] }, session: "x11",
    }),
    spawnProcess(file) {
      events.push(file);
      const child = fakeChild();
      child.once("exit", () => events.push("exit"));
      return child;
    },
  } });
  try {
    const first = await runtime.enable();
    expect(first.status, first.reasonCode).toBe("ready");
    expect(first.driver.version).toBe("0.87.0");
    const previousMessage = { type: "murage:cua-previous", generation: first.generation };
    runtime.onHarnessMessage({ ...previousMessage, generation: "fedcba987654" });
    expect(events).toEqual([current]);
    expect(runtime.onHarnessMessage(previousMessage)).toBe(true);
    await vi.waitFor(() => expect(runtime.getConnection()?.driver?.version).toBe("0.73.7"));
    expect(events).toEqual([current, "exit", previous]);
  } finally {
    try { await runtime.shutdown(); }
    finally { for (const mock of modes) mock.mockRestore(); }
  }
});

it.each([["0.87.0", "0.12.0"], ["0.73.7", "0.9.0"]])("binds the private daemon to the inspected X11 %s contract", async (driverVersion, contract) => {
  const metadata = { ...handshake().metadata, driver_version: driverVersion, contract_version: contract };
  const request = async (_socket, { method }) => ({ ok: true, result: method === "metadata" ? metadata : {
    tools: handshake().tools.map(name => ({ name })), schema_version: "1", capability_version: "1",
  } });
  const result = await probePrivateDaemon("fixture", { request, childPid: metadata.pid, driverVersion });
  expect(result.metadata).toEqual(metadata);
  metadata.contract_version = contract === "0.12.0" ? "0.9.0" : "0.12.0";
  expect(() => validateDaemonMetadata({ ok: true, result: metadata }, { driverVersion })).toThrow(/contract_version/);
});
