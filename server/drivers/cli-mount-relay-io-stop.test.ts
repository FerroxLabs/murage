// SPDX-License-Identifier: AGPL-3.0-or-later
// A relay stop and the server's io meter (memory-warm-keep capture poll: "admission measurement break", then BG_DEFERRED until the
// next minute). The stop ended an owned proxy's stdin and sent the tree signal at once. The proxy ends on stdin EOF by sending its
// final io receipt and waiting for the acknowledgement, so the signal killed it inside that window; the server read the signalled
// exit without a final receipt as unknown writes, and its io meter stayed unknown until the process restarted. Every mounted turn
// did this on darwin and linux, Cloud homes included.
// Real processes: this worker's launch meter and an owned proxy fixture with the real io preload. The tree signal is the POSIX
// route's effect on the proxy (SIGTERM), so a stop that signals before the proxy's own exit is seen as the signalled exit it was.
import { afterEach, expect, it, vi } from "vitest";
import { spawnCli } from "../procs.ts";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { consumingFixture } from "../testing/consuming-fixture.ts";
import { createProxyReleaseAuthority } from "../consuming-turn-ingress.ts";
import { InternalCapabilities } from "../internal-capabilities.ts";
import { createMcpMountAdmission } from "./mcp-mounts.ts";
import { createTurnCredentialStore } from "./turn-credentials.ts";
import { installChildProcessMeter, registerOwnedChildForTest } from "../io-child-meter.ts";
import { ownedChildIoKnown } from "../sentinel/io-child-receipts.ts";
import { beginServerQuit, resetServerQuitForTest } from "../quit-latch.ts";
import { removeTempDirSync } from "../testing/cleanup.ts";
import type { SendTurnInput } from "../contracts.ts";

const signalled: ChildProcess[] = [];
vi.mock("../procs.ts", async original => {
  const procs = await original<typeof import("../procs.ts")>();
  return { ...procs, killCliTree: (...args: Parameters<typeof procs.killCliTree>) => {
    signalled.push(args[0]);
    procs.killCliTree(...args);
  } };
});
const { CliMountRelay } = await import("./cli-mount-relay.ts");

const PROXY = fileURLToPath(new URL("../testing/relay-io-proxy.fixture.ts", import.meta.url));
installChildProcessMeter();
registerOwnedChildForTest("testing/relay-io-proxy.fixture");

const cleanups: Array<() => void | Promise<unknown>> = [];
// Each witness starts from a known meter. The meter is one process-wide record (a global, so a module reset keeps it); a proxy
// signalled inside its window in one witness (a pre-fix relay, or the Quit case) would otherwise leave it unknown, and every later
// witness would stop at its leading precondition instead of at its own assertion. Every proxy is awaited to its exit first, so no
// late exit of an earlier witness's proxy lands in the next one.
const meter = (globalThis as { [key: symbol]: { known: boolean } | undefined })[Symbol.for("murage.io.child-receipts")]!;
const launched: ChildProcess[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  await Promise.all(launched.splice(0).map(child => child.exitCode === null && child.signalCode === null ? once(child, "exit") : undefined));
  signalled.length = 0; meter.known = true;
});

async function relayFor(launch: (dir: string) => ChildProcess, name = "one") {
  const f = consumingFixture(undefined, { botId: randomUUID() }); cleanups.push(() => f.close());
  const caps = new InternalCapabilities(); caps.begin(f.binding.identity.botId, f.turn.threadId, f.binding.identity.dispatchGeneration);
  const admission = createMcpMountAdmission(f.binding, createProxyReleaseAuthority(caps), "http://127.0.0.1:1");
  const cred = createTurnCredentialStore(); cleanups.push(() => cred.dispose());
  const turn: SendTurnInput = { threadId: f.turn.threadId, text: "isolated", warmIdentity: { botId: f.binding.identity.botId, audience: "owner" }, releaseBinding: f.binding, mountAdmission: admission };
  const dir = mkdtempSync(join(tmpdir(), "relay-io-stop-")); cleanups.push(() => removeTempDirSync(dir));
  let child: ChildProcess | undefined;
  const relay = await CliMountRelay.create(turn, { [name]: { command: "fixture-mcp", args: [], env: {} } }, {}, cred, () => {
    child = launch(dir); launched.push(child);
    cleanups.push(() => { if (child!.exitCode === null && child!.signalCode === null) child!.kill("SIGKILL"); });
    return child;
  });
  cleanups.push(() => relay.finish());
  return { relay, child: child! };
}

const ownedProxy = (mode: string) => (dir: string) => spawnCli(process.execPath, [PROXY, dir, mode],
  { cwd: dir, env: { PATH: process.env.PATH ?? "" }, stdio: ["pipe", "pipe", "pipe", "ipc"] }, undefined, { serverTool: "mcp" });
async function written(child: ChildProcess) {
  let stderr = "";
  child.stderr!.on("data", chunk => { stderr += String(chunk); });
  await expect.poll(() => stderr, { timeout: 15_000 }).toContain("fixture-proxy-written");
}

it("IOMETER a relay stop lets the owned proxy send its final receipt and exit before the tree signal, so the server's io stays known", async () => {
  expect(ownedChildIoKnown()).toBe(true);
  const x = await relayFor(ownedProxy("clean"));
  let stderr = "";
  x.child.stderr!.on("data", chunk => { stderr += String(chunk); });
  await expect.poll(() => stderr, { timeout: 15_000 }).toContain("fixture-proxy-written");
  const exited = once(x.child, "exit");
  await x.relay.finish();
  const exit = await exited;
  expect(ownedChildIoKnown(), "a sealed final receipt keeps the server's io known").toBe(true);
  expect(exit, "the proxy ended on its own stdin EOF, not on the signal").toEqual([0, null]);
  expect(signalled, "the tree signal still follows").toContain(x.child);
});

// fr-iometer1r H1: the relay's other two ends of a mount child (a seal, a dropped mount) signalled it with no EOF window.
it("IOMETER a sealed relay (the mount child's own IPC frame seals it) lets the owned proxy seal its final receipt before the signal", async () => {
  expect(ownedChildIoKnown()).toBe(true);
  const x = await relayFor(ownedProxy("relay"));
  await written(x.child);
  const exited = once(x.child, "exit");
  x.child.send({ type: "fixture-seal" });
  const exit = await exited;
  expect(ownedChildIoKnown(), "a sealed relay keeps the server's io known").toBe(true);
  expect(exit, "the proxy ended on its own stdin EOF, not on the signal").toEqual([0, null]);
  await expect.poll(() => signalled, { timeout: 5_000 }).toContain(x.child);
});

it("IOMETER a dropped mount (the proxy's terminal frame for its instance) lets the owned proxy seal its final receipt before the signal", async () => {
  expect(ownedChildIoKnown()).toBe(true);
  const x = await relayFor(ownedProxy("relay"), "highlevel");
  await written(x.child);
  const instanceId = x.relay.mounts.get("highlevel")!.mount.ingress.identity.proxyInstanceId;
  const exited = once(x.child, "exit");
  x.child.send({ type: "fixture-drop", instanceId });
  const exit = await exited;
  expect(x.relay.mountUnavailable("highlevel"), "the terminal frame dropped the mount").toBe(true);
  expect(ownedChildIoKnown(), "a dropped mount keeps the server's io known").toBe(true);
  expect(exit, "the proxy ended on its own stdin EOF, not on the signal").toEqual([0, null]);
  await expect.poll(() => signalled, { timeout: 5_000 }).toContain(x.child);
});

it("IOMETER ten mounted turns in a row, each ended by its relay stop, leave the server's io known after every one", async () => {
  for (let turn = 1; turn <= 10; turn++) {
    const x = await relayFor(ownedProxy("clean"));
    await written(x.child);
    const exited = once(x.child, "exit");
    await x.relay.finish();
    const exit = await exited;
    expect(ownedChildIoKnown(), `turn ${turn}: the server's io stays known`).toBe(true);
    expect(exit, `turn ${turn}: the proxy ended on its own stdin EOF`).toEqual([0, null]);
  }
});

// Codex ends a turn with relay.seal() and then, at once, await relay.finish() (codex.ts:926, :1404, :1493): the stop's end of the
// child comes while the seal's window is still open, and must wait it out instead of signalling inside it.
it("IOMETER a seal followed at once by the stop (Codex's turn end) lets the owned proxy seal its final receipt before the signal", async () => {
  expect(ownedChildIoKnown()).toBe(true);
  const x = await relayFor(ownedProxy("clean"));
  await written(x.child);
  const exited = once(x.child, "exit");
  x.relay.seal();
  await x.relay.finish();
  const exit = await exited;
  expect(ownedChildIoKnown(), "a seal and its stop keep the server's io known").toBe(true);
  expect(exit, "the proxy ended on its own stdin EOF, not on the signal").toEqual([0, null]);
});

// S2 generation retire (retireGeneration -> stopGeneration): the relay's other stop of its mount children.
it("IOMETER a generation retire lets the owned proxy seal its final receipt before the signal", async () => {
  expect(ownedChildIoKnown()).toBe(true);
  const x = await relayFor(ownedProxy("clean"));
  await written(x.child);
  const engine = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], { stdio: ["pipe", "pipe", "pipe"] });
  cleanups.push(() => { engine.kill("SIGKILL"); });
  x.relay.attach(engine, () => {});
  const exited = once(x.child, "exit");
  expect(await x.relay.retireGeneration()).toBe(true);
  const exit = await exited;
  expect(ownedChildIoKnown(), "a generation retire keeps the server's io known").toBe(true);
  expect(exit, "the proxy ended on its own stdin EOF, not on the signal").toEqual([0, null]);
});

// fr-iometer1r M4: a child gets the EOF window once. After a seal waited it out, the stop that follows signals at once.
it("IOMETER a proxy that outlived its EOF window at a seal is signalled at once by the stop that follows (one window per child)", async () => {
  const x = await relayFor(ownedProxy("stubborn"));
  await written(x.child);
  cleanups.push(() => { x.child.kill("SIGKILL"); });
  x.child.send({ type: "fixture-seal" });
  await expect.poll(() => signalled.filter(child => child === x.child).length, { timeout: 5_000 }).toBe(1);
  const started = Date.now();
  void x.relay.finish().catch(() => {});
  await expect.poll(() => signalled.filter(child => child === x.child).length, { timeout: 5_000 }).toBe(2);
  expect(Date.now() - started, "the stop's signal did not wait a second window (an owned proxy's acknowledgement wait is 500 ms)").toBeLessThan(500);
  x.child.kill("SIGKILL");
});

it("IOMETER a foreign MCP server (io not observed) that stays up after stdin EOF is still ended by the tree signal", async () => {
  const x = await relayFor(dir => spawnCli(process.execPath, ["-e", "process.stdin.on('end',()=>setTimeout(()=>{},60_000));process.stdin.resume()"],
    { cwd: dir, env: { PATH: process.env.PATH ?? "" }, stdio: ["pipe", "pipe", "pipe"] }, undefined, { serverTool: "mcp" }));
  const exited = once(x.child, "exit");
  await x.relay.finish();
  expect(await exited).toEqual([null, "SIGTERM"]);
  expect(signalled).toContain(x.child);
});

// fr-iometer1r M3: once Quit has begun the stop signals at once; Quit's allowance is for the signals (this proxy's io goes unknown,
// which an ending process no longer needs). It leaves the meter unknown; afterEach sets it known again.
it("IOMETER after Quit has begun a relay stop signals the owned proxy at once, without the EOF window", async () => {
  const x = await relayFor(ownedProxy("clean"));
  await written(x.child);
  beginServerQuit(); cleanups.push(() => resetServerQuitForTest());
  const exited = once(x.child, "exit");
  const started = Date.now();
  const stopped = x.relay.finish();
  expect(await exited, "the proxy was ended by the signal").toEqual([null, "SIGTERM"]);
  expect(Date.now() - started, "no EOF window was waited (an owned proxy's acknowledgement wait is 500 ms)").toBeLessThan(500);
  expect(await stopped).toBe(true);
});
