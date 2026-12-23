// H88 (ASTRA :25805): bootOnOwnPorts boots again on a fresh pair only when its pair was
// proven taken. A child that crashes for any other reason must fail the boot on that first
// child, with its exit, and never be hidden by a second boot that comes up fine. Each row
// spawns the real server (server/index.ts); only the first child of a row gets the fault.
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it } from "vitest";
import { removeTempDir, waitForExit } from "./testing/cleanup.ts";
import { bootOnOwnPorts } from "./testing/own-ports.ts";
import { freePortBlock } from "./testing/ports.ts";
import { fakeEngineImportArgs, powerBlockTestEnv } from "./testing/power-block-test.ts";

const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
const preload = (source: string) => ["--import", "data:text/javascript," + encodeURIComponent(source)];
// a startup crash that has nothing to do with ports
const CRASH = preload(`throw new Error("fixture startup crash");`);
// the receiver could not bind port+1 (taken, EADDRINUSE), then the child crashes for another reason
// the child answers `path` (its receiver unavailable: port+1 is held), then crashes while that answer is in flight
const crashAfterAnswer = (path: string, fault = `throw new Error("fixture crash after the answer")`) => preload(`import http from "node:http"; const end = http.ServerResponse.prototype.end; http.ServerResponse.prototype.end = function (...a) { const r = end.apply(this, a); if (this.req?.url?.startsWith(${JSON.stringify(path)})) setImmediate(() => { ${fault}; }); return r; };`);
const CRASH_AFTER_RECEIVER = preload(`const e = console.error; console.error = (...a) => { e(...a); if (String(a[0]).includes("webhook receiver unavailable")) throw new Error("fixture crash after the receiver"); };`);
const INVALID_RECEIVER_PORT = preload(`import { Server } from "node:net";
  const listen = Server.prototype.listen;
  Server.prototype.listen = function (port, ...args) {
    return listen.call(this, port === Number(process.env.MURAGE_WEBHOOK_PORT) ? 65536 : port, ...args);
  };`);

const children: ChildProcess[] = [];
const holds: Server[] = [];
const homes: string[] = [];
afterEach(async () => {
  for (const child of children.splice(0)) await waitForExit(child, { signal: "SIGTERM" });
  for (const hold of holds.splice(0)) await new Promise((r) => hold.close(r));
  for (const home of homes.splice(0)) await removeTempDir(home);
});

const hold = (port: number) => new Promise<void>((resolve, reject) => {
  // takes the port and drops every connection, so close() never waits on a probe's keep-alive socket
  const server = createServer((socket) => socket.destroy()).once("error", reject);
  server.listen(port, "127.0.0.1", () => { holds.push(server); resolve(); });
});

/** Boots through bootOnOwnPorts; the first child gets `fault` (extra --import args) and `taken` ports held for it. */
async function boot(fault: string[], taken: (port: number) => number[] = () => []) {
  const home = mkdtempSync(join(tmpdir(), "murage-own-ports-"));
  homes.push(home);
  const first = await freePortBlock([0, 1]);
  for (const port of taken(first)) await hold(port);
  const spawned: number[] = [];
  const result = await bootOnOwnPorts((port) => {
    spawned.push(port);
    const child = spawn(process.execPath, [...fakeEngineImportArgs(), ...(spawned.length === 1 ? fault : []), join(SERVER_DIR, "index.ts")], {
      windowsHide: true,
      cwd: join(SERVER_DIR, ".."),
      env: { ...powerBlockTestEnv(),
        ...(process.env.PATH ? { PATH: process.env.PATH } : {}),
        ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
        HOME: home, USERPROFILE: home, NODE_ENV: "test", MURAGE_ENGINE_EXCLUSION_PATH: process.env.MURAGE_ENGINE_EXCLUSION_PATH,
        MURAGE_PORT: String(port), MURAGE_WEBHOOK_PORT: String(port + 1), MURAGE_ALLOW_DEV_DESKTOP_SECRET: "1",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    children.push(child);
    return child;
  }, { port: first, waitMs: 60_000 }).then((r) => ({ ok: true as const, port: r.port }), (error: Error) => ({ ok: false as const, error: error.message }));
  return { result, spawned, first };
}

it("a startup crash on the first child fails the boot with its exit, and no second child is started", async () => {
  const { result, spawned } = await boot(CRASH);
  expect(spawned).toHaveLength(1);
  expect(result).toMatchObject({ ok: false, error: expect.stringMatching(/server exited 1; its stderr ends:\n[\s\S]*fixture startup crash/) });
}, 90_000);

it("a crash after the receiver lost port+1 is still that crash: the boot fails on the first child", async () => {
  const { result, spawned } = await boot(CRASH_AFTER_RECEIVER, (port) => [port + 1]);
  expect(spawned).toHaveLength(1);
  expect(result).toMatchObject({ ok: false, error: expect.stringMatching(/server exited 1; its stderr ends:\n[\s\S]*fixture crash after the receiver/) });
}, 90_000);

it("a main port another process holds (EADDRINUSE) is a collision: boots again on a fresh pair", async () => {
  const { result, spawned, first } = await boot([], (port) => [port]);
  expect(spawned).toHaveLength(2);
  expect(spawned[1]).not.toBe(first);
  expect(result).toEqual({ ok: true, port: spawned[1] });
}, 120_000);

it("port+1 another process holds is a collision: boots again on a fresh pair", async () => {
  const { result, spawned, first } = await boot([], (port) => [port + 1]);
  expect(spawned).toHaveLength(2);
  expect(spawned[1]).not.toBe(first);
  expect(result).toEqual({ ok: true, port: spawned[1] });
}, 120_000);

it("a receiver listen error unrelated to a collision fails the first boot", async () => {
  const { result, spawned } = await boot(INVALID_RECEIVER_PORT);
  expect(result).toMatchObject({ ok: false, error: expect.stringMatching(/webhook receiver .* unavailable: .*65536/) });
  expect(spawned).toHaveLength(1);
}, 90_000);

it("a crash right after the child answered that port+1 is taken is still that crash: the boot fails on the first child", async () => {
  const { result, spawned } = await boot(crashAfterAnswer("/api/webhooks"), (port) => [port + 1]);
  expect(spawned).toHaveLength(1);
  expect(result).toMatchObject({ ok: false, error: expect.stringMatching(/server exited 1; its stderr ends:\n[\s\S]*fixture crash after the answer/) });
}, 90_000);

it("a SIGKILL right after the child answered that port+1 is taken (as an OOM kill) is not ours: the boot fails on the first child", async () => {
  const { result, spawned } = await boot(crashAfterAnswer("/api/webhooks", `process.kill(process.pid, "SIGKILL")`), (port) => [port + 1]);
  expect(spawned).toHaveLength(1);
  expect(result).toMatchObject({ ok: false, error: expect.stringMatching(/server exited SIGKILL; its stderr ends:/) });
}, 90_000);
