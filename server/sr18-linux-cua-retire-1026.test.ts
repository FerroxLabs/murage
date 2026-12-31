// SR18 (DESIGN CUARETIRE-1026, MAIN-RULING n4:22494), Linux leg. Owners: build + witnesses = q1026-fix-unstick4; the
// broker and gate (server/host-computer-broker.ts, server/host-computer-gate.ts) and the messages module are unchanged.
// Real path, both halves in one process: the harness's broker built by createHostComputerBroker (as server/index.ts
// builds it) dispatches through the REAL MCP transport to a real spawned stand-in proxy; its posts go through main's
// routeHarnessMessage (electron/main.mjs calls it for every server message) into the REAL Linux runtime
// (electron/cua-linux-runtime.cjs, the runtime electron/cua.mjs builds), whose posts go back through handleHostMessage
// (the harness's one handler). Only the daemon child, the driver inspection and the socket probe are injected.
// Counted unit: tools/call requests a stand-in RECEIVES while an earlier action has no reply and the daemon lives: 0.
import { stoppedDriver } from "./testing/stopped-driver.ts";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createHostComputerBroker, createHostGateState, handleHostMessage } from "./host-computer-gate.ts";
import { decodeLinuxDescriptor } from "./local-computer.ts";

const require = createRequire(import.meta.url);
const { createCuaConnectionStore } = require("../electron/cua-connection.cjs");
const { validateDriverCandidate } = require("../electron/cua-linux.cjs");
const { createLinuxCuaPreferenceStore, createLinuxCuaRuntime } = require("../electron/cua-linux-runtime.cjs");
const { routeHarnessMessage } = require("../electron/cua-windows-runtime.cjs");

const G1 = "0123456789ab";
const G2 = "ba9876543210";
const dirs: string[] = [];
const pidFiles: string[] = [];
afterEach(() => {
  // a silent stand-in ignores SIGTERM and is never answered: end the ones this file started, by exact pid
  for (const file of pidFiles.splice(0)) {
    let pids: number[] = [];
    try { pids = fs.readFileSync(file, "utf8").split("\n").filter(Boolean).map(Number); } catch { /* none started */ }
    for (const pid of pids) { try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ } }
  }
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});
const tempDir = () => { const dir = fs.mkdtempSync(path.join(process.platform === "win32" ? os.tmpdir() : fs.realpathSync("/tmp"), "murage-sr18-")); dirs.push(dir); return dir; };

type Log = Array<{ type: string; withdrawn?: string; retired?: string; cause?: string; generation?: string }>;

/** A daemon child the runtime owns. `exitOn` says which of main's stop steps ends it: stdin close, SIGTERM, SIGKILL, never. */
function daemonChild(pid: number, log: Log, exitOn: "stdin" | "SIGTERM" | "SIGKILL" | "never" = "stdin") {
  const child = new EventEmitter() as EventEmitter & Record<string, unknown>;
  Object.assign(child, { pid, exitCode: null, signalCode: null, stderr: new EventEmitter() });
  const exit = (code: number | null, signal: string | null) => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    child.exitCode = code; child.signalCode = signal;
    log.push({ type: "exit", generation: String(pid) });
    child.emit("exit", code, signal);
  };
  child.stdin = { end: vi.fn(() => { if (exitOn === "stdin") queueMicrotask(() => exit(0, null)); }) };
  child.kill = vi.fn((signal: string) => {
    if (exitOn === signal || (exitOn === "SIGTERM" && signal === "SIGKILL")) queueMicrotask(() => exit(null, signal));
    return true;
  });
  child.die = () => exit(1, null);
  return child;
}

/** A stand-in MCP proxy (the process the broker spawns): `exit` dies on tools/call, `silent` never answers, `answer` answers. */
function proxy(dir: string, mode: "exit" | "silent" | "answer", generation: string, calls: string) {
  const script = path.join(dir, `proxy-${mode}-${generation}.mjs`);
  fs.writeFileSync(script, `import { createInterface } from "node:readline";
import { appendFileSync } from "node:fs";
appendFileSync(${JSON.stringify(calls + ".pids")}, process.pid + "\\n");
const say = (message) => process.stdout.write(JSON.stringify(message) + "\\n");
process.on("SIGTERM", () => {});
createInterface({ input: process.stdin }).on("line", (line) => {
  const message = JSON.parse(line);
  if (message.method === "initialize") return say({ jsonrpc: "2.0", id: message.id, result: { protocolVersion: "2024-11-05", capabilities: {} } });
  if (message.method !== "tools/call") return;
  appendFileSync(${JSON.stringify(calls)}, ${JSON.stringify(generation)} + "\\n");
  if (${JSON.stringify(mode)} === "exit") process.exit(3);
  if (${JSON.stringify(mode)} === "answer") say({ jsonrpc: "2.0", id: message.id, result: { content: [{ type: "text", text: "clicked" }] } });
});
setInterval(() => {}, 1000);
`);
  return { command: process.execPath, args: [script], env: {}, platform: "linux" as const, generation };
}

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

function rig({ exitOn = ["stdin", "stdin"] as Array<"stdin" | "SIGTERM" | "SIGKILL" | "never">, session = "x11" as "x11" | "wayland", ownIdentifier = false } = {}, port?: ReturnType<typeof stoppedDriver>["port"]) {
  const userData = tempDir();
  const runtimeRoot = path.join(userData, "session");
  fs.mkdirSync(runtimeRoot, { mode: 0o700 });
  fs.mkdirSync(path.join(userData, "driver"), { mode: 0o700 });
  const binary = path.join(userData, "driver", "cua-driver");
  fs.writeFileSync(binary, "#!/bin/sh\nexit 0\n", { mode: 0o700 });
  const calls = path.join(userData, "calls.log");
  fs.writeFileSync(calls, "");
  const log: Log = [];
  const children = exitOn.map((mode, index) => daemonChild(5000 + index, log, mode));
  const spawned: unknown[] = [];
  const spawnProcess = vi.fn(() => { const child = children[spawned.length]!; spawned.push(child); log.push({ type: "spawn", generation: String(child.pid) }); return child; });
  let healthLost = false;
  let probeFails = false;
  let probeHeld: Promise<void> | null = null;
  const generations = [G1, G2];
  const state = createHostGateState();
  // eslint-disable-next-line prefer-const
  let runtime: ReturnType<typeof createLinuxCuaRuntime>;
  // harness -> main: the broker's post reaches the runtime through main's one router (main.mjs:2866 -> cua.mjs)
  const broker = createHostComputerBroker((message: object) => {
    log.push({ ...(message as { type: string }) });
    routeHarnessMessage(message, { isCurrent: true, wire: null, deliver: (routed: object) => runtime.onHarnessMessage?.(routed) });
  });
  runtime = createLinuxCuaRuntime({
    getUserData: () => userData,
    connectionStore: createCuaConnectionStore({ getUserData: () => userData }),
    preferenceStore: createLinuxCuaPreferenceStore({ getUserData: () => userData }),
    platform: "linux",
    env: { HOME: userData, PATH: "/usr/bin", DISPLAY: ":0", XDG_SESSION_TYPE: "x11", XDG_RUNTIME_DIR: runtimeRoot },
    inspect: async () => ({
      status: "ready", path: binary, fileIdentity: validateDriverCandidate(binary).fileIdentity, source: "environment",
      driverVersion: "0.84.1", manifestSchema: "1", mcp: { command: binary, args: ["mcp"] }, doctor: { ok: true, probes: [], warnings: [] }, session,
    }),
    spawnProcess,
    probe: async (_socket: string, { childPid }: { childPid: number }) => (await probeHeld, probeFails) ? Promise.reject(Object.assign(new Error("Cua Driver could not start."), { code: "daemon-start-failed" })) : ({
      metadata: { driver_version: "0.84.1", contract_version: "0.9.0", tools_list_schema_version: "1", capability_version: "1", mcp_protocol_version: "2025-06-18", pid: childPid, embedded: true, host_bundle_id: "com.murage.app" },
      tools: ["click", "get_window_state", "list_apps", "type_text"],
    }),
    healthCheckIntervalMs: session === "wayland" ? 20 : 0,
    healthProbe: async () => { if (healthLost) throw Object.assign(new Error("The GNOME Wayland control backend is no longer available."), { code: "wayland-health-lost" }); return {}; },
    ...(ownIdentifier ? {} : { identifier: () => generations.shift() }),
    processId: process.pid,
    // main -> harness: the runtime's posts reach the harness's one handler
    port: port ?? { postMessage: (message: { type: string }) => { log.push({ ...message }); handleHostMessage(message, broker, state); } },
  });
  pidFiles.push(`${calls}.pids`);
  const received = () => fs.readFileSync(calls, "utf8").split("\n").filter(Boolean);
  const mainPosts = () => log.filter(entry => entry.type === "murage:cua-generation" || entry.type === "exit").map(entry =>
    entry.type === "exit" ? `exit:${entry.generation}` : entry.withdrawn ? `withdrawn:${entry.withdrawn}:${entry.cause}` : `retired:${entry.retired}`);
  // mainPosts plus every daemon spawn, in the order they happened: the never-side-by-side record
  const order = () => log.filter(entry => ["murage:cua-generation", "exit", "spawn"].includes(entry.type)).map(entry =>
    entry.type === "spawn" ? `spawn:${entry.generation}` : entry.type === "exit" ? `exit:${entry.generation}` : entry.withdrawn ? `withdrawn:${entry.withdrawn}:${entry.cause}` : `retired:${entry.retired}`);
  const loseHealth = () => { healthLost = true; };
  const failProbe = (fails: boolean) => { probeFails = fails; };
  /** the next handshakes wait until the returned release() is called */
  const holdProbe = () => { let release = () => {}; probeHeld = new Promise<void>(resolve => { release = resolve; }); return () => { probeHeld = null; release(); }; };
  /** waits up to `ms` for the runtime to reach `until`, never failing itself, so the row's own assertion is the one that decides */
  const settle = async (until: (connection: { status?: string; generation?: string; reasonCode?: string }) => boolean, ms: number) => {
    const end = Date.now() + ms;
    while (Date.now() < end && !until(runtime.getConnection())) await sleep(25);
  };
  return { runtime, broker, state, log, children, spawnProcess, userData, calls, received, mainPosts, order, settle, loseHealth, failProbe, holdProbe, proxyDir: userData };
}

describe("SR18 Linux: a stuck computer claim comes back on its own once the daemon's exit is confirmed", () => {
  it.each([false, true])("Stop names the active X11 generation once, kept connection %s", async kept => {
    const r = rig();
    const connection = decodeLinuxDescriptor(await r.runtime.enable())!;
    const stop = new AbortController();
    const spec = { ...proxy(r.proxyDir, "silent", G1, r.calls), env: connection.env };
    const call = r.broker.dispatch(spec, "tools/call", { name: "drag" }, () => true, stop.signal,
      kept ? { key: "turn", owner: "thread" } : undefined);
    await vi.waitFor(() => expect(r.received()).toEqual([G1]));
    stop.abort();
    await expect(call).rejects.toMatchObject({ code: "cancelled", sent: true });
    (r.children[0]!.die as () => void)();
    expect(r.log.filter(entry => entry.type === "murage:cua-release").map(entry => entry.generation)).toEqual([G1]);
  });

  it.each(["retry", "disable", "shutdown", "Wayland loss"])("driver release after Stop holds Linux %s before closing daemon stdin", async cause => {
    vi.useFakeTimers();
    try {
      const driver = stoppedDriver();
      const r = rig({ session: cause === "Wayland loss" ? "wayland" : "x11" }, driver.port);
      await r.runtime.enable();
      await driver.stop(G1);
      const stopping = cause === "Wayland loss" ? r.loseHealth() : r.runtime[cause]();
      await vi.advanceTimersByTimeAsync(109);
      expect(r.order()).toEqual(["spawn:5000"]);
      await vi.advanceTimersByTimeAsync(1);
      expect(r.order()).toContain("exit:5000");
      await stopping;
      await driver.broker.drain();
    } finally { vi.useRealTimers(); }
  });

  it("W2: the proxy dies mid-action, the daemon lives: claim kept (0 calls received) until the daemon exits; withdrawn -> exit -> retired; the next action runs on G+1", async () => {
    const r = rig();
    await expect(r.runtime.enable()).resolves.toMatchObject({ status: "ready", generation: G1 });
    // driver-lost, or driver-exited when main's confirmed exit (retired:G) answers the waiting call first
    await expect(r.broker.dispatch(proxy(r.proxyDir, "exit", G1, r.calls), "tools/call", { name: "click" }, () => true)).rejects.toMatchObject({ code: expect.stringMatching(/^driver-(lost|exited)$/) });
    expect(r.log.filter(entry => entry.type === "murage:cua-stuck").map(entry => entry.generation)).toEqual([G1]);
    await vi.waitFor(() => expect(r.runtime.getConnection()).toMatchObject({ status: "ready", generation: G2 }), { timeout: 5_000 });
    expect(r.mainPosts()).toEqual([`withdrawn:${G1}:restart`, "exit:5000", `retired:${G1}`]);
    expect(r.spawnProcess).toHaveBeenCalledTimes(2);
    await expect(r.broker.dispatch(proxy(r.proxyDir, "answer", G2, r.calls), "tools/call", { name: "click" }, () => true)).resolves.toEqual({ content: [{ type: "text", text: "clicked" }] });
    expect(r.received()).toEqual([G1, G2]);
    await r.broker.drain();
  }, 20_000);

  it("W2 never-side-by-side: while the G daemon has not exited, a new action is refused and its stand-in receives nothing", async () => {
    const r = rig({ exitOn: ["SIGKILL", "stdin"] });
    await r.runtime.enable();
    await expect(r.broker.dispatch(proxy(r.proxyDir, "exit", G1, r.calls), "tools/call", { name: "click" }, () => true)).rejects.toMatchObject({ code: expect.stringMatching(/^driver-(lost|exited)$/) });
    // asked while the G daemon still waits for its SIGKILL (about 3 s): refused, its stand-in receives nothing
    expect(() => r.broker.dispatch(proxy(r.proxyDir, "answer", G2, r.calls), "tools/call", { name: "click" }, () => true)).toThrow("in progress");
    expect(r.received()).toEqual([G1]);
    await r.settle(connection => connection.status === "ready" && connection.generation === G2, 8_000);
    // G+1 is spawned only after G's exit was seen and retired:G posted: never two daemons side by side
    expect(r.order()).toEqual(["spawn:5000", `withdrawn:${G1}:restart`, "exit:5000", `retired:${G1}`, "spawn:5001"]);
    await r.broker.drain();
  }, 20_000);

  it("W3: the daemon dies mid-action: retired:G is posted from its exit, the action ends, and the claim is free for G+1", async () => {
    const r = rig();
    await r.runtime.enable();
    const call = r.broker.dispatch(proxy(r.proxyDir, "silent", G1, r.calls), "tools/call", { name: "click" }, () => true).then(() => "answered", (error: { code?: string }) => error.code);
    await vi.waitFor(() => expect(r.received()).toEqual([G1]), { timeout: 5_000 });
    (r.children[0]!.die as () => void)();
    expect(r.mainPosts()).toEqual(["exit:5000", `withdrawn:${G1}:restart`, `retired:${G1}`]);
    await expect(call).resolves.toBe("driver-exited");
    await expect(r.runtime.retry()).resolves.toMatchObject({ status: "ready", generation: G2 });
    await expect(r.broker.dispatch(proxy(r.proxyDir, "answer", G2, r.calls), "tools/call", { name: "click" }, () => true)).resolves.toBeTruthy();
  }, 20_000);

  it("W6: a daemon that ignores stdin close and SIGTERM gets SIGKILL on its own handle; retired:G only after its exit", async () => {
    const r = rig({ exitOn: ["SIGKILL", "stdin"] });
    await r.runtime.enable();
    await expect(r.broker.dispatch(proxy(r.proxyDir, "exit", G1, r.calls), "tools/call", { name: "click" }, () => true)).rejects.toMatchObject({ code: expect.stringMatching(/^driver-(lost|exited)$/) });
    await r.settle(connection => connection.status === "ready" && connection.generation === G2, 8_000);
    const signals = (r.children[0]!.kill as ReturnType<typeof vi.fn>).mock.calls.map(call => call[0]);
    expect({ signals, order: r.order() }).toEqual({ signals: ["SIGTERM", "SIGKILL"], order: ["spawn:5000", `withdrawn:${G1}:restart`, "exit:5000", `retired:${G1}`, "spawn:5001"] });
    await r.broker.drain();
  }, 20_000);

  it("W7: the exit is never seen: no retired, no second daemon, driver-stuck; Retry spawns nothing; a late exit retires G and Retry then starts G+1", async () => {
    const r = rig({ exitOn: ["never", "stdin"] });
    await r.runtime.enable();
    await expect(r.broker.dispatch(proxy(r.proxyDir, "exit", G1, r.calls), "tools/call", { name: "click" }, () => true)).rejects.toMatchObject({ code: expect.stringMatching(/^driver-(lost|exited)$/) });
    await vi.waitFor(() => expect(r.runtime.getConnection()).toMatchObject({ status: "error", reasonCode: "driver-stuck" }), { timeout: 8_000 });
    expect(r.runtime.getConnection().message).toBe("Computer control's driver didn't stop when asked. Restart Murage to use Local control again.");
    expect(r.mainPosts()).toEqual([`withdrawn:${G1}:restart`]);
    expect(r.spawnProcess).toHaveBeenCalledTimes(1);
    await expect(r.runtime.retry()).resolves.toMatchObject({ reasonCode: "driver-stuck" });
    expect(r.spawnProcess).toHaveBeenCalledTimes(1);
    expect(() => r.broker.dispatch(proxy(r.proxyDir, "answer", G2, r.calls), "tools/call", { name: "click" }, () => true)).toThrow("in progress");
    (r.children[0]!.die as () => void)();
    expect(r.mainPosts()).toEqual([`withdrawn:${G1}:restart`, "exit:5000", `retired:${G1}`]);
    await expect(r.runtime.retry()).resolves.toMatchObject({ status: "ready", generation: G2 });
    expect(r.received()).toEqual([G1]);
    await r.broker.drain();
  }, 20_000);

  it("W12b: the generation the runtime itself writes on the descriptor is the 12-hex form the server's decoder keeps", async () => {
    const r = rig({ ownIdentifier: true });
    const ready = await r.runtime.enable();
    expect(decodeLinuxDescriptor(ready)).toMatchObject({ generation: expect.stringMatching(/^[0-9a-f]{12}$/) });
    expect(decodeLinuxDescriptor(ready)?.generation).toBe(ready.generation);
  });

  it("W10 CONTROL: stuck naming an old or unknown generation stops nothing and posts nothing", async () => {
    const r = rig();
    await r.runtime.enable();
    expect(r.runtime.onHarnessMessage?.({ type: "murage:cua-stuck", generation: "aaaaaaaaaaaa" }) ?? true).toBe(true);
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(r.runtime.getConnection()).toMatchObject({ status: "ready", generation: G1 });
    expect(r.mainPosts()).toEqual([]);
    expect(r.spawnProcess).toHaveBeenCalledTimes(1);
  });

  it("W13: Disable while a claim is stuck: withdrawn(disable) -> exit -> retired; Enable then runs the next action on G+1", async () => {
    const r = rig();
    await r.runtime.enable();
    const call = r.broker.dispatch(proxy(r.proxyDir, "silent", G1, r.calls), "tools/call", { name: "click" }, () => true).then(() => "answered", (error: { code?: string }) => error.code);
    await vi.waitFor(() => expect(r.received()).toEqual([G1]), { timeout: 5_000 });
    await r.runtime.disable();
    expect(r.mainPosts()).toEqual([`withdrawn:${G1}:disable`, "exit:5000", `retired:${G1}`]);
    await expect(call).resolves.toBe("driver-exited");
    await expect(r.runtime.enable()).resolves.toMatchObject({ status: "ready", generation: G2 });
    await expect(r.broker.dispatch(proxy(r.proxyDir, "answer", G2, r.calls), "tools/call", { name: "click" }, () => true)).resolves.toBeTruthy();
  }, 20_000);

  it("W11: quit while the stuck daemon is still stopping: no daemon is started after quit began", async () => {
    const r = rig({ exitOn: ["SIGKILL", "stdin"] });
    await r.runtime.enable();
    await expect(r.broker.dispatch(proxy(r.proxyDir, "exit", G1, r.calls), "tools/call", { name: "click" }, () => true)).rejects.toMatchObject({ code: expect.stringMatching(/^driver-(lost|exited)$/) });
    await r.runtime.shutdown();
    // quit returns only once the stop already in flight has seen G's exit
    expect(r.order()).toEqual(["spawn:5000", `withdrawn:${G1}:restart`, "exit:5000", `retired:${G1}`]);
    await sleep(4_000);
    // the stop the stuck message began still ends G (exit then retired:G), nothing is spawned once quit began, and the
    // Retry that stop belonged to does not write over the quit
    expect({ order: r.order(), reasonCode: r.runtime.getConnection().reasonCode }).toEqual({ order: ["spawn:5000", `withdrawn:${G1}:restart`, "exit:5000", `retired:${G1}`], reasonCode: "app-stopped" });
    await r.broker.drain();
  }, 20_000);

  it("W11b: Retry pressed while a start's handshake is pending, then Quit: that Retry writes nothing over the quit and spawns nothing", async () => {
    const r = rig({ exitOn: ["stdin", "stdin"] });
    const release = r.holdProbe();
    const enabling = r.runtime.enable();
    await vi.waitFor(() => expect(r.spawnProcess).toHaveBeenCalledTimes(1), { timeout: 2_000 });
    const retried = r.runtime.retry(); // waits on the pending start
    await r.runtime.shutdown();
    release();
    await Promise.all([enabling, retried]);
    await sleep(100);
    expect({ reasonCode: r.runtime.getConnection().reasonCode, order: r.order() }).toEqual({ reasonCode: "app-stopped", order: ["spawn:5000", `withdrawn:${G1}:quit`, "exit:5000", `retired:${G1}`] });
  }, 20_000);

  it("W7b: Retry pressed again while the first stop still waits for the daemon's exit spawns nothing beside it", async () => {
    const r = rig({ exitOn: ["never", "stdin"] });
    await r.runtime.enable();
    const first = r.runtime.retry(); // stdin close, SIGTERM and SIGKILL take about 3.5 s, and this daemon never exits
    await sleep(50);
    const second = r.runtime.retry(); // pressed again inside that wait
    await sleep(100);
    expect(r.order()).toEqual(["spawn:5000", `withdrawn:${G1}:restart`]);
    await expect(Promise.all([first, second])).resolves.toMatchObject([{ reasonCode: "driver-stuck" }, { reasonCode: "driver-stuck" }]);
    expect(r.spawnProcess).toHaveBeenCalledTimes(1);
    (r.children[0]!.die as () => void)();
    await expect(r.runtime.retry()).resolves.toMatchObject({ status: "ready", generation: G2 });
    expect(r.order()).toEqual(["spawn:5000", `withdrawn:${G1}:restart`, "exit:5000", `retired:${G1}`, "spawn:5001"]);
  }, 20_000);

  it("W7c: Wayland health lost, then Enable pressed while that stop still waits: nothing is spawned beside the old daemon", async () => {
    const r = rig({ exitOn: ["never", "stdin"], session: "wayland" });
    await expect(r.runtime.enable()).resolves.toMatchObject({ status: "ready", generation: G1 });
    r.loseHealth();
    await vi.waitFor(() => expect(r.runtime.getConnection()).toMatchObject({ reasonCode: "wayland-health-lost" }), { timeout: 2_000 });
    const pressed = r.runtime.enable(); // Enable reaches start() directly, without a stop of its own to wait in
    await sleep(100);
    expect(r.order()).toEqual(["spawn:5000", `withdrawn:${G1}:restart`]);
    await expect(pressed).resolves.toMatchObject({ reasonCode: "driver-stuck" });
    expect(r.spawnProcess).toHaveBeenCalledTimes(1);
  }, 20_000);

  it("W7d: the daemon's startup handshake fails and its exit is never seen: driver-stuck, and Retry spawns nothing beside it", async () => {
    const r = rig({ exitOn: ["never", "stdin"] });
    r.failProbe(true);
    const enabled = await r.runtime.enable(); // stdin close, SIGTERM and SIGKILL take about 3.5 s
    const retried = await r.runtime.retry();
    expect({ enabled: enabled.reasonCode, retried: retried.reasonCode, order: r.order() }).toEqual({ enabled: "driver-stuck", retried: "driver-stuck", order: ["spawn:5000"] });
    r.failProbe(false);
    (r.children[0]!.die as () => void)();
    await expect(r.runtime.retry()).resolves.toMatchObject({ status: "ready", generation: G2 });
    expect(r.spawnProcess).toHaveBeenCalledTimes(2);
  }, 20_000);

  it("W7e: Quit while a failed handshake is still stopping its daemon returns only after that daemon's exit", async () => {
    const r = rig({ exitOn: ["SIGKILL", "stdin"] });
    r.failProbe(true);
    const enabling = r.runtime.enable(); // the failed handshake's stop needs SIGKILL, about 3 s
    await sleep(100);
    await r.runtime.shutdown();
    expect(r.order()).toEqual(["spawn:5000", "exit:5000", `retired:${G1}`]);
    await enabling;
    expect(r.spawnProcess).toHaveBeenCalledTimes(1);
  }, 20_000);

  it("only a restart Murage started is waited for: a daemon that dies on its own is not, and Disable leaves no wait", async () => {
    const r = rig();
    await r.runtime.enable();
    (r.children[0]!.die as () => void)();
    expect([r.state.withdrawnCause(G1), r.state.restart]).toEqual(["restart", undefined]);
    await r.runtime.disable();
    expect(r.state.restart).toBeUndefined();
  }, 20_000);

  it("a restart is announced from the stop until it has ended, ready or not", async () => {
    const r = rig();
    await r.runtime.enable();
    const retried = r.runtime.retry();
    expect(r.state.restart).toBe(G1);
    r.failProbe(true);
    await expect(retried).resolves.toMatchObject({ status: "error" });
    expect(r.state.restart).toBeUndefined();
  }, 20_000);
});
