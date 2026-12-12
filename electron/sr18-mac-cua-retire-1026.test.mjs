// SR18 (DESIGN CUARETIRE-1026 (a) Mac generation + (b) Mac, MAIN-RULING n4:22496 and :23157), Mac leg. Owners: build +
// witnesses = q1026-fix-unstick4; the real Mac run (W8) = q1026-macrows through _small/MACRUN-REQ; the broker, the gate
// and the messages module are unchanged.
// Real path, both halves in one process: the REAL electron/cua.mjs on darwin (packaged path: the staged cua-sdk.mjs and
// a real driver executable answering `permissions status`), its harness port wired to the harness's one handler
// (server/host-computer-gate.ts handleHostMessage) over the broker server/index.ts builds; the broker's posts reach
// cua.mjs through main's routeHarnessMessage (electron/main.mjs:2867) and onCuaHarnessMessage. The descriptor is read
// back by the server's real reader (readCuaConnection). Only Electron, the SDK host object and the daemon are stand-ins;
// the daemon is a REAL spawned process, so main's exit confirmation checks a real pid.
// Counted unit: tools/call requests a stand-in RECEIVES while an earlier action has no reply and its daemon lives: 0.
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHostComputerBroker, createHostGateState, handleHostMessage } from "../server/host-computer-gate.ts";
import { decodeLegacyDescriptor, readCuaConnection } from "../server/local-computer.ts";

const require = createRequire(import.meta.url);
const { routeHarnessMessage } = require("./cua-windows-runtime.cjs");

const g = globalThis;
vi.mock("electron", () => ({
  app: { getPath: () => g.__mac.home, isPackaged: true },
  ipcMain: { handle: (name, fn) => g.__mac.handlers.set(name, fn) },
  // the two macOS asks Murage makes itself: a retire must reach neither (P4, grant:false)
  systemPreferences: { isTrustedAccessibilityClient: (prompt) => { g.__mac.prompts.push(`ax:${prompt}`); return true; } },
  desktopCapturer: { getSources: async () => { g.__mac.prompts.push("capture"); return []; } },
}));
vi.mock("node:os", async (orig) => ({ ...(await orig()), release: () => "23.0.0" }));

const platform = Object.getOwnPropertyDescriptor(process, "platform");
// W6c reuses a real pid, so it runs only in its own pid namespace (a test container: pid 2 is not the kernel's kthreadd),
// where no unrelated process can take the pid; a host's shared namespace or a Mac forks too much to land one exact pid.
const ownPidNamespace = () => { try { return fs.readFileSync("/proc/2/comm", "utf8").trim() !== "kthreadd"; } catch { return true; } };
const reusablePids = process.platform === "linux" && fs.existsSync("/proc/sys/kernel/ns_last_pid") && ownPidNamespace();
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const HEX12 = /^[0-9a-f]{12}$/;
let cua;
const extraPids = [];

/** The SDK host stand-in: start() spawns a REAL daemon process; stop() sends SIGTERM and waits for its exit (`term`),
 * or rejects without touching it (`reject`, the W6 Mac row); `zombie` reports a pid that stays visible after any
 * signal (a zombie child of a sleeping parent): an exit Murage cannot confirm. */
function fakeHost(m) {
  let conn;
  let child;
  return {
    async start() {
      if (m.holdStart) await m.holdStart;
      const mode = m.modes[m.started] ?? "term";
      m.started += 1;
      child = spawn(process.execPath, ["-e", `${mode === "term" ? "" : "process.on('SIGTERM',()=>{});"}setInterval(()=>{},1000)`], { stdio: "ignore" });
      const pid = child.pid;
      m.daemons.push(child);
      child.once("exit", () => m.log.push(`exit:${pid}`));
      let reported = pid;
      if (mode === "stranger") {
        const parent = spawn("/bin/sh", ["-c", "sleep 60 >/dev/null 2>&1 & echo $!"], { stdio: ["ignore", "pipe", "ignore"] });
        reported = Number((await new Promise((resolve) => parent.stdout.once("data", resolve))).toString().trim());
        extraPids.push(reported);
        await new Promise((resolve) => parent.once("exit", resolve));
      }
      if (mode === "zombie") {
        const parent = spawn("/bin/sh", ["-c", "sleep 0 & echo $!; exec sleep 60"], { stdio: ["ignore", "pipe", "ignore"] });
        extraPids.push(parent.pid);
        reported = Number((await new Promise((resolve) => parent.stdout.once("data", resolve))).toString().trim());
        await sleep(200);
      }
      conn = { socketPath: path.join(m.home, `sock-${m.started}`), pid: reported, generation: `sdk-${m.started}` };
      return conn;
    },
    // the SDK reports no connection once the daemon is gone (EmbeddedCuaDriverHostLike.connection(): ... | undefined)
    connection() { return child && child.exitCode === null && child.signalCode === null ? conn : undefined; },
    reported() { return conn?.pid; },
    async stop() {
      const mode = m.modes[m.started - 1] ?? "term";
      m.log.push("sdk-stop");
      if (mode === "reject") throw new Error("embedded host stop timed out");
      if (child.exitCode === null && child.signalCode === null) {
        const exited = new Promise((resolve) => child.once("exit", resolve));
        child.kill("SIGTERM");
        await Promise.race([exited, sleep(1500)]);
      }
      conn = undefined;
    },
    uniffiDestroy() {},
  };
}

beforeEach(async () => {
  const home = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "murage-sr18-mac-"));
  const res = path.join(home, "resources");
  fs.mkdirSync(path.join(res, "cua-sdk"), { recursive: true });
  // the driver's status read: both grants present, so a grant:false start never asks macOS
  fs.writeFileSync(path.join(res, "cua-driver"), `#!/bin/sh\necho '{"accessibility":true,"screenRecording":true}'\n`, { mode: 0o755 });
  fs.writeFileSync(path.join(res, "cua-sdk", "cua-sdk.mjs"),
    `export const requestMacOSPermissions = () => { globalThis.__mac.prompts.push("sdk"); return {}; };
export const hasRequiredMacOSPermissions = () => false;
export class EmbeddedCuaDriverHost { constructor() { return globalThis.__mac.host(); } }`);
  fs.writeFileSync(path.join(home, "calls.log"), "");
  const m = { home, handlers: new Map(), prompts: [], log: [], daemons: [], started: 0, modes: [], calls: path.join(home, "calls.log") };
  m.host = () => fakeHost(m);
  g.__mac = m;
  Object.defineProperty(process, "resourcesPath", { value: res, configurable: true });
  Object.defineProperty(process, "platform", { ...platform, value: "darwin" });
  vi.resetModules();
  cua = await import("./cua.mjs");
  cua.registerCuaIpc();
});

afterEach(async () => {
  const m = g.__mac;
  await Promise.race([cua.stopCua().catch(() => {}), sleep(3000)]);
  Object.defineProperty(process, "platform", platform);
  for (const child of m.daemons) { try { child.kill("SIGKILL"); } catch { /* gone */ } }
  for (const pid of extraPids.splice(0)) { try { process.kill(pid, "SIGKILL"); } catch { /* gone */ } }
  for (const file of [`${m.calls}.pids`]) {
    let pids = [];
    try { pids = fs.readFileSync(file, "utf8").split("\n").filter(Boolean).map(Number); } catch { /* none */ }
    for (const pid of pids) { try { process.kill(pid, "SIGKILL"); } catch { /* gone */ } }
  }
  delete process.resourcesPath;
  fs.rmSync(m.home, { recursive: true, force: true });
  delete g.__mac;
});

/** The harness half: the broker server/index.ts builds; its posts go through main's router into the real cua.mjs, and
 * cua.mjs's posts go to the harness's one handler. */
function harness() {
  const m = g.__mac;
  const state = createHostGateState();
  const broker = createHostComputerBroker((message) => {
    m.log.push(message.type === "murage:cua-stuck" ? `stuck:${message.generation}` : message.type);
    routeHarnessMessage(message, { isCurrent: true, wire: null, deliver: (routed) => cua.onCuaHarnessMessage(routed, null) });
  });
  cua.setCuaHarnessPort({ postMessage: (message) => {
    m.log.push(message.withdrawn ? `withdrawn:${message.withdrawn}:${message.cause}` : message.retired ? `retired:${message.retired}` : message.type);
    handleHostMessage(message, broker, state);
  } });
  return broker;
}

/** The spec a turn mounts: the server's real reader over the descriptor main wrote; the stand-in proxy carries its G. */
function mounted(mode) {
  const m = g.__mac;
  const connection = readCuaConnection({ platform: "darwin", userData: m.home, validateLegacyRuntime: () => true });
  const generation = connection?.generation;
  const script = path.join(m.home, `proxy-${mode}-${generation}-${Math.random().toString(16).slice(2)}.mjs`);
  fs.writeFileSync(script, `import { createInterface } from "node:readline";
import { appendFileSync } from "node:fs";
appendFileSync(${JSON.stringify(m.calls + ".pids")}, process.pid + "\\n");
const say = (message) => process.stdout.write(JSON.stringify(message) + "\\n");
process.on("SIGTERM", () => {});
createInterface({ input: process.stdin }).on("line", (line) => {
  const message = JSON.parse(line);
  if (message.method === "initialize") return say({ jsonrpc: "2.0", id: message.id, result: { protocolVersion: "2024-11-05", capabilities: {} } });
  if (message.method !== "tools/call") return;
  appendFileSync(${JSON.stringify(m.calls)}, ${JSON.stringify(String(generation))} + "\\n");
  if (${JSON.stringify(mode)} === "exit") process.exit(3);
  if (${JSON.stringify(mode)} === "answer") say({ jsonrpc: "2.0", id: message.id, result: { content: [{ type: "text", text: "clicked" }] } });
});
setInterval(() => {}, 1000);
`);
  return { command: process.execPath, args: [script], env: {}, platform: "darwin", generation };
}

const descriptor = () => JSON.parse(fs.readFileSync(path.join(g.__mac.home, "cua-connection.json"), "utf8"));
const received = () => fs.readFileSync(g.__mac.calls, "utf8").split("\n").filter(Boolean);
/** a click on whatever is mounted now: "clicked", or the refusal / error code the bot would get */
const clickNow = (broker) => Promise.resolve().then(() => broker.dispatch(mounted("answer"), "tools/call", { name: "click" }, () => true))
  .then((reply) => reply?.content?.[0]?.text, (error) => error?.code ?? error?.message);
/** waits up to `ms` for a ready descriptor other than `generation`, never failing itself (the row's assertion decides) */
async function settleNewReady(generation, ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const d = descriptor();
    if (d.mode === "embedded" && d.generation && d.generation !== generation) return;
    await sleep(25);
  }
}
const lastPid = () => Number(fs.readFileSync("/proc/sys/kernel/ns_last_pid", "utf8"));
/** W6c: a real pid wrap. `cycle <pid>` forks and reaps until the next pid the kernel hands out is <pid> (4 forkers while
 * far from it, then one at a time); exit 3 if it overshot. */
function pidCycler(home) {
  const src = path.join(home, "cycle.c");
  fs.writeFileSync(src, `#include <errno.h>
#include <fcntl.h>
#include <signal.h>
#include <stdlib.h>
#include <sys/wait.h>
#include <unistd.h>
static long last(void) { char b[32]; int f = open("/proc/sys/kernel/ns_last_pid", O_RDONLY); long n = read(f, b, 31); close(f); b[n > 0 ? n : 0] = 0; return atol(b); }
static void burn(int n) { for (int i = 0; i < n; i++) { pid_t p = vfork(); if (p == 0) _exit(0); if (p > 0) waitpid(p, 0, 0); } }
static int taken(long from, long to) { for (long p = from; p < to; p++) if (kill(p, 0) != 0 && errno == ESRCH) return 0; return 1; }
int main(int c, char **v) {
  long want = atol(v[1]), start = last(), margin = 2000;
  int wrapped = want > start;
  for (int w = 0; w < 4; w++) if (fork() == 0) {
    int seen = wrapped;
    for (;;) { long l = last(); if (l < start) seen = 1; if (seen && l >= want - margin) _exit(0); burn(64); }
  }
  while (wait(0) > 0) {}
  for (;;) { long l = last(); if (l >= want) return 3; if (taken(l + 1, want)) return 0; burn(1); }
}
`);
  const bin = path.join(home, "cycle");
  execFileSync("cc", ["-O2", "-o", bin, src]);
  return bin;
}
const mainOrder = () => g.__mac.log.filter((entry) => /^(withdrawn|retired|exit|sdk-stop)/.test(entry));

describe.skipIf(process.platform === "win32")("SR18 Mac: a stuck computer claim comes back on its own once the daemon's exit is confirmed", () => {
  it("W1 Mac: the action's proxy is gone mid-action, the daemon lives: stuck:G restarts the daemon (no macOS ask), withdrawn -> exit -> retired, and the next action runs on G+1", async () => {
    const m = g.__mac;
    await cua.startCua();
    const broker = harness();
    const first = mounted("exit");
    const daemon = m.daemons[0].pid;
    await expect(broker.dispatch(first, "tools/call", { name: "click" }, () => true)).rejects.toMatchObject({ code: expect.stringMatching(/^driver-(lost|exited)$/) });
    await settleNewReady(first.generation, 8_000);
    // the claim taken on G is released only by main's confirmed exit: the next action runs (base: in progress)
    expect(await clickNow(broker)).toBe("clicked");
    const next = descriptor().generation;
    expect({ first: first.generation, next, order: mainOrder() }).toEqual({
      first: expect.stringMatching(HEX12), next: expect.stringMatching(HEX12),
      order: [`withdrawn:${first.generation}:restart`, "sdk-stop", `exit:${daemon}`, `retired:${first.generation}`],
    });
    expect({ prompts: m.prompts, started: m.started, received: received() }).toEqual({ prompts: [], started: 2, received: [first.generation, next] });
    await broker.drain();
  }, 30_000);

  it("W1 Mac Stop: the owner stops a click the daemon never answers; through the 10 s grace a new action is refused and reaches nothing; then stuck:G -> withdrawn -> exit -> retired and the next action runs", async () => {
    const m = g.__mac;
    await cua.startCua();
    const broker = harness();
    const first = mounted("silent");
    const daemon = m.daemons[0].pid;
    const stop = new AbortController();
    const call = broker.dispatch(first, "tools/call", { name: "click" }, () => true, stop.signal).then(() => "answered", (error) => error.code);
    await vi.waitFor(() => expect(received()).toEqual([String(first.generation)]), { timeout: 5_000 });
    stop.abort();
    expect(await call).toBe("cancelled");
    // inside the withdraw grace the claim is held: refused, and its stand-in receives nothing
    expect(await clickNow(broker)).toMatch(/in progress/);
    await settleNewReady(first.generation, 16_000);
    expect(await clickNow(broker)).toBe("clicked");
    expect({ order: mainOrder(), prompts: m.prompts, received: received() }).toEqual({
      order: [`withdrawn:${first.generation}:restart`, "sdk-stop", `exit:${daemon}`, `retired:${first.generation}`], prompts: [], received: [String(first.generation), descriptor().generation],
    });
  }, 40_000);

  it("W1 Mac never-side-by-side: while the G daemon has not exited, a new action is refused and its stand-in receives nothing", async () => {
    const m = g.__mac;
    m.modes = ["reject"]; // stop() rejects and the daemon ignores SIGTERM: main's own SIGKILL is what ends it
    await cua.startCua();
    const broker = harness();
    const first = mounted("silent");
    const call = broker.dispatch(first, "tools/call", { name: "click" }, () => true).then(() => "answered", (error) => error.code);
    await vi.waitFor(() => expect(received()).toEqual([String(first.generation)]), { timeout: 5_000 });
    // asked while G's action has no reply and its daemon lives: refused, its stand-in receives nothing
    expect(await clickNow(broker)).toMatch(/in progress/);
    expect(received()).toEqual([String(first.generation)]);
    await m.handlers.get("cua:linux-retry")(null, { grant: false });
    expect(await clickNow(broker)).toBe("clicked");
    await expect(call).resolves.toBe("driver-exited");
  }, 30_000);

  it("W3 Mac: the daemon dies on its own (the SDK then reports no connection), then the action's proxy is gone: retired:G from its confirmed exit, the next action runs on G+1", async () => {
    const m = g.__mac;
    await cua.startCua();
    const broker = harness();
    const first = mounted("exit");
    const daemon = m.daemons[0];
    const gone = new Promise((resolve) => daemon.once("exit", resolve));
    daemon.kill("SIGKILL");
    await gone;
    await expect(broker.dispatch(first, "tools/call", { name: "click" }, () => true)).rejects.toMatchObject({ code: expect.stringMatching(/^driver-(lost|exited)$/) });
    await settleNewReady(first.generation, 8_000);
    expect(await clickNow(broker)).toBe("clicked");
    expect(mainOrder()).toEqual([`exit:${daemon.pid}`, `withdrawn:${first.generation}:restart`, "sdk-stop", `retired:${first.generation}`]);
    await broker.drain();
  }, 30_000);

  it("W6 Mac: the SDK stop rejects and the daemon ignores SIGTERM: SIGKILL on its exact pid, retired:G only after its exit", async () => {
    const m = g.__mac;
    m.modes = ["reject"];
    await cua.startCua();
    const broker = harness();
    const first = mounted("exit");
    const daemon = m.daemons[0].pid;
    await expect(broker.dispatch(first, "tools/call", { name: "click" }, () => true)).rejects.toMatchObject({ code: expect.stringMatching(/^driver-(lost|exited)$/) });
    await settleNewReady(first.generation, 8_000);
    expect({ signal: m.daemons[0].signalCode, order: mainOrder() }).toEqual({
      signal: "SIGKILL", order: [`withdrawn:${first.generation}:restart`, "sdk-stop", `exit:${daemon}`, `retired:${first.generation}`],
    });
    expect(await clickNow(broker)).toBe("clicked");
    await broker.drain();
  }, 30_000);

  it("W7 Mac: the daemon's pid stays visible after SIGKILL: no retired, no second daemon, driver-stuck on the card; Retry starts nothing", async () => {
    const m = g.__mac;
    m.modes = ["zombie"];
    await cua.startCua();
    const broker = harness();
    const first = mounted("exit");
    await expect(broker.dispatch(first, "tools/call", { name: "click" }, () => true)).rejects.toMatchObject({ code: expect.stringMatching(/^driver-(lost|exited)$/) });
    await vi.waitFor(() => expect(descriptor().reasonCode).toBe("driver-stuck"), { timeout: 8_000 }).catch(() => {});
    // never two daemons side by side: nothing is started while G's exit is unconfirmed
    expect({ started: m.started, retired: m.log.filter((entry) => entry.startsWith("retired")) }).toEqual({ started: 1, retired: [] });
    expect(descriptor()).toMatchObject({ mode: "unavailable", reasonCode: "driver-stuck", reason: "Computer control's driver didn't stop when asked. Restart Murage to use Local control again." });
    await expect(m.handlers.get("cua:linux-retry")(null, { grant: false })).resolves.toMatchObject({ enabled: false, reasonCode: "driver-stuck" });
    expect({ started: m.started, prompts: m.prompts, mounted: readCuaConnection({ platform: "darwin", userData: m.home, validateLegacyRuntime: () => true }) }).toEqual({ started: 1, prompts: [], mounted: null });
  }, 30_000);

  it("W6b Mac: the kept pid now names a live process that is not Murage's child: it is never signalled, nothing is retired or started, driver-stuck", async () => {
    const m = g.__mac;
    m.modes = ["stranger"];
    await cua.startCua();
    const broker = harness();
    const stranger = extraPids[extraPids.length - 1];
    const first = mounted("exit");
    await expect(broker.dispatch(first, "tools/call", { name: "click" }, () => true)).rejects.toMatchObject({ code: expect.stringMatching(/^driver-(lost|exited)$/) });
    await vi.waitFor(() => expect(descriptor().reasonCode).toBe("driver-stuck"), { timeout: 8_000 }).catch(() => {});
    let alive = true;
    try { process.kill(stranger, 0); } catch { alive = false; }
    expect({ alive, started: m.started, reasonCode: descriptor().reasonCode, retired: m.log.filter((entry) => entry.startsWith("retired")) }).toEqual({ alive: true, started: 1, reasonCode: "driver-stuck", retired: [] });
  }, 30_000);

  it.skipIf(!reusablePids)("W6c Mac: the kept pid now names a second live child of Murage with a different start time (the daemon died and its pid was reused): it is never signalled, stays alive, driver-stuck, no retired", async (context) => {
    const m = g.__mac;
    const cycle = pidCycler(m.home);
    // the daemon's pid must be one the kernel hands out again after a wrap (>= 300; margin for the cycler)
    if (lastPid() < 3000) execFileSync(cycle, ["3001"], { timeout: 60_000 });
    m.modes = ["reject"];
    await cua.startCua();
    const broker = harness();
    const first = mounted("exit");
    const daemon = m.daemons[0];
    const kept = daemon.pid;
    // the daemon dies on its own and is reaped; every pid wraps once until the next one handed out is the kept pid
    const exited = new Promise((resolve) => daemon.once("exit", resolve));
    daemon.kill("SIGKILL");
    await exited;
    execFileSync(cycle, [String(kept)], { timeout: 400_000 });
    const sibling = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], { stdio: "ignore" });
    extraPids.push(sibling.pid);
    // another process in this namespace took the pid first: that is no verdict on Murage, so the row does not run
    if (sibling.pid !== kept) context.skip(`pid ${kept} was taken by another process before the sibling`);
    await expect(broker.dispatch(first, "tools/call", { name: "click" }, () => true)).rejects.toMatchObject({ code: expect.stringMatching(/^driver-(lost|exited)$/) });
    await vi.waitFor(() => expect(descriptor().reasonCode).toBe("driver-stuck"), { timeout: 8_000 }).catch(() => {});
    let alive = true;
    try { process.kill(kept, 0); } catch { alive = false; }
    expect({ signal: sibling.signalCode, alive, started: m.started, reasonCode: descriptor().reasonCode, retired: m.log.filter((entry) => entry.startsWith("retired")) }).toEqual({ signal: null, alive: true, started: 1, reasonCode: "driver-stuck", retired: [] });
  }, 600_000);

  it("W11 Mac: once Quit/update cleanup has begun, neither stuck:G nor the owner's Retry starts a daemon", async () => {
    const m = g.__mac;
    await cua.startCua();
    harness();
    const current = descriptor().generation;
    cua.beginCuaShutdown();
    cua.onCuaHarnessMessage({ type: "murage:cua-stuck", generation: current }, null);
    await m.handlers.get("cua:linux-retry")(null, { grant: false });
    await sleep(300);
    expect(m.started).toBe(1);
  }, 30_000);

  it("W11b Mac: Quit/update cleanup begins while a retire's restart is already starting G+1: that start ends, nothing is left ready", async () => {
    const m = g.__mac;
    await cua.startCua();
    harness();
    const current = descriptor().generation;
    let release = () => {};
    m.holdStart = new Promise((resolve) => { release = resolve; });
    const retry = m.handlers.get("cua:linux-retry")(null, { grant: false });
    await vi.waitFor(() => expect(m.log).toContain(`retired:${current}`), { timeout: 5_000 }).catch(() => {});
    await sleep(200);
    cua.beginCuaShutdown();
    release();
    await retry;
    await sleep(200);
    expect({ mode: descriptor().mode, running: m.daemons.slice(1).filter((child) => child.exitCode === null && child.signalCode === null).length }).toEqual({ mode: "unavailable", running: 0 });
  }, 30_000);

  it("W10 Mac CONTROL: stuck naming an old or unknown generation stops nothing and posts nothing", async () => {
    const m = g.__mac;
    await cua.startCua();
    harness();
    const current = descriptor().generation;
    cua.onCuaHarnessMessage({ type: "murage:cua-stuck", generation: "0123456789ab" }, null);
    await sleep(300);
    expect({ generation: descriptor().generation, order: mainOrder(), started: m.started }).toEqual({ generation: current, order: [], started: 1 });
  }, 30_000);

  it("W12 Mac: the exact 1.0.25 Mac descriptor (no generation) mounts nothing; the one this build's main writes decodes with its 12-hex G", async () => {
    const m = g.__mac;
    const legacy = {
      mode: "embedded", status: "ready", socketPath: path.join(m.home, "sock"), mcpCommand: "/Applications/Murage.app/Contents/Resources/cua-driver",
      mcpArgs: ["mcp", "--embedded", "--socket", path.join(m.home, "sock")],
      mcpEnv: { CUA_DRIVER_RS_TELEMETRY_ENABLED: "0", CUA_DRIVER_RS_UPDATE_CHECK: "false", CUA_DRIVER_EMBEDDED: "1", CUA_DRIVER_HOST_BUNDLE_ID: "com.murage.app" },
    };
    expect(decodeLegacyDescriptor(legacy, "darwin")).toBeNull();
    fs.writeFileSync(path.join(m.home, "cua-connection.json"), JSON.stringify(legacy));
    expect(readCuaConnection({ platform: "darwin", userData: m.home, validateLegacyRuntime: () => true })).toBeNull();
    await cua.startCua();
    const written = descriptor();
    expect(readCuaConnection({ platform: "darwin", userData: m.home, validateLegacyRuntime: () => true })).toMatchObject({ platform: "darwin", generation: written.generation });
    expect(written.generation).toMatch(HEX12);
  }, 30_000);

  it("W13 Mac: the owner's permission re-read (Retry, grant:false) while a claim is stuck: withdrawn -> exit -> retired, the next action runs, no macOS ask", async () => {
    const m = g.__mac;
    await cua.startCua();
    const broker = harness();
    const first = mounted("silent");
    const daemon = m.daemons[0].pid;
    const call = broker.dispatch(first, "tools/call", { name: "click" }, () => true).then(() => "answered", (error) => error.code);
    await vi.waitFor(() => expect(received()).toEqual([String(first.generation)]), { timeout: 5_000 });
    await m.handlers.get("cua:linux-retry")(null, { grant: false });
    expect(await clickNow(broker)).toBe("clicked");
    expect({ call: await call, order: mainOrder(), prompts: m.prompts }).toEqual({
      call: "driver-exited", order: [`withdrawn:${first.generation}:restart`, "sdk-stop", `exit:${daemon}`, `retired:${first.generation}`], prompts: [],
    });
  }, 30_000);
});
