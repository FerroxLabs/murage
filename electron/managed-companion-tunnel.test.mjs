import { execFile, spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  cleanupStaleManagedCompanionTokens,
  createManagedCompanionTunnel,
  MANAGED_COMPANION_ORIGIN_VERSION,
  MANAGED_COMPANION_ORIGIN_VERSION_FIELD,
  managedCompanionTunnelAccess,
  normalizeManagedCompanionEndpoint,
  resolveCloudflaredBinary,
  withManagedCompanionTunnelAccess,
  withoutManagedCompanionTunnelAccess,
} from "./managed-companion-tunnel.mjs";

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, execFile: vi.fn(actual.execFile) };
});

const TOKEN = `eyJ${"a".repeat(120)}=`;
const ENDPOINT = "https://c-installation.murage.ai";
const BINARY = "/trusted/cloudflared";
const GUARDIAN = "/trusted/managed-companion-guardian.mjs";
const RUNTIME = "/trusted/electron";
const ORIGIN_TARGET =
  process.platform === "win32"
    ? {
        pid: 31337,
        socketPath:
          "\\\\.\\pipe\\murage-companion-origin-31337-12345678-1234-1234-1234-123456789abc",
      }
    : { pid: 31337, socketPath: "/tmp/murage-companion-origin-test/origin.sock" };
const temporaryDirectories = [];

function temporaryDirectory() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "murage-managed-tunnel-"));
  temporaryDirectories.push(directory);
  return directory;
}

function fakeChild(pid = 4242) {
  const child = new EventEmitter();
  child.pid = pid;
  child.exitCode = null;
  child.signalCode = null;
  child.stdin = {
    end: vi.fn(() => {
      queueMicrotask(() => {
        if (child.exitCode !== null || child.signalCode !== null) return;
        child.exitCode = 0;
        child.emit("exit", 0, null);
      });
    }),
  };
  child.kill = vi.fn((signal) => {
    if (child.exitCode !== null || child.signalCode !== null) return true;
    child.signalCode = signal;
    queueMicrotask(() => child.emit("exit", null, signal));
    return true;
  });
  child.crash = () => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    child.exitCode = 1;
    child.emit("exit", 1, null);
  };
  return child;
}

// A guardian whose stdout carries connector reports and closes on exit.
function reportingChild(pid, chunks) {
  const child = fakeChild(pid);
  const stdout = new EventEmitter();
  // The manager sets the encoding just before it listens: report after that.
  stdout.setEncoding = () => queueMicrotask(() => {
    for (const chunk of chunks) stdout.emit("data", chunk);
  });
  stdout.closed = false;
  child.stdout = stdout;
  child.once("exit", () => queueMicrotask(() => {
    stdout.closed = true;
    stdout.emit("close");
  }));
  return child;
}

function healthyResponse() {
  return {
    ok: true,
    text: async () => JSON.stringify({ app: "murage" }),
  };
}

afterEach(() => {
  vi.mocked(execFile).mockReset();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.useRealTimers();
  for (const directory of temporaryDirectories.splice(0)) {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

describe("managed companion credentials", () => {
  it("accepts only complete HTTPS-origin credentials", () => {
    expect(normalizeManagedCompanionEndpoint(" https://C-Test.Example/ ")).toBe(
      "https://c-test.example",
    );
    for (const value of [
      "http://c-test.example",
      "https://user:secret@c-test.example",
      "https://c-test.example/path",
      "https://c-test.example?query=yes",
    ]) {
      expect(normalizeManagedCompanionEndpoint(value)).toBe("");
    }

    expect(
      managedCompanionTunnelAccess({
        managedCompanionEndpointUrl: ENDPOINT,
        managedCompanionConnectorToken: TOKEN,
        [MANAGED_COMPANION_ORIGIN_VERSION_FIELD]: MANAGED_COMPANION_ORIGIN_VERSION,
      }),
    ).toEqual({ endpoint: ENDPOINT, token: TOKEN });
    expect(
      managedCompanionTunnelAccess({
        managedCompanionEndpointUrl: ENDPOINT,
        managedCompanionConnectorToken: "short",
        [MANAGED_COMPANION_ORIGIN_VERSION_FIELD]: MANAGED_COMPANION_ORIGIN_VERSION,
      }),
    ).toBeNull();
    expect(
      managedCompanionTunnelAccess({
        managedCompanionEndpointUrl: ENDPOINT,
        managedCompanionConnectorToken: TOKEN,
      }),
    ).toBeNull();
  });

  it("copies a valid provision response into and out of the encrypted credential shape", () => {
    const credentials = { composioApiKey: "keep-me" };
    const provisioned = withManagedCompanionTunnelAccess(credentials, {
      endpoint: { url: `${ENDPOINT}/` },
      connectorToken: TOKEN,
    });
    expect(provisioned).toEqual({
      composioApiKey: "keep-me",
      managedCompanionEndpointUrl: ENDPOINT,
      managedCompanionConnectorToken: TOKEN,
      [MANAGED_COMPANION_ORIGIN_VERSION_FIELD]: MANAGED_COMPANION_ORIGIN_VERSION,
    });
    expect(withoutManagedCompanionTunnelAccess(provisioned)).toEqual(credentials);
    expect(() =>
      withManagedCompanionTunnelAccess(credentials, {
        endpoint: { url: "http://insecure.example" },
        connectorToken: TOKEN,
      }),
    ).toThrow(/invalid managed endpoint/);
  });
});

describe("cloudflared binary resolution", () => {
  it("requires the bundled Resources binary in production", () => {
    const resourcesPath = path.join(
      path.parse(process.cwd()).root,
      "Applications",
      "Murage",
      "Contents",
      "Resources",
    );
    const bundledBinary = path.join(resourcesPath, "cloudflared", "cloudflared");
    expect(
      resolveCloudflaredBinary({
        isPackaged: true,
        resourcesPath,
        platform: "darwin",
        exists: (candidate) => candidate === bundledBinary,
      }),
    ).toBe(bundledBinary);
    expect(
      resolveCloudflaredBinary({
        isPackaged: true,
        resourcesPath,
        platform: "darwin",
        exists: () => false,
      }),
    ).toBeNull();
  });

  it("rejects a relative development override instead of searching it on PATH", () => {
    expect(
      resolveCloudflaredBinary({
        isPackaged: false,
        resourcesPath: "/resources",
        appPath: "/checkout",
        platform: "linux",
        arch: "x64",
        environment: { MURAGE_CLOUDFLARED_PATH: "./untrusted-cloudflared" },
        exists: () => true,
      }),
    ).toBeNull();
  });
});

describe("managed connector lifecycle", () => {
  it("uses a private token file, sanitized environment, and advertises only after verification", async () => {
    const runtimeRoot = path.join(temporaryDirectory(), "runtime");
    const child = fakeChild();
    let capturedToken;
    let capturedMode;
    const spawnProcess = vi.fn((binary, args, options) => {
      const tokenFile = args[2];
      capturedToken = fs.readFileSync(tokenFile, "utf8");
      capturedMode = fs.statSync(tokenFile).mode & 0o777;
      expect(binary).toBe(RUNTIME);
      expect(args).toEqual([
        GUARDIAN,
        BINARY,
        tokenFile,
        ORIGIN_TARGET.socketPath,
        String(ORIGIN_TARGET.pid),
        "8812",
      ]);
      expect(JSON.stringify(args)).not.toContain(TOKEN);
      expect(options).toMatchObject({ shell: false, windowsHide: true });
      // Windows adds one thing to every launch: the preload that hides a child's console window (shared/win-hide-child-process.cjs).
      expect(options.env).toEqual({ PATH: "/usr/bin", ELECTRON_RUN_AS_NODE: "1",
        ...(process.platform === "win32" ? { NODE_OPTIONS: expect.stringMatching(/^--require="[^"]*win-hide-child-process\.cjs"$/) } : {}) });
      return child;
    });
    const states = [];
    const manager = createManagedCompanionTunnel({
      binaryPath: BINARY,
      guardianEntry: GUARDIAN,
      runtimeExecutable: RUNTIME,
      runtimeRoot,
      environment: {
        PATH: "/usr/bin",
        TUNNEL_TOKEN: "must-not-leak",
        TUNNEL_TOKEN_FILE: "/attacker/file",
        CLOUDFLARED_TOKEN: "must-not-leak",
        CF_TUNNEL_TOKEN: "must-not-leak",
        TUNNEL_LOGLEVEL: "debug",
        TUNNEL_TRANSPORT_PROTOCOL: "quic",
        HTTP_PROXY: "http://attacker.invalid",
        AWS_SECRET_ACCESS_KEY: "must-not-leak",
      },
      spawnProcess,
      fetchImpl: vi.fn(async (_url, options) => {
        expect(options).toMatchObject({ redirect: "error" });
        return healthyResponse();
      }),
      onChange: (state) => states.push(state),
    });

    await expect(
      manager.start({ endpoint: ENDPOINT, token: TOKEN, originTarget: ORIGIN_TARGET }),
    ).resolves.toMatchObject({
      status: "ready",
      ready: true,
      configured: true,
      endpoint: ENDPOINT,
    });
    expect(capturedToken).toBe(TOKEN);
    if (process.platform !== "win32") expect(capturedMode).toBe(0o600);
    expect(fs.readdirSync(runtimeRoot)).toEqual([]);
    expect(states.map((state) => state.status)).toEqual(["starting", "ready"]);

    await manager.stop();
    expect(child.stdin.end).toHaveBeenCalledOnce();
    expect(child.kill).not.toHaveBeenCalled();
    expect(manager.getStatus()).toEqual({
      configured: true,
      endpoint: ENDPOINT,
      ready: false,
      status: "stopped",
    });
  });

  it("keeps retry state secret-free when hosted verification fails", async () => {
    const child = fakeChild();
    const manager = createManagedCompanionTunnel({
      binaryPath: BINARY,
      guardianEntry: GUARDIAN,
      runtimeExecutable: RUNTIME,
      runtimeRoot: path.join(temporaryDirectory(), "runtime"),
      spawnProcess: vi.fn(() => child),
      fetchImpl: vi.fn(async () => ({ ok: false, text: async () => "" })),
      verifyTimeoutMs: 0,
      maxRetryMs: 60_000,
    });

    const state = await manager.start({
      endpoint: ENDPOINT,
      token: TOKEN,
      originTarget: ORIGIN_TARGET,
    });
    expect(state).toMatchObject({
      status: "retrying",
      ready: false,
      endpoint: ENDPOINT,
      retryInMs: 1_000,
    });
    expect(JSON.stringify(state)).not.toContain(TOKEN);
    await manager.stop();
  });

  it("preempts a hanging startup probe by closing the guardian owner pipe", async () => {
    const child = fakeChild();
    const spawnProcess = vi.fn(() => child);
    const states = [];
    const manager = createManagedCompanionTunnel({
      binaryPath: BINARY,
      guardianEntry: GUARDIAN,
      runtimeExecutable: RUNTIME,
      runtimeRoot: path.join(temporaryDirectory(), "runtime"),
      spawnProcess,
      // Deliberately ignore AbortSignal: cancellation must wake the lifecycle
      // even if a fetch implementation or network stack never settles.
      fetchImpl: vi.fn(() => new Promise(() => {})),
      onChange: (state) => states.push(state),
    });

    const starting = manager.start({ endpoint: ENDPOINT, token: TOKEN, originTarget: ORIGIN_TARGET });
    await vi.waitFor(() => expect(spawnProcess).toHaveBeenCalledOnce());

    const stopping = manager.stop();
    // This assertion is intentionally before either lifecycle promise is
    // awaited: stop intent must signal the owned process synchronously rather
    // than sitting behind the 15-second verification transition.
    expect(child.stdin.end).toHaveBeenCalledOnce();
    expect(child.kill).not.toHaveBeenCalled();
    await expect(stopping).resolves.toMatchObject({ status: "stopped", ready: false });
    await expect(starting).resolves.toBeDefined();
    await new Promise((resolve) => setImmediate(resolve));

    expect(manager.getStatus()).toMatchObject({ status: "stopped", ready: false });
    expect(states.map((state) => state.status)).toEqual(["starting", "stopped"]);
    expect(spawnProcess).toHaveBeenCalledOnce();
  });

  it("lets stop supersede a queued start before it can spawn", async () => {
    const spawnProcess = vi.fn(() => fakeChild());
    const manager = createManagedCompanionTunnel({
      binaryPath: BINARY,
      guardianEntry: GUARDIAN,
      runtimeExecutable: RUNTIME,
      runtimeRoot: path.join(temporaryDirectory(), "runtime"),
      spawnProcess,
      fetchImpl: vi.fn(async () => healthyResponse()),
    });

    const starting = manager.start({ endpoint: ENDPOINT, token: TOKEN, originTarget: ORIGIN_TARGET });
    const stopping = manager.stop();
    await Promise.all([starting, stopping]);

    expect(spawnProcess).not.toHaveBeenCalled();
    expect(manager.getStatus()).toMatchObject({ status: "stopped", ready: false });
  });

  it("backs off after an unexpected exit, restarts, and cancels future work on stop", async () => {
    vi.useFakeTimers();
    const children = [fakeChild(1), fakeChild(2)];
    const spawnProcess = vi.fn(() => children[spawnProcess.mock.calls.length - 1]);
    const manager = createManagedCompanionTunnel({
      binaryPath: BINARY,
      guardianEntry: GUARDIAN,
      runtimeExecutable: RUNTIME,
      runtimeRoot: path.join(temporaryDirectory(), "runtime"),
      spawnProcess,
      fetchImpl: vi.fn(async () => healthyResponse()),
    });

    await manager.start({ endpoint: ENDPOINT, token: TOKEN, originTarget: ORIGIN_TARGET });
    children[0].crash();
    expect(manager.getStatus()).toMatchObject({ status: "retrying", retryInMs: 1_000 });
    await vi.advanceTimersByTimeAsync(1_000);
    await vi.runAllTicks();
    expect(spawnProcess).toHaveBeenCalledTimes(2);
    expect(manager.getStatus()).toMatchObject({ status: "ready", ready: true });

    children[1].crash();
    await manager.stop();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(spawnProcess).toHaveBeenCalledTimes(2);
  });

  it("cleans only private token files whose owner process is dead", () => {
    const runtimeRoot = path.join(temporaryDirectory(), "runtime");
    fs.mkdirSync(runtimeRoot, { recursive: true, mode: 0o700 });
    const stale = path.join(runtimeRoot, "connector-1234-12345678-1234-1234-1234-123456789abc.token");
    const live = path.join(runtimeRoot, "connector-5678-12345678-1234-1234-1234-123456789abc.token");
    const unrelated = path.join(runtimeRoot, "keep-me.txt");
    fs.writeFileSync(stale, TOKEN, { mode: 0o600 });
    fs.writeFileSync(live, TOKEN, { mode: 0o600 });
    fs.writeFileSync(unrelated, "keep", { mode: 0o600 });

    expect(
      cleanupStaleManagedCompanionTokens(runtimeRoot, {
        isProcessAlive: (pid) => pid === 5678,
      }),
    ).toBe(1);
    expect(fs.existsSync(stale)).toBe(false);
    expect(fs.existsSync(live)).toBe(true);
    expect(fs.existsSync(unrelated)).toBe(true);
  });
});

describe("H216 connector exit proof", () => {
  const access = { endpoint: ENDPOINT, token: TOKEN, originTarget: ORIGIN_TARGET };
  const tunnel = (overrides) => createManagedCompanionTunnel({
    binaryPath: BINARY,
    guardianEntry: GUARDIAN,
    runtimeExecutable: RUNTIME,
    runtimeRoot: path.join(temporaryDirectory(), "runtime"),
    fetchImpl: vi.fn(async () => healthyResponse()),
    stopGraceMs: 50,
    ...overrides,
  });

  it("reads only complete newline-terminated reports, so a split write is never PID 1", async () => {
    // "connector 1" + "999999999\n" is one report of a PID that is not running.
    const child = reportingChild(4242, ["connector 1", "999999999\n"]);
    const manager = tunnel({ spawnProcess: vi.fn(() => child) });
    await expect(manager.start(access)).resolves.toMatchObject({ status: "ready" });
    await manager.stop();
    await vi.waitFor(() => expect(manager.getStatus().status).toBe("stopped"));
  });

  it("keeps a reported live PID running even when the report arrives in pieces", async () => {
    const child = reportingChild(4242, ["conn", `ector ${process.pid}`, "\n"]);
    const manager = tunnel({ spawnProcess: vi.fn(() => child) });
    await manager.start(access);
    await expect(manager.stop()).resolves.toMatchObject({ status: "stopping" });
  });

  it("on Windows the guardian's exit proves the connector gone when no PID was reported: cloudflared shares its kill-on-close job", async () => {
    const children = [fakeChild(4242), fakeChild(4343)];
    const spawnProcess = vi.fn(() => children[spawnProcess.mock.calls.length - 1]);
    const manager = tunnel({ platform: "win32", spawnProcess });
    await manager.start(access);
    await expect(manager.stop()).resolves.toMatchObject({ status: "stopped" });
    expect(children[0].kill).not.toHaveBeenCalled();
    await expect(manager.start(access)).resolves.toMatchObject({ status: "ready" });
    expect(spawnProcess).toHaveBeenCalledTimes(2);
  });

  it("on Windows a reported connector PID that is gone proves the exit", async () => {
    const child = reportingChild(4242, ["connector 1999999999\n"]);
    const manager = tunnel({ platform: "win32", spawnProcess: vi.fn(() => child) });
    await manager.start(access);
    await expect(manager.stop()).resolves.toMatchObject({ status: "stopped" });
  });

  it("asks the owner to restart once a connector stays unproven past the bound, and never starts a second one", async () => {
    const child = reportingChild(4242, [`connector ${process.pid}\n`]);
    const spawnProcess = vi.fn(() => child);
    const manager = tunnel({ spawnProcess, exitProofLimitMs: 0 });
    await manager.start(access);
    await expect(manager.stop()).resolves.toMatchObject({
      status: "stopping",
      restartRequired: true,
      error: "Restart Murage to finish turning off phone access.",
    });
    await expect(manager.start(access)).resolves.toMatchObject({ status: "stopping", restartRequired: true });
    expect(spawnProcess).toHaveBeenCalledOnce();
  });
});

// macOS and Linux only: on Windows a connector cannot outlive its guardian.
describe.skipIf(process.platform === "win32")("H216 connector record across launches", () => {
  const access = { endpoint: ENDPOINT, token: TOKEN, originTarget: ORIGIN_TARGET, issuer: "https://cp.example.test" };
  const tunnel = (runtimeRoot, overrides) => createManagedCompanionTunnel({
    binaryPath: BINARY,
    guardianEntry: GUARDIAN,
    runtimeExecutable: RUNTIME,
    runtimeRoot,
    fetchImpl: vi.fn(async () => healthyResponse()),
    stopGraceMs: 50,
    ...overrides,
  });
  const recordOf = (runtimeRoot) => `${runtimeRoot}.connector.json`;
  const linuxBoot = "00000000-0000-4000-8000-000000000001";
  const connectorPid = 1999999999;
  const ticks = "12345";
  const macBoot = "00000000-0000-4000-8000-0000000000a1";
  const utcStart = "Wed Dec  2 12:34:56 2026";

  function writeConnectorRecord(runtimeRoot, pid, created) {
    fs.writeFileSync(recordOf(runtimeRoot), JSON.stringify({
      version: 1,
      issuer: null,
      guardian: { pid: 1999999997, startedAtMs: Date.now() },
      connector: { pid, created },
    }));
  }

  function mockLinuxProcess(boot = { id: linuxBoot }) {
    const readFileSync = fs.readFileSync;
    return vi.spyOn(fs, "readFileSync").mockImplementation((file, ...args) => {
      if (file === "/proc/sys/kernel/random/boot_id") {
        if (boot.id === null) throw new Error("boot ID unavailable");
        return `${boot.id}\n`;
      }
      if (file === `/proc/${connectorPid}/stat`) {
        return `${connectorPid} (fixture) S ${"0 ".repeat(18)}${ticks} 0\n`;
      }
      return readFileSync(file, ...args);
    });
  }

  function mockConnectorAlive() {
    vi.useFakeTimers();
    return vi.spyOn(process, "kill").mockImplementation(() => true);
  }

  function mockMacProcess(boot = { id: macBoot }, psAvailable = true) {
    vi.mocked(execFile).mockImplementation((file, _args, options, done) => {
      if (file === "/usr/sbin/sysctl") {
        done(boot.id === null ? new Error("boot ID unavailable") : null, `${boot.id?.toUpperCase() ?? ""}\n`);
        return;
      }
      const zone = options.env?.TZ ?? process.env.TZ;
      const startedAt = zone === "UTC" ? utcStart : zone === "Pacific/Honolulu"
        ? "Wed Dec  2 02:34:56 2026"
        : "Wed Dec  2 07:34:56 2026";
      done(psAvailable ? null : new Error("creation time unavailable"), `${startedAt}\n`);
    });
  }

  async function captureMacRecord(runtimeRoot) {
    const manager = tunnel(runtimeRoot, {
      platform: "darwin",
      spawnProcess: vi.fn(() => reportingChild(4242, [`connector ${connectorPid}\n`])),
    });
    await manager.start(access);
    return JSON.parse(fs.readFileSync(recordOf(runtimeRoot), "utf8")).connector;
  }

  it("on Linux a connector from another boot is gone even when PID and start ticks match", async () => {
    const runtimeRoot = path.join(temporaryDirectory(), "runtime");
    const boot = { id: linuxBoot };
    const readFile = mockLinuxProcess(boot);
    const kill = mockConnectorAlive();
    const first = tunnel(runtimeRoot, {
      platform: "linux",
      spawnProcess: vi.fn(() => reportingChild(4242, [`connector ${connectorPid}\n`])),
    });
    await first.start(access);
    const record = JSON.parse(fs.readFileSync(recordOf(runtimeRoot), "utf8"));
    boot.id = "00000000-0000-4000-8000-000000000002";
    kill.mockClear();
    readFile.mockClear();
    const next = tunnel(runtimeRoot, { platform: "linux", spawnProcess: vi.fn(() => fakeChild(4343)) });
    const stopped = await next.stop();

    expect(kill).not.toHaveBeenCalledWith(connectorPid, "SIGKILL");
    expect(stopped.status).toBe("stopped");
    expect(fs.existsSync(recordOf(runtimeRoot))).toBe(false);
    expect(kill).not.toHaveBeenCalled();
    expect(readFile).not.toHaveBeenCalledWith(`/proc/${connectorPid}/stat`, "utf8");
    expect(record.connector).toEqual({ pid: connectorPid, created: `${linuxBoot}:${ticks}` });
  });

  it.each([
    ["legacy ticks", ticks, linuxBoot],
    ["an unavailable boot ID", `${linuxBoot}:${ticks}`, null],
  ])("on Linux never ends a live PID with %s", async (_label, created, bootId) => {
    const runtimeRoot = path.join(temporaryDirectory(), "runtime");
    writeConnectorRecord(runtimeRoot, connectorPid, created);
    mockLinuxProcess({ id: bootId });
    const kill = mockConnectorAlive();
    const spawnProcess = vi.fn(() => fakeChild(4343));
    const manager = tunnel(runtimeRoot, { platform: "linux", spawnProcess, exitProofLimitMs: 0 });

    expect(await manager.start(access)).toMatchObject({ status: "stopping", restartRequired: true });
    expect(kill).not.toHaveBeenCalled();
    expect(spawnProcess).not.toHaveBeenCalled();
  });

  it("on macOS a timezone change still identifies the same connector as ours", async () => {
    const runtimeRoot = path.join(temporaryDirectory(), "runtime");
    mockMacProcess();
    const kill = mockConnectorAlive();
    vi.stubEnv("TZ", "Pacific/Honolulu");
    const record = await captureMacRecord(runtimeRoot);
    vi.stubEnv("TZ", "America/New_York");
    vi.stubEnv("LC_ALL", "fr_FR.UTF-8");
    const next = tunnel(runtimeRoot, { platform: "darwin" });
    await next.stop();

    expect(kill).toHaveBeenCalledWith(connectorPid, "SIGKILL");
    expect(record).toEqual({ pid: connectorPid, created: `${macBoot}:${utcStart}` });
    expect(execFile).toHaveBeenCalledWith("/bin/ps", ["-o", "lstart=", "-p", String(connectorPid)],
      expect.objectContaining({ env: expect.objectContaining({ TZ: "UTC", LC_ALL: "C", PATH: process.env.PATH }) }),
      expect.any(Function));
  });

  it("on macOS a connector from another boot is gone even when PID and start time match", async () => {
    const runtimeRoot = path.join(temporaryDirectory(), "runtime");
    const boot = { id: macBoot };
    mockMacProcess(boot);
    const kill = mockConnectorAlive();
    await captureMacRecord(runtimeRoot);
    boot.id = "00000000-0000-4000-8000-0000000000a2";
    kill.mockClear();
    vi.mocked(execFile).mockClear();
    const next = tunnel(runtimeRoot, { platform: "darwin" });
    const stopped = await next.stop();

    expect(kill).not.toHaveBeenCalledWith(connectorPid, "SIGKILL");
    expect(stopped.status).toBe("stopped");
    expect(fs.existsSync(recordOf(runtimeRoot))).toBe(false);
    expect(kill).not.toHaveBeenCalled();
    expect(execFile).toHaveBeenCalledExactlyOnceWith("/usr/sbin/sysctl", ["-n", "kern.bootsessionuuid"],
      expect.any(Object), expect.any(Function));
  });

  it.each([
    ["a legacy start time", utcStart, macBoot, true],
    ["an unavailable boot ID", `${macBoot}:${utcStart}`, null, true],
    ["an unavailable start time", `${macBoot}:${utcStart}`, macBoot, false],
  ])("on macOS never ends a live PID with %s", async (_label, created, bootId, psAvailable) => {
    const runtimeRoot = path.join(temporaryDirectory(), "runtime");
    vi.stubEnv("TZ", "UTC");
    mockMacProcess({ id: bootId }, psAvailable);
    const kill = mockConnectorAlive();
    const spawnProcess = vi.fn(() => fakeChild(4343));
    writeConnectorRecord(runtimeRoot, connectorPid, created);
    const manager = tunnel(runtimeRoot, { platform: "darwin", spawnProcess, exitProofLimitMs: 0 });

    expect(kill).not.toHaveBeenCalledWith(connectorPid, "SIGKILL");
    expect(await manager.start(access)).toMatchObject({ status: "stopping", restartRequired: true });
    expect(kill).not.toHaveBeenCalledWith(connectorPid, "SIGKILL");
    if (created === utcStart || bootId === null) expect(kill).not.toHaveBeenCalled();
    expect(spawnProcess).not.toHaveBeenCalled();
  });

  it("records the guardian, its connector and the issuer beside the runtime folder, never a secret, and removes it once the exit is proven", async () => {
    const runtimeRoot = path.join(temporaryDirectory(), "runtime");
    const child = reportingChild(4242, ["connector 1999999999\n"]);
    const manager = tunnel(runtimeRoot, { spawnProcess: vi.fn(() => child), processCreatedAt: async () => "C1" });
    await manager.start(access);
    await vi.waitFor(() => expect(JSON.parse(fs.readFileSync(recordOf(runtimeRoot), "utf8"))).toMatchObject({
      version: 1,
      issuer: "https://cp.example.test",
      guardian: { pid: 4242 },
      connector: { pid: 1999999999, created: "C1" },
    }));
    expect(fs.readFileSync(recordOf(runtimeRoot), "utf8")).not.toContain(TOKEN);
    await expect(manager.stop()).resolves.toMatchObject({ status: "stopped" });
    expect(fs.existsSync(recordOf(runtimeRoot))).toBe(false);
  });

  it("a fresh launch ends the previous launch's own connector, matched by PID and creation time, before it starts one", async () => {
    const runtimeRoot = path.join(temporaryDirectory(), "runtime");
    const orphan = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
    await new Promise((resolve) => orphan.once("spawn", resolve));
    const orphanExit = new Promise((resolve) => orphan.once("exit", resolve));
    mockLinuxProcess();
    const created = `${linuxBoot}:12345`;
    writeConnectorRecord(runtimeRoot, orphan.pid, created);
    const spawnProcess = vi.fn(() => fakeChild(4343));
    const manager = tunnel(runtimeRoot, {
      spawnProcess,
      platform: "linux",
      processCreatedAt: async (pid) => (pid === orphan.pid ? created : null),
    });
    const started = manager.start(access);
    await orphanExit;
    await expect(started).resolves.toBeDefined();
    await vi.waitFor(() => expect(manager.getStatus().status).toBe("ready"), { timeout: 5_000 });
    expect(spawnProcess).toHaveBeenCalledOnce();
  }, 10_000);

  it("never ends a process whose PID matches but whose creation time does not", async () => {
    const runtimeRoot = path.join(temporaryDirectory(), "runtime");
    const other = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
    await new Promise((resolve) => other.once("spawn", resolve));
    try {
      mockLinuxProcess();
      writeConnectorRecord(runtimeRoot, other.pid, `${linuxBoot}:12344`);
      const manager = tunnel(runtimeRoot, {
        spawnProcess: vi.fn(() => fakeChild(4343)),
        platform: "linux",
        processCreatedAt: async () => `${linuxBoot}:${ticks}`,
      });
      await expect(manager.start(access)).resolves.toMatchObject({ status: "ready" });
      expect(other.exitCode).toBeNull();
      expect(other.signalCode).toBeNull();
    } finally {
      other.kill("SIGKILL");
    }
  });

  it.each([
    ["corrupt", "{not json"],
    ["an older format", JSON.stringify({ guardian: 4242 })],
  ])("a %s record starts nothing and, after the bound, asks for a restart and is dropped", async (_label, text) => {
    const runtimeRoot = path.join(temporaryDirectory(), "runtime");
    fs.mkdirSync(path.dirname(runtimeRoot), { recursive: true });
    fs.writeFileSync(recordOf(runtimeRoot), text);
    const spawnProcess = vi.fn(() => fakeChild(4343));
    const manager = tunnel(runtimeRoot, { spawnProcess, exitProofLimitMs: 300 });
    await expect(manager.start(access)).resolves.toMatchObject({ status: "stopping" });
    await vi.waitFor(() => expect(manager.getStatus()).toMatchObject({
      status: "stopping",
      restartRequired: true,
      error: "Restart Murage to finish turning off phone access.",
    }), { timeout: 5_000 });
    expect(fs.existsSync(recordOf(runtimeRoot))).toBe(false);
    expect(spawnProcess).not.toHaveBeenCalled();
  }, 10_000);
});
