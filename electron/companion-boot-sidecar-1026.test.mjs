// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// H184-A G/H through the real start and boot paths. A launch's companion run is
// on disk before the sidecar gets any secret, and the next launch's boot alone
// (main.mjs, before any route can return) stops the sidecar a crashed launch
// left listening. The sidecar is a real process on the control port; Electron,
// the entry resolver and the private origin are faked, as in
// companion-slowstart.test.mjs.
import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { SIDECAR_PID_FILE, SIDECAR_RUNS_DIR, safeStorageSeal } from "./companion-stale.mjs";

const freePort = () => new Promise((resolve) => {
  const server = createServer();
  server.listen(0, "127.0.0.1", () => { const { port } = server.address(); server.close(() => resolve(port)); });
});
process.env.MURAGE_CONTROL_PORT_OVERRIDE = String(await freePort());
const CONTROL_PORT = Number(process.env.MURAGE_CONTROL_PORT_OVERRIDE);

let userData = null;
let child = null;
vi.mock("electron", () => ({
  app: { isPackaged: false, getPath: () => userData, getAppPath: () => process.cwd(), getVersion: () => "1.0.26" },
  utilityProcess: { fork: () => child },
}));
vi.mock("./companion-entry.mjs", () => ({ resolveCompanionEntry: () => ({ entry: "/fake/companion/index.js", execArgv: [] }) }));
vi.mock("./companion-origin-gateway.mjs", () => ({
  createCompanionOriginEndpoint: () => ({ socketPath: "/fake/companion.sock" }),
  cleanupCompanionOriginEndpoint: () => {},
  companionOriginHealth: async () => true,
}));

/** Electron's safeStorage as the credential store on a Linux keyring: reversible, never the plain text. */
const safeStorage = {
  getSelectedStorageBackend: () => "gnome_libsecret",
  isAsyncEncryptionAvailable: async () => true,
  encryptStringAsync: async (text) => Buffer.from(`sealed:${Buffer.from(text).toString("base64").split("").reverse().join("")}`),
  decryptStringAsync: async (bytes) => {
    const text = bytes.toString();
    if (!text.startsWith("sealed:")) throw new Error("not sealed");
    return Buffer.from(text.slice(7).split("").reverse().join(""), "base64").toString();
  },
};

const processes = [];
const dirs = [];
afterEach(() => {
  for (const proc of processes.splice(0)) { try { proc.kill("SIGKILL"); } catch { /* gone */ } }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A real sidecar on the control port. It learns its control and recovery secrets only from the
 *  launch messages the desktop posts, answers 503 until it has them, and stops on a recovery stop. */
async function realSidecar() {
  const script = `
    const secrets = {};
    let buffered = "";
    process.stdin.on("data", (d) => {
      buffered += d;
      for (let at; (at = buffered.indexOf("\\n")) >= 0; buffered = buffered.slice(at + 1)) {
        const m = JSON.parse(buffered.slice(0, at)); secrets[m.name] = m.value;
      }
    });
    require("node:http").createServer((q, s) => {
      const send = (status, body) => { s.writeHead(status, { "content-type": "application/json" }); s.end(JSON.stringify(body)); };
      const control = secrets.MURAGE_COMPANION_CONTROL_TOKEN, recovery = secrets.MURAGE_COMPANION_RECOVERY_TOKEN;
      if (!control || !recovery) return send(503, { error: "starting" });
      const ok = q.headers["x-murage-control-token"] === control || q.headers["x-murage-recovery-token"] === recovery;
      if (ok && q.method === "GET" && q.url === "/state") return send(200, { pid: process.pid, port: 8810, devices: [], connectedDeviceIds: [], pairing: null });
      if (q.headers["x-murage-recovery-token"] === recovery && q.method === "POST" && q.url === "/recovery/stop") { send(202, { stopping: true }); setTimeout(() => process.exit(0), 50); return; }
      send(403, { error: "forbidden" });
    }).listen(${CONTROL_PORT}, "127.0.0.1", () => process.stdout.write("up\\n"));`;
  const proc = spawn(process.execPath, ["-e", script], { stdio: ["pipe", "pipe", "ignore"] });
  processes.push(proc);
  await new Promise((resolve, reject) => {
    proc.stdout.once("data", resolve);
    proc.once("exit", () => reject(new Error("sidecar exited early")));
  });
  const exited = new Promise((resolve) => proc.once("exit", () => resolve(true)));
  return { proc, exited };
}

/** What utilityProcess.fork hands back, backed by the real sidecar; `onSecret` sees every launch message. */
function forkedChild(proc, onSecret = () => {}) {
  return Object.assign(new EventEmitter(), {
    pid: proc.pid,
    stdout: null,
    stderr: new EventEmitter(),
    postMessage(message) { onSecret(message); proc.stdin.write(`${JSON.stringify(message)}\n`); },
    kill() { return proc.kill("SIGTERM"); },
  });
}

const recordsOnDisk = () => {
  let runs = [];
  try { runs = readdirSync(path.join(userData, SIDECAR_RUNS_DIR)); } catch { /* none yet */ }
  return runs.length + (existsSync(path.join(userData, SIDECAR_PID_FILE)) ? 1 : 0);
};

/** One launch of the desktop: a fresh companion module, as after a restart of the app. */
async function launchDesktop() {
  vi.resetModules();
  return import("./companion.mjs");
}

/** main.mjs's boot from taking the data owner up to the backup host, sliced from its source and run. */
function mainBoot(companion) {
  const source = readFileSync(new URL("./main.mjs", import.meta.url), "utf8");
  const from = 'else if (currentMenu) { currentMenu.append(new MenuItem({ label: "Help", submenu: [prepareStepBack25Item, prepareStepBackItem, prepareItem, prepareOlderItem] })); Menu.setApplicationMenu(currentMenu); }\n  }\n';
  const to = "  await initializeBackupScheduleHost();";
  const start = source.indexOf(from);
  const end = source.indexOf(to, start);
  if (start < 0 || end < 0) throw new Error("main.mjs boot anchors moved");
  return new Function("app", "acquireDesktopDataOwner", "initializeSentinelHost", "reconcileCompanionOrphans", "safeStorageSeal", "safeStorage", "slog", `
    return (async () => { ${source.slice(start + from.length, end)} })();`,
  )({ isPackaged: false }, () => {}, async () => {}, companion.reconcileCompanionOrphans, safeStorageSeal, safeStorage, () => {});
}

const options = () => ({ resourcesPath: "/fake/resources", harnessPort: 8799, companionToken: "t".repeat(64), sidecarSeal: safeStorageSeal(safeStorage), readyTimeoutMs: 10_000 });

describe("H184-A G/H: the companion run through the real start and boot paths", () => {
  it("a start records its run on disk before the sidecar is sent any secret", async () => {
    userData = mkdtempSync(path.join(tmpdir(), "murage-boot-sidecar-")); dirs.push(userData);
    const sidecar = await realSidecar();
    const recordsAtSecret = [];
    child = forkedChild(sidecar.proc, () => recordsAtSecret.push(recordsOnDisk()));
    const companion = await launchDesktop();
    const state = await companion.startCompanion(options());
    expect(state.error ?? null).toBeNull();
    expect(recordsAtSecret.length).toBeGreaterThanOrEqual(2);
    // the run is on disk at every secret: none was ever sent to an unrecorded sidecar
    expect(recordsAtSecret.filter((records) => records === 0)).toEqual([]);
  }, 30_000);

  it("after a crashed launch, the next launch's boot alone stops the sidecar it left listening", async () => {
    userData = mkdtempSync(path.join(tmpdir(), "murage-boot-sidecar-")); dirs.push(userData);
    const sidecar = await realSidecar();
    child = forkedChild(sidecar.proc);
    const crashed = await launchDesktop();
    expect((await crashed.startCompanion(options())).error ?? null).toBeNull();
    // The desktop dies here: nothing stops the sidecar and no exit is ever observed.
    const next = await launchDesktop();
    await mainBoot(next);
    const stopped = await Promise.race([sidecar.exited, new Promise((resolve) => setTimeout(() => resolve(false), 10_000))]);
    expect(stopped).toBe(true);
    // the boot's own pass, already running: this joins it rather than starting another
    await next.reconcileCompanionOrphans();
    // its run record goes with it (the legacy courtesy copy is a 1.0.25 reader's, and names a pid that is gone)
    expect(readdirSync(path.join(userData, SIDECAR_RUNS_DIR))).toEqual([]);
  }, 40_000);
});
