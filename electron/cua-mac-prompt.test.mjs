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
  systemPreferences: { isTrustedAccessibilityClient: (prompt) => { g.__cp.calls.push(`ax:${prompt}`); return false; } },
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
  g.__cp = { home: dir, handlers: new Map(), requests: 0, calls: [], statusFile, grantOnRequest: { accessibility: true, screenRecording: true } };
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

  // q1024-bumpcua guards (cua-driver 0.69.2): the payloads `permissions status --json` prints in 0.69.2. The unknown
  // one is the real (Linux build) binary's output with no daemon; on macOS only the reason wording differs. The granted one is the check_permissions
  // structuredContent (platform-macos/src/tools/check_permissions.rs) plus the daemon_running the CLI adds.
  it("0.69.2 'status unknown' (no daemon, no CuaDriver.app) keeps the launch prompt-free and permissions-required", async () => {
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

  it("0.69.2 granted status payload starts the embedded host without any request", async () => {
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

  it("a no-grant re-read in flight does not swallow the owner's grant click", async () => {
    await cua.startCua();
    const reread = g.__cp.handlers.get("cua:linux-retry")({}, { grant: false });
    const clicked = await g.__cp.handlers.get("cua:linux-retry")({});
    await reread;
    expect(g.__cp.requests).toBe(1);
    expect(clicked).toMatchObject({ enabled: true, status: "ready" });
  });
});
