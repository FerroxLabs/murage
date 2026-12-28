import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// MAC LAUNCH PROMPT: a packaged macOS launch must not ask for Accessibility /
// Screen Recording. Only the owner's enable (cua:linux-enable / retry) or a
// turn that needs computer use may reach sdk.requestMacOSPermissions. The SDK is
// the staged cua-sdk.mjs (packaged path) and the driver is a real executable
// answering `permissions status --json`; startCua/registerCuaIpc are the
// production entry points.
const g = globalThis;
vi.mock("electron", () => ({
  app: { getPath: () => g.__cp.home, isPackaged: true },
  ipcMain: { handle: (name, fn) => g.__cp.handlers.set(name, fn) },
  // The two macOS asks Murage makes itself (q1025-macperm), logged in call order.
  // own: Murage's own TCC grants as macOS reports them to Murage itself (B17); nothing granted unless a test says so.
  systemPreferences: {
    isTrustedAccessibilityClient: (prompt) => { g.__cp.calls.push(`ax:${prompt}`); return g.__cp.own.accessibility; },
    getMediaAccessStatus: (type) => (type === "screen" && g.__cp.own.screen ? "granted" : "denied"),
  },
  desktopCapturer: { getSources: async (options) => { g.__cp.calls.push(`capture:${options.types.join()}`); return []; } },
}));
vi.mock("node:os", async (orig) => ({ ...(await orig()), release: () => "23.0.0" }));

const platform = Object.getOwnPropertyDescriptor(process, "platform");
let cua;

beforeEach(async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "murage-cua-prompt-"));
  const res = path.join(dir, "resources");
  mkdirSync(path.join(res, "cua-sdk"), { recursive: true });
  const statusFile = path.join(dir, "status.json");
  writeFileSync(statusFile, '{"accessibility":false,"screenRecording":false}');
  writeFileSync(path.join(res, "cua-driver"), `#!/bin/sh\ncat "${statusFile}"\n`);
  chmodSync(path.join(res, "cua-driver"), 0o755);
  writeFileSync(
    path.join(res, "cua-sdk", "cua-sdk.mjs"),
    `export const requestMacOSPermissions = () => { globalThis.__cp.requests++; globalThis.__cp.calls.push("sdk"); return globalThis.__cp.grantOnRequest; };
export const hasRequiredMacOSPermissions = (s) => s.accessibility && s.screenRecording;
export class EmbeddedCuaDriverHost { async start() { return { socketPath: "/fixture/sock" }; } async stop() {} uniffiDestroy() {} }`,
  );
  g.__cp = { home: dir, handlers: new Map(), requests: 0, calls: [], own: { accessibility: false, screen: false }, statusFile, grantOnRequest: { accessibility: true, screenRecording: true } };
  Object.defineProperty(process, "resourcesPath", { value: res, configurable: true });
  Object.defineProperty(process, "platform", { ...platform, value: "darwin" });
  vi.resetModules();
  cua = await import("./cua.mjs");
  cua.registerCuaIpc();
});

afterEach(async () => {
  await cua.stopCua().catch(() => {});
  Object.defineProperty(process, "platform", platform);
  delete process.resourcesPath;
  delete g.__cp;
});

const grant = (value) => writeFileSync(g.__cp.statusFile, JSON.stringify(value));

describe.skipIf(process.platform === "win32")("packaged macOS launch never prompts", () => {
  it("a failed embedded launch uses the bundled previous SDK and driver without asking twice", async () => {
    const dir = path.join(process.resourcesPath, "cua-previous");
    mkdirSync(path.join(dir, "cua-sdk"), { recursive: true });
    const binary = path.join(dir, "cua-driver");
    writeFileSync(binary, `#!/bin/sh\ncat "${g.__cp.statusFile}"\n`, { mode: 0o755 });
    grant({ accessibility: true, screenRecording: true });
    const sdk = path.join("cua-sdk", "cua-sdk.mjs");
    writeFileSync(path.join(process.resourcesPath, sdk), `
      export const requestMacOSPermissions = () => { globalThis.__cp.requests++; return {}; };
      export const hasRequiredMacOSPermissions = () => true;
      export class EmbeddedCuaDriverHost {
        async start() { throw new Error("launch failed"); }
        async stop() { globalThis.__cp.stopped = true; }
      }`);
    writeFileSync(path.join(dir, sdk), `export class EmbeddedCuaDriverHost {
      constructor(file) { this.file = file; }
      async start() {
        if (!globalThis.__cp.stopped || this.file !== ${JSON.stringify(binary)}) throw new Error("overlap");
        return { socketPath: "/fixture/previous" };
      }
      async stop() {}
    }`);
    const result = await cua.startCua({ grant: true });
    expect(result).toMatchObject({ mode: "embedded", status: "ready", mcpCommand: binary, socketPath: "/fixture/previous" });
    expect(g.__cp.requests).toBe(1);
    expect(process.env.MURAGE_CUA_SDK_LIBRARY).toBe(path.join(dir, "cua-sdk", "native", "libcua_driver_sdk.dylib"));
  });

  it("a previous tool switches a live bundled Mac generation without prompting", async () => {
    grant({ accessibility: true, screenRecording: true });
    const dir = path.join(process.resourcesPath, "cua-previous");
    mkdirSync(path.join(dir, "cua-sdk"), { recursive: true });
    const binary = path.join(dir, "cua-driver");
    writeFileSync(binary, `#!/bin/sh\ncat "${g.__cp.statusFile}"\n`, { mode: 0o755 });
    writeFileSync(path.join(dir, "cua-sdk", "cua-sdk.mjs"), `export class EmbeddedCuaDriverHost {
      async start() { return { socketPath: "/fixture/previous" }; }
      async stop() {}
    }`);
    const first = await cua.startCua();
    expect(cua.onCuaHarnessMessage({ type: "murage:cua-previous", generation: first.generation })).toBe(true);
    await vi.waitFor(() => expect(g.__cp.handlers.get("cua:connection")()?.mcpCommand).toBe(binary));
    expect(g.__cp.requests).toBe(0);
  });

  it("startup with nothing granted reads status only and reports permissions-required", async () => {
    const connection = await cua.startCua();
    expect(g.__cp.requests).toBe(0);
    expect(connection.mode).toBe("unavailable");
    expect(connection.reasonCode).toBe("permissions-required");
  });

  it("startup with an unreadable status stays prompt-free", async () => {
    writeFileSync(g.__cp.statusFile, "not json");
    const connection = await cua.startCua();
    expect(g.__cp.requests).toBe(0);
    expect(connection.reasonCode).toBe("permissions-required");
  });

  it("already granted starts the embedded host without any request", async () => {
    grant({ accessibility: true, screenRecording: true });
    const connection = await cua.startCua();
    expect(g.__cp.requests).toBe(0);
    expect(g.__cp.calls).toEqual([]);
    expect(connection.mode).toBe("embedded");
    expect(connection.status).toBe("ready");
  });

  it("already granted is read from the driver's snake_case status too", async () => {
    grant({ accessibility: true, screen_recording: true });
    const connection = await cua.startCua();
    expect(g.__cp.requests).toBe(0);
    expect(connection.mode).toBe("embedded");
  });

  // q1024-bumpcua guards (cua-driver 0.73.7): the payloads `permissions status --json` prints in 0.73.7. The unknown
  // one is the real (Linux build) binary's output with no daemon; on macOS only the reason wording differs. The granted one is the check_permissions
  // structuredContent (platform-macos/src/tools/check_permissions.rs) plus the daemon_running the CLI adds.
  it("0.73.7 'status unknown' (no daemon, no CuaDriver.app) keeps the launch prompt-free and permissions-required", async () => {
    grant({
      daemon_running: false,
      next_step: "start it with `cua-driver serve`, then run this again.",
      reason: "Couldn't read Cua Driver's permissions: Cua Driver isn't running.",
      status: "unknown",
    });
    const connection = await cua.startCua();
    expect(g.__cp.requests).toBe(0);
    expect(connection.reasonCode).toBe("permissions-required");
  });

  it("0.73.7 granted status payload starts the embedded host without any request", async () => {
    grant({
      accessibility: true,
      screen_recording: true,
      screen_recording_capturable: true,
      direct_capture_status: null,
      direct_capture_error: null,
      source: { attribution: "host" },
      daemon_running: false,
    });
    const connection = await cua.startCua();
    expect(g.__cp.requests).toBe(0);
    expect(connection.mode).toBe("embedded");
  });

  it("owner turning computer use on asks exactly once and starts the host", async () => {
    await cua.startCua();
    expect(g.__cp.requests).toBe(0);
    const result = await g.__cp.handlers.get("cua:linux-enable")();
    expect(g.__cp.requests).toBe(1);
    expect(result).toMatchObject({ enabled: true, status: "ready" });
    // already running: another enable neither restarts nor asks again
    await g.__cp.handlers.get("cua:linux-enable")();
    expect(g.__cp.requests).toBe(1);
  });

  it("a grant arriving while the launch status read is in flight is not swallowed", async () => {
    const launch = cua.startCua();
    const connection = await cua.startCua({ grant: true });
    // the launch read itself never asked: it ends permissions-required, and only the grant call requested
    expect((await launch).reasonCode).toBe("permissions-required");
    expect(g.__cp.requests).toBe(1);
    expect(connection.mode).toBe("embedded");
  });

  it("Retry is the owner's click and asks once", async () => {
    await cua.startCua();
    await g.__cp.handlers.get("cua:linux-retry")();
    expect(g.__cp.requests).toBe(1);
  });

  it("a denied request surfaces permissions-required to the card", async () => {
    g.__cp.grantOnRequest = { accessibility: false, screenRecording: true };
    const result = await g.__cp.handlers.get("cua:linux-enable")();
    expect(g.__cp.requests).toBe(1);
    expect(result).toMatchObject({ enabled: false, reasonCode: "permissions-required" });
    expect(result.message).toMatch(/Accessibility required/);
  });

  // The engine's first computer-use tool call (server -> main message) is the second trigger.
  it("the engine's first tool call with a permission missing asks exactly once and starts the host", async () => {
    await cua.startCua();
    expect(g.__cp.requests).toBe(0);
    await cua.requestCuaGrantForToolCall?.();
    expect(g.__cp.requests).toBe(1);
    // a later tool call in the same launch never asks again, even if a permission is still missing
    await cua.requestCuaGrantForToolCall?.();
    expect(g.__cp.requests).toBe(1);
  });

  it("a tool call with both permissions granted asks nothing", async () => {
    grant({ accessibility: true, screenRecording: true });
    await cua.startCua();
    await cua.requestCuaGrantForToolCall?.();
    expect(g.__cp.requests).toBe(0);
  });

  it("nothing else asks: launch, status reads, card reads and a granted tool call stay at zero requests", async () => {
    await cua.startCua();
    await g.__cp.handlers.get("cua:permissions")();
    await g.__cp.handlers.get("cua:connection")();
    await g.__cp.handlers.get("cua:linux-status")();
    await cua.startCua();
    expect(g.__cp.requests).toBe(0);
    expect(g.__cp.calls).toEqual([]);
  });

  it("the return from System Settings re-reads without asking (retry grant:false)", async () => {
    await cua.startCua();
    const result = await g.__cp.handlers.get("cua:linux-retry")({}, { grant: false });
    expect(g.__cp.requests).toBe(0);
    expect(result).toMatchObject({ enabled: false, status: "error", reasonCode: "permissions-required" });
    grant({ accessibility: true, screenRecording: true });
    const granted = await g.__cp.handlers.get("cua:linux-retry")({}, { grant: false });
    expect(g.__cp.requests).toBe(0);
    expect(granted).toMatchObject({ enabled: true, status: "ready" });
  });

  it("the server's tool-call message reaches the one asker, from the current server only", async () => {
    await cua.startCua();
    cua.onServerCuaMessage?.({ type: "murage:cua-tool-call" }, false);
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(g.__cp.requests).toBe(0);
    const handled = cua.onServerCuaMessage?.({ type: "murage:cua-tool-call" }, true);
    await vi.waitFor(() => expect(g.__cp.requests).toBe(1));
    expect(handled).toBe(true); expect(cua.onServerCuaMessage?.({ type: "other" }, true)).toBe(false);
  });

  // q1025-macperm: the SDK alone never lists Murage in System Settings (Accessibility is a preflight, and macOS 15
  // refuses its Screen Recording request), so Allow asks macOS itself first, in this order.
  it("Allow raises the Accessibility prompt, then one real screen capture, before the SDK call", async () => {
    await cua.startCua();
    expect(g.__cp.calls).toEqual([]);
    await g.__cp.handlers.get("cua:linux-enable")();
    expect(g.__cp.calls).toEqual(["ax:true", "capture:screen", "sdk"]);
  });

  it("Retry after granting starts the driver although the SDK's in-process screen check stays denied", async () => {
    g.__cp.grantOnRequest = { accessibility: true, screenRecording: false };
    const denied = await g.__cp.handlers.get("cua:linux-enable")();
    expect(denied).toMatchObject({ enabled: false, reasonCode: "permissions-required" });
    grant({ accessibility: true, screenRecording: true });
    const retried = await g.__cp.handlers.get("cua:linux-retry")();
    expect(retried).toMatchObject({ enabled: true, status: "ready" });
  });

  // B17 (MACRUN q1025-browsermodes r12): on a Mac with no /Applications/CuaDriver.app and no driver daemon on the default
  // socket, cua-driver 0.69.2 and 0.73.7 `permissions status --json` print this payload and no booleans
  // (cli.rs run_permissions_status + permission_status_unavailable, unchanged between the two tags). Murage's own grants are
  // what the embedded host inherits, so they decide; the driver's status must not stand in for them.
  const noCuaDriverApp = () => grant({
    daemon_running: false,
    next_step: "install it with `<installer>`.",
    reason: "Cua Driver isn't installed in Applications (/Applications/CuaDriver.app is missing).",
    status: "unknown",
  });

  it("B17 W1: Murage granted, no CuaDriver.app: launch starts the embedded host without asking", async () => {
    noCuaDriverApp();
    g.__cp.own = { accessibility: true, screen: true };
    const connection = await cua.startCua();
    expect(connection.mode).toBe("embedded");
    expect(g.__cp.requests).toBe(0);
    expect(g.__cp.calls).not.toContain("ax:true");
  });

  it("B17 W2: back from System Settings with no CuaDriver.app, the no-ask re-read starts the host", async () => {
    noCuaDriverApp();
    await cua.startCua();
    g.__cp.own = { accessibility: true, screen: true };
    const result = await g.__cp.handlers.get("cua:linux-retry")({}, { grant: false });
    expect(result).toMatchObject({ enabled: true, status: "ready" });
    expect(g.__cp.requests).toBe(0);
  });

  it("B17 W3: CuaDriver.app's own grants (attribution driver-daemon) never start Murage's embedded host", async () => {
    grant({ accessibility: true, screen_recording: true, source: { attribution: "driver-daemon" }, daemon_running: true });
    const connection = await cua.startCua();
    expect(connection.reasonCode).toBe("permissions-required");
    expect(g.__cp.requests).toBe(0);
  });

  it("B17 W4: a tool call after a manual grant in System Settings starts the host without asking", async () => {
    noCuaDriverApp();
    await cua.startCua();
    g.__cp.own = { accessibility: true, screen: true };
    await cua.requestCuaGrantForToolCall();
    expect((await g.__cp.handlers.get("cua:connection")()).mode).toBe("embedded");
    expect(g.__cp.requests).toBe(0);
  });

  it("B17 W5: Allow with no CuaDriver.app: the SDK's screen check denied, Murage's own grants decide", async () => {
    noCuaDriverApp();
    g.__cp.grantOnRequest = { accessibility: true, screenRecording: false };
    g.__cp.own = { accessibility: true, screen: true };
    const result = await g.__cp.handlers.get("cua:linux-enable")();
    expect(result).toMatchObject({ enabled: true, status: "ready" });
    expect(g.__cp.requests).toBe(1);
  });

  // B17 W6: one own grant alone never starts the host (the embedded host needs both; electron/cua.mjs ownMacPermissionGrants).
  it.each([
    ["Accessibility without Screen Recording", { accessibility: true, screen: false }],
    ["Screen Recording without Accessibility", { accessibility: false, screen: true }],
  ])("B17 W6: no CuaDriver.app and Murage holds only %s: launch and the no-ask re-read stay permissions-required", async (_label, own) => {
    noCuaDriverApp();
    g.__cp.own = own;
    const connection = await cua.startCua();
    expect(connection.reasonCode).toBe("permissions-required");
    const reread = await g.__cp.handlers.get("cua:linux-retry")({}, { grant: false });
    expect(reread).toMatchObject({ enabled: false, reasonCode: "permissions-required" });
    expect(g.__cp.requests).toBe(0);
  });

  it("a no-grant re-read in flight does not swallow the owner's grant click", async () => {
    await cua.startCua();
    const reread = g.__cp.handlers.get("cua:linux-retry")({}, { grant: false });
    const clicked = await g.__cp.handlers.get("cua:linux-retry")({});
    await reread;
    expect(g.__cp.requests).toBe(1);
    expect(clicked).toMatchObject({ enabled: true, status: "ready" });
  });
});
