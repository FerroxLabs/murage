// q1026-cloudports H184-A rows G and H (MAIN-RULING :35059): a sidecar a crashed launch left behind is still stopped by
// the next reconciliation even after one pass could not reach it (its probe stalled): per-run records (G) and the
// stop-only reconciliation (H, on the tip at every boot) keep it until its exact exit. Base 32c9eb61d9 kept one record
// that a stalled probe dropped, so the orphan stayed up for good.
// Only exports both sides have are imported by name; `reconcile` is the reconciliation the build runs: base has only
// stopStaleSidecar (before a companion start), the tip reconcileOrphanSidecars (every boot and before every start).
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import * as stale from "./companion-stale.mjs";

const TOKEN = "k".repeat(43);
const RUN_A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const dirs = [];
const children = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  for (const child of children.splice(0)) { try { child.kill("SIGKILL"); } catch { /* gone */ } }
});
const tempDir = () => { const dir = mkdtempSync(path.join(tmpdir(), "murage-stale-")); dirs.push(dir); return dir; };
/** A stand-in for the credential store: reversible, and never the plain text. */
const SEAL = {
  available: async () => true,
  encrypt: async (text) => Buffer.from(`sealed:${Buffer.from(text).toString("base64").split("").reverse().join("")}`),
  decrypt: async (bytes) => {
    const text = bytes.toString();
    if (!text.startsWith("sealed:")) throw new Error("not sealed");
    return Buffer.from(text.slice(7).split("").reverse().join(""), "base64").toString();
  },
};
const freePort = () => new Promise((resolve) => {
  const server = createServer();
  server.listen(0, "127.0.0.1", () => { const { port } = server.address(); server.close(() => resolve(port)); });
});
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const reconcile = (options) => (stale.reconcileOrphanSidecars ?? stale.stopStaleSidecar)(options);

async function stallingStandIn(port, token) {
  const script = `
    const token = ${JSON.stringify(token)};
    let released = false;
    const waiting = [];
    process.stdin.on("data", () => { released = true; for (const go of waiting.splice(0)) go(); });
    require("node:http").createServer((q, s) => {
      const ok = q.headers["x-murage-recovery-token"] === token;
      const send = (status, body) => { s.writeHead(status, { "content-type": "application/json" }); s.end(JSON.stringify(body)); };
      const answer = () => {
        if (ok && q.method === "GET" && q.url === "/state") return send(200, { pid: process.pid });
        if (ok && q.method === "POST" && q.url === "/recovery/stop") { send(202, { stopping: true }); setTimeout(() => process.exit(0), 50); return; }
        send(403, { error: "forbidden" });
      };
      if (released) answer(); else waiting.push(answer);
    }).listen(${port}, "127.0.0.1", () => process.stdout.write("up\\n"));`;
  const child = spawn(process.execPath, ["-e", script], { windowsHide: true, stdio: ["pipe", "pipe", "ignore"] });
  children.push(child);
  await new Promise((resolve, reject) => {
    child.stdout.once("data", resolve);
    child.once("exit", () => reject(new Error("stand-in exited early")));
  });
  child.release = () => child.stdin.write("go\n");
  return child;
}

const answers = (port) => fetch(`http://127.0.0.1:${port}/state`, { headers: { "x-murage-recovery-token": TOKEN }, signal: AbortSignal.timeout(2_000) })
  .then((res) => res.status === 200, () => false);
describe("q1026-cloudports H184-A rows G, H: an orphan sidecar one reconciliation could not reach is stopped by the next", () => {
  it("G/H recorded, its probe stalls (nothing killed, kept), then the next reconciliation stops it", async () => {
    const dir = tempDir();
    const port = await freePort();
    const orphan = await stallingStandIn(port, TOKEN);
    await stale.recordSidecar(
      dir, { pid: orphan.pid, recoveryToken: TOKEN, runId: RUN_A, startMark: stale.processStartMark?.(orphan.pid) ?? null }, SEAL,
    );
    await reconcile({ dir, controlPort: port, seal: SEAL, kill: () => { throw new Error("must not kill"); } });
    expect(alive(orphan.pid)).toBe(true);

    orphan.release();
    const exited = new Promise((resolve) => orphan.once("exit", resolve));
    await reconcile({ dir, controlPort: port, seal: SEAL });
    await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 5_000))]);
    expect(await answers(port)).toBe(false);
    expect(alive(orphan.pid)).toBe(false);
  }, 30_000);
});
