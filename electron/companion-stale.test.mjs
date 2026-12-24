// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// A sidecar a crashed desktop left behind is stopped on the next start. The
// only process ever stopped is the one the OS reports listening on the port,
// and only when it answers the token the last launch recorded. A recorded pid
// on its own never gets anything killed: pids are reused.
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import * as stale from "./companion-stale.mjs";
const {
  SIDECAR_PID_FILE, SIDECAR_RUNS_DIR, forgetSidecar, listeningPid, processStartMark, procListeningPids, reconcileOrphanSidecars, recordSidecar,
  safeStorageSeal, stopStaleSidecar,
} = stale;

const TOKEN = "k".repeat(43);
const OTHER_TOKEN = "z".repeat(43);
const RUN_A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const RUN_B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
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
const NO_SEAL = { available: async () => false, encrypt: async () => { throw new Error("must not encrypt"); }, decrypt: async () => { throw new Error("must not decrypt"); } };
const record = async (dir, pid, recoveryToken = TOKEN) => writeFileSync(path.join(dir, SIDECAR_PID_FILE), await SEAL.encrypt(JSON.stringify({ pid, recoveryToken })));

const freePort = () => new Promise((resolve) => {
  const server = createServer();
  server.listen(0, "127.0.0.1", () => { const { port } = server.address(); server.close(() => resolve(port)); });
});

/** A real process on the control port that answers the recovery secret the
 * way control.ts does: GET /state gives its pid, POST /recovery/stop answers
 * 202 and exits (unless `stubborn`, which agrees and stays), anything else 403. */
async function sidecarStandIn(port, token, { stubborn = false } = {}) {
  const script = `
    const token = ${JSON.stringify(token)};
    require("node:http").createServer((q, s) => {
      const ok = q.headers["x-murage-recovery-token"] === token;
      const send = (status, body) => { s.writeHead(status, { "content-type": "application/json" }); s.end(JSON.stringify(body)); };
      if (ok && q.method === "GET" && q.url === "/state") return send(200, { pid: process.pid });
      if (ok && q.method === "POST" && q.url === "/recovery/stop") { send(202, { stopping: true }); if (!${stubborn}) setTimeout(() => process.exit(0), 50); return; }
      send(403, { error: "forbidden" });
    }).listen(${port}, "127.0.0.1", () => process.stdout.write("up\\n"));`;
  const child = spawn(process.execPath, ["-e", script], { windowsHide: true, stdio: ["ignore", "pipe", "ignore"] });
  children.push(child);
  await new Promise((resolve, reject) => {
    child.stdout.once("data", resolve);
    child.once("exit", () => reject(new Error("stand-in exited early")));
  });
  return child;
}

/** An unrelated long-lived process, standing in for a recycled pid. */
function stranger() {
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { windowsHide: true, stdio: "ignore" });
  children.push(child);
  return child;
}

const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

const NETSTAT = [
  "",
  "Active Connections",
  "",
  "  Proto  Local Address          Foreign Address        State           PID",
  "  TCP    0.0.0.0:135            0.0.0.0:0              LISTENING       1104",
  "  TCP    127.0.0.1:8811         0.0.0.0:0              LISTENING       7340",
  "  TCP    127.0.0.1:8811         127.0.0.1:50321        ESTABLISHED     7340",
  "  TCP    127.0.0.1:50321        127.0.0.1:8811         ESTABLISHED     9001",
  "  TCP    [::]:445               [::]:0                 LISTENING       4",
  "",
].join("\r\n");
describe("a sidecar a crashed desktop left behind", () => {
  it("asks our left-behind sidecar to stop itself, and kills nothing", async () => {
    const dir = tempDir();
    const port = await freePort();
    const ours = await sidecarStandIn(port, TOKEN);
    await record(dir, ours.pid);
    const exited = new Promise((resolve) => ours.once("exit", resolve));
    const outcome = await stopStaleSidecar({ dir, controlPort: port, seal: SEAL, kill: () => { throw new Error("must not kill"); } });
    expect(outcome).toBe("stopped-itself");
    await exited;
    expect(existsSync(path.join(dir, SIDECAR_PID_FILE))).toBe(false);
    expect(await fetch(`http://127.0.0.1:${port}/state`).then(() => true, () => false)).toBe(false);
  });

  it("falls back to stopping the OS-reported listener when it does not stop itself", async () => {
    const dir = tempDir();
    const port = await freePort();
    const ours = await sidecarStandIn(port, TOKEN, { stubborn: true });
    await record(dir, ours.pid);
    const exited = new Promise((resolve) => ours.once("exit", resolve));
    // The real OS lookup, not a mock.
    const outcome = await stopStaleSidecar({ dir, controlPort: port, seal: SEAL });
    expect(outcome).toBe("stopped");
    await exited;
    expect(existsSync(path.join(dir, SIDECAR_PID_FILE))).toBe(false);
    expect(await fetch(`http://127.0.0.1:${port}/state`).then(() => true, () => false)).toBe(false);
  });

  it("kills nothing when the recorded pid is alive but is not the listener", async () => {
    const dir = tempDir();
    const port = await freePort();
    // agrees to stop but stays, so the fallback has to decide
    const listener = await sidecarStandIn(port, TOKEN, { stubborn: true });
    const recycled = stranger();
    await record(dir, recycled.pid);
    const kills = [];
    // The OS names a different process on the port than the one the sidecar
    // reports: not provably ours, so nothing happens.
    const outcome = await stopStaleSidecar({ dir, controlPort: port, seal: SEAL, portOwner: async () => recycled.pid, kill: (pid, signal) => kills.push([pid, signal]) });
    expect(outcome).toBe("not-ours");
    expect(kills).toEqual([]);
    expect(alive(recycled.pid)).toBe(true);
    expect(alive(listener.pid)).toBe(true);
    expect(existsSync(path.join(dir, SIDECAR_PID_FILE))).toBe(false);
  });

  it("never stops a foreign listener that does not answer our token", async () => {
    const dir = tempDir();
    const port = await freePort();
    const foreign = await sidecarStandIn(port, OTHER_TOKEN);
    await record(dir, foreign.pid);
    const kills = [];
    const outcome = await stopStaleSidecar({ dir, controlPort: port, seal: SEAL, portOwner: async () => foreign.pid, kill: (pid, signal) => kills.push([pid, signal]) });
    expect(outcome).toBe("not-ours");
    expect(kills).toEqual([]);
    expect(alive(foreign.pid)).toBe(true);
  });

  it("kills nothing when the port is free, even with a live recorded pid", async () => {
    const dir = tempDir();
    const recycled = stranger();
    await record(dir, recycled.pid);
    const outcome = await stopStaleSidecar({ dir, controlPort: await freePort(), seal: SEAL, kill: () => { throw new Error("must not kill"); } });
    expect(outcome).toBe("not-ours");
    expect(alive(recycled.pid)).toBe(true);
  });

  it("does nothing with no record, and drops a malformed one untouched", async () => {
    const dir = tempDir();
    expect(await stopStaleSidecar({ dir, controlPort: 1, seal: SEAL })).toBe("none");
    // a plain-text record (an older build, or written by anything else) is never trusted
    const plain = [Buffer.from(JSON.stringify({ pid: 4242, recoveryToken: TOKEN }))];
    for (const text of ["", "4242", "{\"pid\":4242}", JSON.stringify({ pid: 1, recoveryToken: TOKEN }), JSON.stringify({ pid: 4242, recoveryToken: "short" })]) plain.push(await SEAL.encrypt(text));
    for (const bad of plain) {
      writeFileSync(path.join(dir, SIDECAR_PID_FILE), bad);
      expect(await stopStaleSidecar({ dir, controlPort: 1, seal: SEAL, probe: async () => { throw new Error("must not probe"); }, kill: () => { throw new Error("must not kill"); } })).toBe("not-ours");
      expect(existsSync(path.join(dir, SIDECAR_PID_FILE))).toBe(false);
    }
  });

  it("escalates when the sidecar ignores the polite stop, and stops only the listener", async () => {
    const dir = tempDir();
    await record(dir, 4242);
    const signals = [];
    let up = true;
    const outcome = await stopStaleSidecar({
      dir, controlPort: 1, seal: SEAL, probe: async () => ({ status: 200, pid: 5555 }), requestStop: async () => false, portOwner: async () => 5555,
      isAlive: () => up, sleep: async () => {},
      kill: (pid, signal) => { signals.push([pid, signal]); if (signal === "SIGKILL") up = false; },
    });
    expect(outcome).toBe("stopped");
    expect(signals).toEqual([[5555, "SIGTERM"], [5555, "SIGKILL"]]);
  });

  it("records each run encrypted and owner-only in its own file, with a courtesy legacy copy, and a clean exit forgets only its own run", async () => {
    const dir = tempDir();
    expect(await recordSidecar(dir, { pid: 5150, recoveryToken: TOKEN, runId: RUN_A, startMark: "abc-1:42" }, SEAL)).toBe("recorded");
    expect(await recordSidecar(dir, { pid: 5151, recoveryToken: OTHER_TOKEN, runId: RUN_B }, SEAL)).toBe("recorded");
    const own = path.join(dir, SIDECAR_RUNS_DIR, `${RUN_A}.bin`);
    const bytes = readFileSync(own);
    expect(bytes.toString()).not.toContain(TOKEN);
    expect(bytes.toString()).not.toContain("5150");
    expect(JSON.parse(await SEAL.decrypt(bytes))).toEqual({ pid: 5150, startMark: "abc-1:42", runId: RUN_A, recoveryToken: TOKEN });
    // the legacy file a 1.0.25 build reads names the latest run, in its old shape
    const legacy = path.join(dir, SIDECAR_PID_FILE);
    expect(JSON.parse(await SEAL.decrypt(readFileSync(legacy)))).toEqual({ pid: 5151, recoveryToken: OTHER_TOKEN });
    if (process.platform !== "win32") {
      expect(statSync(own).mode & 0o077).toBe(0);
      expect(statSync(legacy).mode & 0o077).toBe(0);
    }
    await forgetSidecar(dir, RUN_A);
    expect(existsSync(own)).toBe(false);
    expect(existsSync(path.join(dir, SIDECAR_RUNS_DIR, `${RUN_B}.bin`))).toBe(true);
    expect(readdirSync(path.join(dir, SIDECAR_RUNS_DIR))).toEqual([`${RUN_B}.bin`]);
    expect(await recordSidecar(dir, { pid: 5150, recoveryToken: "short", runId: RUN_A }, SEAL)).toBe("unsealed");
    expect(await recordSidecar(dir, { pid: 5150, recoveryToken: TOKEN, runId: "../escape" }, SEAL)).toBe("unsealed");
    expect(existsSync(own)).toBe(false);
  });

  it("without the credential store: no token on disk, no recovery, nothing killed", async () => {
    const dir = tempDir();
    const file = path.join(dir, SIDECAR_PID_FILE);
    for (const seal of [NO_SEAL, null, undefined]) {
      // an older record is removed rather than left readable
      writeFileSync(file, "left over");
      expect(await recordSidecar(dir, { pid: 5150, recoveryToken: TOKEN, runId: RUN_A }, seal)).toBe("unsealed");
      expect(existsSync(file)).toBe(false);
      expect(existsSync(path.join(dir, SIDECAR_RUNS_DIR))).toBe(false);
      await record(dir, 4242);
      expect(await stopStaleSidecar({
        dir, controlPort: 1, seal,
        probe: async () => { throw new Error("must not probe"); },
        portOwner: async () => { throw new Error("must not look up"); },
        kill: () => { throw new Error("must not kill"); },
      })).toBe("unsealed");
      expect(existsSync(file)).toBe(false);
    }
  });

  it("uses Electron safeStorage only where it truly encrypts, never a plain-text fallback", async () => {
    const calls = [];
    const store = (backend, available = true) => ({
      getSelectedStorageBackend: () => backend,
      isAsyncEncryptionAvailable: async () => available,
      encryptStringAsync: async (text) => { calls.push(text); return Buffer.from("x"); },
      decryptStringAsync: async () => ({ result: "{}" }),
    });
    expect(await safeStorageSeal(store("keychain"), "darwin").available()).toBe(true);
    expect(await safeStorageSeal(store("gnome_libsecret"), "linux").available()).toBe(true);
    expect(await safeStorageSeal(store("basic_text"), "linux").available()).toBe(false);
    expect(await safeStorageSeal(store("keychain", false), "darwin").available()).toBe(false);
    expect(await safeStorageSeal(undefined, "darwin").available()).toBe(false);
    // the person's own plain-text opt-in for keys does not reach this record
    const before = process.env.MURAGE_ALLOW_PLAINTEXT_SECRETS;
    process.env.MURAGE_ALLOW_PLAINTEXT_SECRETS = "1";
    try {
      expect(await safeStorageSeal(store("basic_text"), "linux").available()).toBe(false);
    } finally {
      if (before === undefined) delete process.env.MURAGE_ALLOW_PLAINTEXT_SECRETS; else process.env.MURAGE_ALLOW_PLAINTEXT_SECRETS = before;
    }
    expect(await safeStorageSeal(store("keychain"), "darwin").decrypt(Buffer.from("x"))).toBe("{}");
  });
});

describe("the port owner lookup", () => {
  it.skipIf(process.platform === "win32")("finds the real listener's pid with the OS tools on this machine", async () => {
    const port = await freePort();
    const listener = await sidecarStandIn(port, TOKEN);
    expect(await listeningPid(port)).toBe(listener.pid);
    if (process.platform === "linux") expect([...procListeningPids(port)]).toEqual([listener.pid]);
    // and nothing for a port nobody listens on
    expect(await listeningPid(await freePort())).toBeNull();
  });

  it("with no lookup tool and no /proc, names no one, so nothing is stopped", async () => {
    const missing = async () => "";
    const noProc = { readFile: () => { throw new Error("ENOENT"); }, readdir: () => { throw new Error("ENOENT"); }, readlink: () => { throw new Error("ENOENT"); } };
    for (const platform of ["linux", "darwin"]) expect(await listeningPid(8811, platform, missing, noProc)).toBeNull();
    const dir = tempDir();
    await record(dir, 4242);
    expect(await stopStaleSidecar({
      dir, controlPort: 8811, seal: SEAL, probe: async () => ({ status: 200, pid: 4242 }), requestStop: async () => false,
      portOwner: (port) => listeningPid(port, "linux", missing, noProc),
      kill: () => { throw new Error("must not kill"); },
    })).toBe("not-ours");
  });

  it("on Windows asks netstat.exe (no PowerShell) and takes the single owning pid of the listening row", async () => {
    const calls = [];
    const pid = await listeningPid(8811, "win32", async (command, args) => { calls.push([command, args.join(" ")]); return NETSTAT; });
    expect(pid).toBe(7340);
    expect(calls[0][0]).toMatch(/System32.netstat\.exe$/);
    expect(calls[0][1]).toBe("-ano -p tcp");
  });

  it("on Windows a Windows listener is replaced only through that lookup", async () => {
    const dir = tempDir();
    await record(dir, 4242);
    const kills = [];
    const portOwner = (port) => listeningPid(port, "win32", async () => NETSTAT);
    expect(await stopStaleSidecar({ dir, controlPort: 8811, seal: SEAL, probe: async () => ({ status: 200, pid: 7340 }), requestStop: async () => false, portOwner, isAlive: () => false, kill: (p, s) => kills.push([p, s]) })).toBe("stopped");
    expect(kills).toEqual([[7340, "SIGTERM"]]);
    await record(dir, 4242);
    kills.length = 0;
    // the recorded pid answers nothing on its own: the listener differs from what the sidecar reports
    expect(await stopStaleSidecar({ dir, controlPort: 8811, seal: SEAL, probe: async () => ({ status: 200, pid: 4242 }), requestStop: async () => false, portOwner, kill: (p, s) => kills.push([p, s]) })).toBe("not-ours");
    expect(kills).toEqual([]);
  });

  it("gives no answer when the OS names no listener or more than one", async () => {
    expect(await listeningPid(8811, "win32", async () => "")).toBeNull();
    expect(await listeningPid(8811, "win32", async () => NETSTAT + "  TCP    0.0.0.0:8811           0.0.0.0:0              LISTENING       11\r\n")).toBeNull();
    expect(await listeningPid(8811, "darwin", async () => "")).toBeNull();
    expect(await listeningPid(8811, "darwin", async () => "321\n")).toBe(321);
    expect(await listeningPid(8811, "linux", async (command) => command === "ss" ? "LISTEN 0 511 127.0.0.1:8811 0.0.0.0:* users:((\"node\",pid=999,fd=21))" : "")).toBe(999);
  });
});

/** A stand-in whose /state stalls until `release()` writes to its stdin, the way a
 * sidecar stuck in a slow write does; after that it answers like control.ts. */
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
const runRecord = (dir, runId) => path.join(dir, SIDECAR_RUNS_DIR, `${runId}.bin`);

describe("arbiter imgA: per-run sidecar records survive rollback and late cleanup, and only exact exit clears them", () => {
  it("F2: a rolled-back build deleting the legacy file loses nothing; the per-run record stays until the orphan's exact exit", async () => {
    const dir = tempDir();
    const port = await freePort();
    // crash before withdrawal: the orphan is up and recorded, and its probe stalls
    const orphan = await stallingStandIn(port, TOKEN);
    expect(await recordSidecar(dir, { pid: orphan.pid, recoveryToken: TOKEN, runId: RUN_A, startMark: processStartMark(orphan.pid) }, SEAL)).toBe("recorded");
    // the unmodified 1.0.25 algorithm on its legacy file: no answer, so it drops it
    expect(await stopStaleSidecar({ dir, controlPort: port, seal: SEAL, kill: () => { throw new Error("must not kill"); } })).toBe("not-ours");
    expect(existsSync(path.join(dir, SIDECAR_PID_FILE))).toBe(false);
    expect(existsSync(runRecord(dir, RUN_A))).toBe(true);
    // the revised build while the probe still stalls: unresolved, kept, nothing killed
    expect(await reconcileOrphanSidecars({ dir, controlPort: port, seal: SEAL, kill: () => { throw new Error("must not kill"); } }))
      .toEqual({ resolved: 0, unresolved: 1 });
    expect(existsSync(runRecord(dir, RUN_A))).toBe(true);
    expect(alive(orphan.pid)).toBe(true);
    // release the orphan and reopen with the revised build
    orphan.release();
    const exited = new Promise((resolve) => orphan.once("exit", resolve));
    expect(await reconcileOrphanSidecars({ dir, controlPort: port, seal: SEAL })).toEqual({ resolved: 1, unresolved: 0 });
    await exited;
    expect(alive(orphan.pid)).toBe(false);
    expect(existsSync(runRecord(dir, RUN_A))).toBe(false);
    expect(await answers(port)).toBe(false);
  }, 30_000);

  for (const order of ["issued before the successor records", "issued after the successor records"]) {
    it(`F3: a late cleanup of the old run (${order}) never erases the successor's record; restart stops the successor by its exact pid`, async () => {
      const dir = tempDir();
      const port = await freePort();
      let releaseDecrypt;
      const held = new Promise((resolve) => { releaseDecrypt = resolve; });
      const holdingSeal = { ...SEAL, decrypt: async (bytes) => { await held; return SEAL.decrypt(bytes); } };
      // the old run exited; its cleanup is late, with any decrypt held
      expect(await recordSidecar(dir, { pid: 4242, recoveryToken: OTHER_TOKEN, runId: RUN_A }, holdingSeal)).toBe("recorded");
      let lateForget = order.includes("before") ? forgetSidecar(dir, RUN_A) : null;
      // the successor starts, is recorded and publishes
      const successor = await sidecarStandIn(port, TOKEN);
      expect(await recordSidecar(dir, { pid: successor.pid, recoveryToken: TOKEN, runId: RUN_B, startMark: processStartMark(successor.pid) }, holdingSeal)).toBe("recorded");
      lateForget ??= forgetSidecar(dir, RUN_A);
      releaseDecrypt();
      await lateForget;
      // main crashes; the successor's record is still there
      expect(existsSync(runRecord(dir, RUN_B))).toBe(true);
      expect(existsSync(runRecord(dir, RUN_A))).toBe(false);
      // restart with remembered access off: the boot reconciliation alone stops it, by exact pid
      const exited = new Promise((resolve) => successor.once("exit", resolve));
      const kills = [];
      expect(await reconcileOrphanSidecars({ dir, controlPort: port, seal: SEAL, kill: (pid, signal) => kills.push([pid, signal]) }))
        .toEqual({ resolved: 1, unresolved: 0 });
      await exited;
      expect(kills).toEqual([]);
      expect(existsSync(runRecord(dir, RUN_B))).toBe(false);
      expect(await answers(port)).toBe(false);
    }, 30_000);
  }

  it("keeps a record whose process survives: stop accepted but not taken, kill refused, unreadable record or no store", async () => {
    const dir = tempDir();
    const port = await freePort();
    const stubborn = await sidecarStandIn(port, TOKEN, { stubborn: true });
    expect(await recordSidecar(dir, { pid: stubborn.pid, recoveryToken: TOKEN, runId: RUN_A, startMark: processStartMark(stubborn.pid) }, SEAL)).toBe("recorded");
    const signals = [];
    // agrees to stop, stays, and the kill does not take
    expect(await reconcileOrphanSidecars({ dir, controlPort: port, seal: SEAL, sleep: async () => {}, kill: (pid, signal) => signals.push([pid, signal]) }))
      .toEqual({ resolved: 0, unresolved: 1 });
    expect(signals).toEqual([[stubborn.pid, "SIGTERM"], [stubborn.pid, "SIGKILL"]]);
    expect(existsSync(runRecord(dir, RUN_A))).toBe(true);
    // the OS names someone else on the port: nothing is killed, the record stays
    expect(await reconcileOrphanSidecars({ dir, controlPort: port, seal: SEAL, sleep: async () => {}, portOwner: async () => 777, kill: () => { throw new Error("must not kill"); } }))
      .toEqual({ resolved: 0, unresolved: 1 });
    // no credential store, or a record it cannot open: kept, never probed
    for (const seal of [NO_SEAL, { ...SEAL, decrypt: async () => { throw new Error("locked"); } }]) {
      expect(await reconcileOrphanSidecars({ dir, controlPort: port, seal, probe: async () => { throw new Error("must not probe"); } }))
        .toEqual({ resolved: 0, unresolved: 1 });
      expect(existsSync(runRecord(dir, RUN_A))).toBe(true);
    }
    // this launch's own live run is never an orphan
    expect(await reconcileOrphanSidecars({ dir, controlPort: port, seal: SEAL, exclude: new Set([RUN_A]), probe: async () => { throw new Error("must not probe"); } }))
      .toEqual({ resolved: 0, unresolved: 0 });
    // the real OS lookup names the stand-in, so the real kill takes
    const exited = new Promise((resolve) => stubborn.once("exit", resolve));
    expect(await reconcileOrphanSidecars({ dir, controlPort: port, seal: SEAL })).toEqual({ resolved: 1, unresolved: 0 });
    await exited;
    expect(existsSync(runRecord(dir, RUN_A))).toBe(false);
  }, 30_000);

  it("checks the process generation after the listening PID lookup before signaling", async () => {
    const dir = tempDir(), port = await freePort();
    const orphan = await sidecarStandIn(port, TOKEN, { stubborn: true });
    const originalMark = "00ab-cd:1";
    await recordSidecar(dir, { pid: orphan.pid, recoveryToken: TOKEN, runId: RUN_A, startMark: originalMark }, SEAL);
    let mark = originalMark;
    const signals = [];
    const result = await (reconcileOrphanSidecars ?? stopStaleSidecar)({
      dir, controlPort: port, seal: SEAL,
      sleep: async () => {},
      startMarkOf: () => mark,
      portOwner: async () => { mark = "00ab-cd:2"; return orphan.pid; },
      kill: (pid, signal) => signals.push([pid, signal]),
    });
    expect(signals).toEqual([]);
    expect(result).toEqual({ resolved: 1, unresolved: 0 });
    expect(alive(orphan.pid)).toBe(true);
  });

  it("clears a record only on exact exit: a dead pid, or a pid that now belongs to a process with another start mark", async () => {
    const dir = tempDir();
    const recycled = stranger();
    await recordSidecar(dir, { pid: recycled.pid, recoveryToken: TOKEN, runId: RUN_A, startMark: "00ab-cd:1" }, SEAL);
    await recordSidecar(dir, { pid: recycled.pid, recoveryToken: TOKEN, runId: RUN_B, startMark: null }, SEAL);
    const quiet = { probe: async () => null, kill: () => { throw new Error("must not kill"); } };
    // RUN_A's start mark differs from the live process's: the recorded process is gone. RUN_B has no mark: kept.
    expect(await reconcileOrphanSidecars({ dir, controlPort: 1, seal: SEAL, startMarkOf: () => "00ab-cd:2", ...quiet })).toEqual({ resolved: 1, unresolved: 1 });
    expect(existsSync(runRecord(dir, RUN_A))).toBe(false);
    expect(existsSync(runRecord(dir, RUN_B))).toBe(true);
    expect(alive(recycled.pid)).toBe(true);
    expect(await reconcileOrphanSidecars({ dir, controlPort: 1, seal: SEAL, isAlive: () => false, ...quiet })).toEqual({ resolved: 1, unresolved: 0 });
    expect(readdirSync(path.join(dir, SIDECAR_RUNS_DIR))).toEqual([]);
    if (process.platform === "linux") expect(processStartMark(recycled.pid)).toMatch(/^[0-9a-f-]+:\d+$/);
  });

  it("an orphan only a pre-upgrade build recorded (legacy file alone) is stopped too, and its file goes only on exit", async () => {
    const dir = tempDir();
    const port = await freePort();
    const orphan = await stallingStandIn(port, TOKEN);
    await record(dir, orphan.pid);
    expect(await reconcileOrphanSidecars({ dir, controlPort: port, seal: SEAL })).toEqual({ resolved: 0, unresolved: 1 });
    expect(existsSync(path.join(dir, SIDECAR_PID_FILE))).toBe(true);
    orphan.release();
    const exited = new Promise((resolve) => orphan.once("exit", resolve));
    expect(await reconcileOrphanSidecars({ dir, controlPort: port, seal: SEAL })).toEqual({ resolved: 1, unresolved: 0 });
    await exited;
    expect(existsSync(path.join(dir, SIDECAR_PID_FILE))).toBe(false);
  }, 30_000);
});

describe("arbiter imgA F4: the boot reconciles before any early-return route, and every start joins it", () => {
  const main = readFileSync(new URL("./main.mjs", import.meta.url), "utf8");
  const companion = readFileSync(new URL("./companion.mjs", import.meta.url), "utf8");
  it("main starts the stop-only reconciliation right after taking the data owner, before the backup, update-wait and recovery returns", () => {
    const owner = main.indexOf("if (app.isPackaged) acquireDesktopDataOwner();");
    const reconcile = main.indexOf("void reconcileCompanionOrphans({ sidecarSeal: safeStorageSeal(safeStorage), log: slog });");
    expect(owner).toBeGreaterThan(0);
    expect(reconcile).toBeGreaterThan(owner);
    // no early return between the data owner and the reconciliation
    expect(main.slice(owner, reconcile)).not.toMatch(/return;/);
    for (const route of [
      'if(backupDispatch.blocked){showDesktopRecovery("BACKUP_REQUESTED");return;}',
      'if(backupDispatch.route==="offline"){',
      "const upgrade=backupScheduleHost?.pendingUpgrade();",
      'if (app.isPackaged && backupDispatch.route==="recovery") {',
      "secureCredentials = await loadSecureCredentials();",
    ]) {
      expect(main.indexOf(route), route).toBeGreaterThan(reconcile);
    }
    // not awaited: a recovery route never waits for it
    expect(main).not.toMatch(/await reconcileCompanionOrphans/);
  });

  it("a companion start joins the boot reconciliation and records its run before the sidecar gets any secret", () => {
    const start = companion.slice(companion.indexOf("async function start("));
    const join = start.indexOf("await bootReconciliation;");
    const fork = start.indexOf("utilityProcess.fork(");
    expect(join).toBeGreaterThan(0);
    expect(join).toBeLessThan(fork);
    const recorded = start.indexOf("await recorded;");
    expect(recorded).toBeGreaterThan(fork);
    expect(recorded).toBeLessThan(start.indexOf('sendLaunchSecretParent(child, "MURAGE_COMPANION_RECOVERY_TOKEN"'));
    expect(recorded).toBeLessThan(start.indexOf('sendLaunchSecretParent(child, "MURAGE_COMPANION_CONTROL_TOKEN"'));
    expect(companion).toMatch(/forgetSidecar\(sidecarDir, runId\)/);
    expect(companion).not.toMatch(/stopStaleSidecar/);
  });

  it("an advertising orphan from a crash is gone after the boot pass alone, with no start", async () => {
    const dir = tempDir();
    const port = await freePort();
    const orphan = await sidecarStandIn(port, TOKEN);
    await recordSidecar(dir, { pid: orphan.pid, recoveryToken: TOKEN, runId: RUN_A, startMark: processStartMark(orphan.pid) }, SEAL);
    expect(await answers(port)).toBe(true);
    const exited = new Promise((resolve) => orphan.once("exit", resolve));
    expect(await reconcileOrphanSidecars({ dir, controlPort: port, seal: SEAL })).toEqual({ resolved: 1, unresolved: 0 });
    await exited;
    expect(await answers(port)).toBe(false);
    expect(existsSync(runRecord(dir, RUN_A))).toBe(false);
  }, 30_000);
});
