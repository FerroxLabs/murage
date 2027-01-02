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
import { stoppedDriver } from "../server/testing/stopped-driver.ts";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { launchVerificationServer } from "../scripts/control-murage.ts";
import { createHostComputerBroker, createHostGateState, handleHostMessage } from "../server/host-computer-gate.ts";
import { decodeLegacyDescriptor, readCuaConnection, readCuaPendingGrant } from "../server/local-computer.ts";
import { viewOf } from "../server/testing/screen-view.ts";
import { withTurnSecrets } from "../server/testing/fixture-dump.ts";
import { persistentBoundProxyClient } from "../server/testing/persistent-agents-client.ts";

const require = createRequire(import.meta.url);
const { routeHarnessMessage } = require("./cua-windows-runtime.cjs");
const { desktopCapabilities } = require("./capabilities.cjs");

const g = globalThis;
vi.mock("electron", () => ({
  app: { getPath: () => g.__mac.home, get isPackaged() { return g.__mac.packaged ?? true; } },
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
  const tmp = process.platform === "darwin" ? "/tmp" : fs.realpathSync(os.tmpdir());
  const home = fs.mkdtempSync(path.join(tmp, "murage-sr18-mac-"));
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
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  delete g.__mac;
});

/** The harness half: the broker server/index.ts builds; its posts go through main's router into the real cua.mjs, and
 * cua.mjs's posts go to the harness's one handler. */
function harness(state = createHostGateState()) {
  const m = g.__mac;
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
  it.each(["restart", "quit", "update"])("driver release after Stop holds Mac %s before SDK stop", async cause => {
    const driver = stoppedDriver();
    const first = await cua.startCua();
    cua.setCuaHarnessPort(driver.port);
    vi.useFakeTimers();
    try {
      await driver.stop(first.generation);
      const stopping = cua.stopCua(cause);
      await vi.advanceTimersByTimeAsync(109);
      expect(mainOrder()).not.toContain("sdk-stop");
      await vi.advanceTimersByTimeAsync(1);
      expect(mainOrder()).toContain("sdk-stop");
      vi.useRealTimers();
      await stopping;
      await driver.broker.drain();
    } finally { vi.useRealTimers(); }
  });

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

  it.each(["dev socket", "packaged missing grants", "packaged SDK failure"])("W9 SR18a %s: a lost proxy leaves the external driver running and shows the recovery message", async (entry) => {
    const m = g.__mac;
    m.packaged = entry !== "dev socket";
    const binary = path.join(process.resourcesPath, "cua-driver");
    vi.stubEnv("CUA_DRIVER_PATH", binary);
    vi.stubEnv("MURAGE_CUA_EMBEDDED", "0");
    if (m.packaged) {
      const existsSync = fs.existsSync;
      vi.spyOn(fs, "existsSync").mockImplementation((file) =>
        file === "/Applications/CuaDriver.app/Contents/MacOS/cua-driver" || existsSync(file));
      if (entry === "packaged missing grants") {
        fs.writeFileSync(binary, '#!/bin/sh\necho \'{"accessibility":false,"screenRecording":false}\'\n');
      } else {
        m.host = () => { throw new Error("SDK unavailable"); };
      }
    }

    const socket = path.join(m.home, "Library/Caches/cua-driver/cua-driver.sock");
    fs.mkdirSync(path.dirname(socket), { recursive: true });
    const daemon = spawn(process.execPath, ["-e",
      'require("node:net").createServer((s) => s.end()).listen(process.argv[1], () => console.log("ready"))', socket],
    { stdio: ["ignore", "pipe", "ignore"] });
    m.daemons.push(daemon);
    await once(daemon.stdout, "data");
    let published;
    cua.setCuaStateListener((connection) => {
      published = desktopCapabilities({ platform: "darwin", localConnection: connection }).localComputer;
    });
    await cua.startCua();
    expect(descriptor().mode).toBe("standalone");
    // A bare `mcp` of a newer CuaDriver.app serves only its short tool set; naming the socket serves all of them.
    expect(descriptor().mcpArgs).toEqual(["mcp", "--socket", path.join(m.home, "Library/Caches/cua-driver/cua-driver.sock")]);

    const broker = harness();
    const first = mounted("exit");
    const followup = mounted("answer");
    const stale = first.generation === "0123456789ab" ? "abcdef012345" : "0123456789ab";
    cua.onCuaHarnessMessage({ type: "murage:cua-stuck", generation: stale }, null);
    expect(descriptor().mode, entry).toBe("standalone");
    const firstCall = await broker.dispatch(first, "tools/call", { name: "click" }, () => true)
      .then(() => "sent", (error) => error.code);

    const stuck = descriptor();
    const mount = readCuaConnection({ platform: "darwin", userData: m.home, validateLegacyRuntime: () => true });
    const caps = published;
    const oldCall = await Promise.resolve().then(() => broker.dispatch(followup, "tools/call", { name: "click" }, () => true))
      .then(() => "sent", (error) => error.message);
    const status = await m.handlers.get("cua:linux-status")();
    const start = await cua.startCua();
    const retry = await m.handlers.get("cua:linux-retry")(null, { grant: false });
    const ownerRetry = await m.handlers.get("cua:linux-retry")();

    const message = "A computer action didn't finish, and Murage can't restart CuaDriver itself. Quit CuaDriver, then restart Murage.";
    const messageKey = "computer.localControl.attachDriverStuck";
    const outcome = {
      stuck, caps, mount, firstCall, oldCall, status, start, retry, ownerRetry, afterRetry: descriptor(),
      messages: m.log, calls: received(), prompts: m.prompts, embeddedStarts: m.started,
      daemonAlive: daemon.exitCode === null && daemon.signalCode === null,
    };
    expect(outcome, entry).toMatchObject({
      stuck: { mode: "unavailable", reasonCode: "driver-stuck", reason: message, messageKey },
      caps: { available: false, reasonCode: "driver-stuck", message, messageKey },
      mount: null,
      firstCall: "driver-lost",
      oldCall: expect.stringMatching(/^Another computer action is in progress/),
      status: { enabled: false, reasonCode: "driver-stuck", message },
      start: stuck,
      retry: { enabled: false, reasonCode: "driver-stuck", message },
      ownerRetry: { enabled: false, reasonCode: "driver-stuck", message },
      afterRetry: stuck,
      messages: [`stuck:${first.generation}`],
      calls: [first.generation],
      daemonAlive: true,
      prompts: [],
      embeddedStarts: 0,
    });
  }, 30_000);

  it.each(["dev socket", "packaged missing grants", "dev desktop restart", "dev rebind in flight"])("W9 booted %s: a started action loses its proxy and Local control shows recovery", async (entry) => {
    const m = g.__mac;
    m.packaged = entry === "packaged missing grants";
    const rebind = entry === "dev rebind in flight";
    const restart = rebind || entry === "dev desktop restart";
    const userData = restart ? path.join(m.home, "desktop-profile") : m.home;
    const descriptor = () => JSON.parse(fs.readFileSync(path.join(userData, "cua-connection.json"), "utf8"));
    const binary = path.join(process.resourcesPath, "cua-driver");
    const socket = path.join(m.home, "Library/Caches/cua-driver/cua-driver.sock");
    const endpoint = rebind ? path.join(m.home, "driver.sock") : socket;
    const release = path.join(m.home, "release-proxy");
    const forwarding = path.join(m.home, "forwarding");
    const forward = path.join(m.home, "forward");
    const middleCalls = path.join(m.home, "middle-calls");
    const windowReads = path.join(m.home, "window-reads");
    fs.mkdirSync(path.dirname(socket), { recursive: true });
    if (rebind) fs.symlinkSync(endpoint, socket);
    async function startDaemon(calls, address = endpoint) {
      const daemon = spawn(process.execPath, ["-e", `
        const { createServer } = require("node:net");
        const { appendFileSync } = require("node:fs");
        createServer(socket => socket.once("data", bytes => {
          if (bytes.toString() === '{"method":"metadata"}\\n') {
            socket.end(JSON.stringify({ ok: true, result: { pid: process.pid } }) + "\\n");
            return;
          }
          appendFileSync(process.argv[2], bytes);
          if (bytes.toString() === "double_click\\n") socket.end("recovered");
        })).listen(process.argv[1], () => console.log("ready"));
      `, address, calls], { stdio: ["ignore", "pipe", "ignore"] });
      m.daemons.push(daemon);
      await once(daemon.stdout, "data");
      return daemon;
    }
    const daemon = await startDaemon(m.calls);
    let actingDaemon = daemon;
    let middleDaemon;
    let passingDaemon;
    const turnCalls = () => [...received(), ...(fs.existsSync(middleCalls) ? fs.readFileSync(middleCalls, "utf8").trim().split("\n") : [])];
    fs.writeFileSync(binary, `#!${process.execPath}
const { createInterface } = require("node:readline");
const { createConnection } = require("node:net");
const { appendFileSync, existsSync, writeFileSync } = require("node:fs");
if (process.argv[2] === "permissions") {
  console.log(JSON.stringify({ accessibility: false, screenRecording: false }));
} else {
  const socketFlag = process.argv.indexOf("--socket");
  const socketPath = socketFlag === -1 ? ${JSON.stringify(socket)} : process.argv[socketFlag + 1];
  const connection = createConnection(socketPath);
  connection.on("error", () => process.exit(3));
  createInterface({ input: process.stdin }).on("line", (line) => {
    const rpc = JSON.parse(line);
    const reply = (result) => console.log(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result }));
    if (rpc.method === "initialize") {
      const initialized = () => reply({ protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "fixture-driver", version: "1" } });
      if (connection.connecting) connection.once("connect", initialized);
      else initialized();
    }
    if (rpc.method === "tools/list") {
      reply({ tools: ["list_windows", "bring_to_front", "get_window_state", "click", "right_click", "double_click"].map(name => ({ name, inputSchema: { type: "object" } })) });
    }
    if (rpc.method === "tools/call") {
      if (rpc.params.name === "bring_to_front" || rpc.params.name === "get_window_state") {
        reply({ content: [{ type: "text", text: "Fixture Notes" }] });
        return;
      }
      if (rpc.params.name === "list_windows") {
        appendFileSync(${JSON.stringify(windowReads)}, "list_windows\\n");
        reply({ structuredContent: { windows: [{ pid: 4242, window_id: 41, app_name: "Fixture Notes" }] } });
        return;
      }
      const send = () => {
        const action = createConnection(socketPath, () => action.end(rpc.params.name + "\\n"));
        action.on("error", () => process.exit(3));
        if (rpc.params.name === "double_click") {
          action.once("data", (bytes) => reply({ content: [{ type: "text", text: bytes.toString() }] }));
        } else {
          setInterval(() => { if (existsSync(${JSON.stringify(release)})) process.exit(3); }, 20);
        }
      };
      if (${rebind} && rpc.params.name === "click") {
        writeFileSync(${JSON.stringify(forwarding)}, "");
        const wait = setInterval(() => {
          if (!existsSync(${JSON.stringify(forward)})) return;
          clearInterval(wait);
          send();
        }, 20);
      } else send();
    }
  });
}
`, { mode: 0o755 });
    vi.stubEnv("CUA_DRIVER_PATH", binary);
    vi.stubEnv("MURAGE_CUA_EMBEDDED", "0");
    if (m.packaged) {
      const existsSync = fs.existsSync;
      vi.spyOn(fs, "existsSync").mockImplementation((file) =>
        file === "/Applications/CuaDriver.app/Contents/MacOS/cua-driver" || existsSync(file));
    }
    let capabilities;
    let nextState;
    cua.setCuaStateListener((connection) => {
      capabilities = desktopCapabilities({ platform: "darwin", localConnection: connection }).localComputer;
      nextState?.(connection);
    });
    let desktop;
    async function openDesktop() {
      const started = path.join(m.home, "desktop-loaded");
      if (fs.existsSync(started)) fs.unlinkSync(started);
      const child = spawn(process.execPath, [new URL("./fixtures/dev-desktop-cua.mjs", import.meta.url).pathname], {
        env: {
          ...process.env, HOME: m.home, MURAGE_DATA_DIR: path.join(m.home, "desktop-data"),
          MURAGE_DEV_DATA_DIR: path.join(m.home, "dev-data"),
          FIXTURE_DESKTOP_DIR: m.home, FIXTURE_DESKTOP_USER_DATA: userData, FIXTURE_DESKTOP_STARTED: started,
          FIXTURE_HARNESS_URL: fixture.info.url,
        },
        stdio: ["ignore", "pipe", "pipe", "ipc"],
      });
      m.daemons.push(child);
      desktop = child;
      let output = "";
      const logs = () => [output, ...["server.log", "desktop-crashes.log"].map(name => {
        try { return fs.readFileSync(path.join(m.home, "logs", name), "utf8"); } catch { return ""; }
      })].join("\n");
      for (const stream of [child.stdout, child.stderr]) stream.on("data", bytes => { output += bytes; });
      const connection = await Promise.race([
        vi.waitFor(() => {
          if (!fs.existsSync(started) || !fs.existsSync(path.join(userData, "cua-connection.json"))) throw new Error("desktop starting");
          const value = descriptor();
          if (value.mode !== "standalone") throw new Error(`waiting for Local control: ${JSON.stringify(value)}\n${output}`);
          return value;
        }, { timeout: 10_000 }),
        once(child, "close").then(([code, signal]) => { throw new Error(`desktop exited at startup (${code}/${signal})\n${logs()}`); }),
      ]);
      return connection;
    }
    async function closeDesktop() {
      const exited = once(desktop, "exit");
      desktop.kill("SIGTERM");
      const [code, signal] = await exited;
      expect({ code, signal, connection: descriptor() }).toMatchObject({
        code: 0, signal: null, connection: { mode: "unavailable", reason: "desktop-host-stopped" },
      });
    }
    const fixture = await launchVerificationServer({}, undefined, {
      instrumentationSource: `
        if (process.platform === "linux" && ${restart}) {
          // The earlier review base used Darwin lsof. Give that build the container's real socket owners.
          const { default: childProcess } = await import("node:child_process");
          const { syncBuiltinESMExports } = await import("node:module");
          const { promisify } = await import("node:util");
          const { readFileSync, readdirSync, readlinkSync } = await import("node:fs");
          const execFile = childProcess.execFile;
          const runCommand = promisify(execFile);
          childProcess.execFile = (...args) => execFile(...args);
          childProcess.execFile[promisify.custom] = async (file, ...args) => {
            if (file !== "/usr/sbin/lsof") return runCommand(file, ...args);
            const root = ${JSON.stringify(m.home + "/")};
            const inodes = new Map(readFileSync("/proc/net/unix", "utf8").split("\\n").flatMap(line => {
              const [, , , flags, , , inode, name] = line.trim().split(/\\s+/);
              return flags === "00010000" && name?.startsWith(root) ? [["socket:[" + inode + "]", name]] : [];
            }));
            const fields = [];
            for (const pid of readdirSync("/proc").filter(name => /^\\d+$/.test(name))) {
              try {
                for (const fd of readdirSync("/proc/" + pid + "/fd")) {
                  const link = readlinkSync("/proc/" + pid + "/fd/" + fd, { throwIfNoEntry: false });
                  if (inodes.has(link)) fields.push("p" + pid + "\\0\\n" + "n" + inodes.get(link) + "\\0\\n");
                }
              } catch {}
            }
            return { stdout: fields.join(""), stderr: "" };
          };
          syncBuiltinESMExports();
        }
        // Acquire the real host's file lock even when the driver below emulates a Mac.
        await import(${JSON.stringify(new URL("../server/screen-lock.ts", import.meta.url).href)});
        Object.defineProperty(process, "platform", { value: "darwin" });
        process.env.MURAGE_USER_DATA = ${JSON.stringify(userData)};
        process.env.FAKE_CLAUDE_DUMP_EACH_TURN = "1";
        if (${m.packaged}) {
          let secret;
          process.on("message", message => {
            if (message.type === "fixture:desktop-proof") process.send({ type: message.type, secret });
          });
          process.parentPort = {
            on(_event, receive) { process.on("message", data => receive({ data })); },
            postMessage(message) {
              if (message.type === "murage:desktop-secret") secret = message.secret;
              if (message.type === "murage:cua-tool-call" || message.type === "murage:cua-stuck") process.send(message);
            },
          };
        }
      `,
    });
    let proxy;
    const notices = [];
    try {
      const initial = restart ? await openDesktop() : await cua.startCua();
      expect(initial.mode).toBe("standalone");
      if (m.packaged) {
        // macOS's installed driver path is outside the fixture; the server uses the same proxy executable.
        fs.writeFileSync(path.join(userData, "cua-connection.json"), JSON.stringify({ ...initial, mcpCommand: binary }));
      }
      let firstNotice;
      fixture.child.on("message", (message) => {
        if (message.type === "murage:cua-tool-call" || message.type === "murage:cua-stuck") notices.push(message.type);
        if (cua.onServerCuaMessage(message, true)) { firstNotice?.(); return; }
        routeHarnessMessage(message, { isCurrent: true, wire: null, deliver: (routed) => cua.onCuaHarnessMessage(routed, null) });
      });
      cua.setCuaHarnessPort({ postMessage: (message) => { m.log.push(message.type); fixture.child.send(message); } });
      let proof;
      if (m.packaged) {
        proof = await new Promise((resolve) => {
          fixture.child.once("message", ({ secret }) => resolve(secret));
          fixture.child.send({ type: "fixture:desktop-proof" });
        });
      } else {
        proof = (await (await fetch(fixture.info.url + "/api/desktop-secret")).json()).secret;
      }
      expect(typeof proof).toBe("string");
      const api = async (method, route, body) => {
        const response = await fetch(fixture.info.url + route, {
          method,
          headers: { "x-murage-surface": "desktop", "x-murage-surface-secret": proof, "content-type": "application/json" },
          body: body === undefined ? undefined : JSON.stringify(body),
        });
        return { status: response.status, body: await response.json() };
      };
      const model = (await api("GET", "/api/instances")).body.instances.find(({ instanceId }) => instanceId === "verification").models.options[0].id;
      const created = await api("POST", "/api/bots", { name: "Attached driver fixture", modelSelection: { instanceId: "verification", model } });
      expect(created.status).toBe(201);
      const bot = created.body.bot;
      expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "local", browser: false, composio: false })).status).toBe(200);
      expect((await api("POST", `/api/bots/${bot.id}/messages`, { text: "__fixture_hold_authority__ attached driver" })).status).toBe(202);
      const mount = await vi.waitFor(() => {
        const dump = withTurnSecrets(JSON.parse(fs.readFileSync(fixture.fixtureDumpPath, "utf8")));
        const mount = dump.mcpConfig?.mcpServers?.computer;
        if (!mount?.args?.some((arg) => arg.includes("host-computer-proxy"))) throw new Error("owner turn has not mounted the computer");
        return mount;
      }, { timeout: 15_000 });
      proxy = await persistentBoundProxyClient("hostComputer", mount.command, mount.args, mount.env);
      await proxy.initialize();
      const look = async () => {
        const reply = await proxy.request("tools/call", { name: "get_window_state", arguments: { pid: 4242, window_id: 41 } });
        expect(reply.isError, reply.isError ? reply.content?.[0]?.text : undefined).not.toBe(true);
        const view = viewOf(reply);
        expect(view).toEqual(expect.any(String));
        return view;
      };
      const notified = new Promise((resolve) => { firstNotice = resolve; });
      const selected = await proxy.request("tools/call", { name: "bring_to_front", arguments: { pid: 4242, window_id: 41 } });
      expect(selected.content).toEqual([{ type: "text", text: "Fixture Notes" }]);
      let screen_view = await look();
      const readsBeforeClick = fs.readFileSync(windowReads, "utf8");
      const call = (name) => proxy.request("tools/call", { name, arguments: { window_id: 41, x: 10, y: 10, screen_view } });
      const pending = call("click");
      if (rebind) {
        await vi.waitFor(() => {
          if (!fs.existsSync(forwarding)) throw new Error("action has not entered the driver proxy");
        }, { timeout: 5000 });
        const middle = path.join(m.home, "middle.sock");
        middleDaemon = await startDaemon(middleCalls, middle);
        fs.unlinkSync(socket);
        fs.symlinkSync(middle, socket);
        fs.writeFileSync(forward, "");
      }
      await Promise.race([
        vi.waitFor(() => expect(turnCalls()).toEqual(["click"]), { timeout: 10_000 }),
        pending.then((result) => { throw new Error(`The proxy ended before release: ${JSON.stringify(result)}`); }),
      ]);
      expect(fs.readFileSync(windowReads, "utf8")).toBe(readsBeforeClick + "list_windows\n");
      if (m.packaged) {
        await notified;
        // On base the first-call handler finishes reattaching while the old proxy still holds its action.
        await Promise.race([new Promise((resolve) => {
          nextState = (connection) => { if (connection.mode === "standalone" && connection.generation !== initial.generation) resolve(); };
          nextState(descriptor());
        }), sleep(1500)]);
      }
      if (rebind) {
        actingDaemon = fs.existsSync(middleCalls) ? middleDaemon : daemon;
        const passing = path.join(m.home, "passing.sock");
        passingDaemon = await startDaemon(path.join(m.home, "passing-calls"), passing);
        fs.unlinkSync(socket);
        fs.symlinkSync(passing, socket);
      }
      const generationBeforeLoss = descriptor().generation;
      fs.writeFileSync(release, "");
      const first = await pending;
      const later = await call("right_click");
      if (restart) {
        await vi.waitFor(() => {
          if (descriptor().reasonCode !== "driver-stuck") throw new Error("desktop has not received loss");
        }, { timeout: 5000 });
        const held = later;
        expect({ first, held, calls: turnCalls(), daemonAlive: actingDaemon.exitCode === null && actingDaemon.signalCode === null }).toMatchObject({
          first: { isError: true, content: [{ text: expect.stringMatching(/^This computer's driver connection broke/) }] },
          held: { isError: true },
          calls: ["click"], daemonAlive: true,
        });
        await closeDesktop();
        if (rebind) {
          for (const other of [actingDaemon === daemon ? middleDaemon : daemon, passingDaemon]) {
            const exited = once(other, "exit");
            expect(other.kill("SIGTERM")).toBe(true);
            await exited;
          }
        }

        // A successor daemon can bind the same name even if the old process
        // is alive. Neither changing the socket nor quitting Murage proves exit.
        const newCalls = path.join(m.home, "replacement-calls");
        if (rebind) {
          const replacement = path.join(m.home, "replacement.sock");
          await startDaemon(newCalls, replacement);
          fs.unlinkSync(socket);
          fs.symlinkSync(replacement, socket);
        } else {
          fs.unlinkSync(socket);
          await startDaemon(newCalls, socket);
        }
        const whileAlive = await openDesktop();
        expect(whileAlive.generation).not.toBe(initial.generation);
        const blocked = await call("double_click");
        expect({ blocked, replacements: fs.existsSync(newCalls), daemonAlive: actingDaemon.exitCode === null && actingDaemon.signalCode === null }).toMatchObject({
          blocked: { isError: true }, replacements: false, daemonAlive: true,
        });

        const driverExited = once(actingDaemon, "exit");
        expect(actingDaemon.kill("SIGTERM")).toBe(true);
        await driverExited;
        await closeDesktop();
        const recovered = await openDesktop();
        expect(recovered.generation).not.toBe(whileAlive.generation);
        screen_view = await look();
        const result = await call("double_click");
        expect({
          result, replacementCalls: fs.existsSync(newCalls) ? fs.readFileSync(newCalls, "utf8") : "",
          originalEndpointReceivedAction: received().includes("click"),
          brokerPid: fixture.child.pid, brokerAlive: fixture.child.exitCode === null && fixture.child.signalCode === null,
        }).toMatchObject({
          result: { content: [{ type: "text", text: "recovered" }] },
          replacementCalls: "double_click\n", originalEndpointReceivedAction: true, brokerPid: fixture.info.pid, brokerAlive: true,
        });
        return;
      }
      await Promise.race([new Promise((resolve) => {
        nextState = (connection) => { if (connection.reasonCode === "driver-stuck") resolve(); };
        nextState(descriptor());
      }), sleep(1500)]);
      const message = "A computer action didn't finish, and Murage can't restart CuaDriver itself. Quit CuaDriver, then restart Murage.";
      expect({
        first, later, notices, generationBeforeLoss, daemonCalls: received(), harnessPosts: m.log, prompts: m.prompts,
        daemonAlive: daemon.exitCode === null && daemon.signalCode === null,
        status: await m.handlers.get("cua:linux-status")(), capabilities,
      }).toMatchObject({
        first: { isError: true, content: [{ text: expect.stringMatching(/^This computer's driver connection broke while this action ran/) }] },
        later: { isError: true, content: [{ text: expect.stringMatching(/^Computer action unavailable, busy, or control changed/) }] },
        notices: m.packaged ? ["murage:cua-tool-call", "murage:cua-stuck"] : [],
        generationBeforeLoss: initial.generation,
        daemonCalls: ["click"], harnessPosts: [], prompts: m.packaged ? ["ax:true", "capture", "sdk"] : [], daemonAlive: true,
        status: { enabled: false, reasonCode: "driver-stuck", message },
        capabilities: { available: false, reasonCode: "driver-stuck", message, messageKey: "computer.localControl.attachDriverStuck" },
      });
    } finally {
      try {
        try {
          if (desktop?.exitCode === null && desktop.signalCode === null) await closeDesktop();
        } finally { await proxy?.close(); }
      } finally { await fixture.close(); }
    }
  }, 90_000);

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

  it("a Retry that ends without the macOS permissions ends the wait and leaves the permission request to the first call", async () => {
    const m = g.__mac;
    await cua.startCua();
    const state = createHostGateState();
    const receive = state.onHostMessage;
    const atStop = [];
    state.onHostMessage = (message) => { const ours = receive(message); if (message.withdrawn) atStop.push(state.restart); return ours; };
    harness(state);
    const { generation } = descriptor();
    fs.writeFileSync(path.join(m.home, "resources", "cua-driver"), `#!/bin/sh\necho '{"accessibility":false,"screenRecording":false}'\n`, { mode: 0o755 });
    expect(await m.handlers.get("cua:linux-retry")(null, { grant: false })).toMatchObject({ reasonCode: "permissions-required" });
    expect(state.withdrawnCause(generation)).toBe("restart");
    expect(state.restart).toBeUndefined();
    expect(atStop).toEqual([generation]);
    expect(readCuaPendingGrant({ platform: "darwin", userData: m.home })).toMatchObject({ pendingGrant: true });
    expect(m.prompts).toEqual([]);
  }, 30_000);
});
