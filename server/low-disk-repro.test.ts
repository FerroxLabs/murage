// SPDX-License-Identifier: AGPL-3.0-or-later
// R0 (boot tolerance, ACCEPTANCE.md row R0): the low-disk start on the real path. A real small filesystem (`--tmpfs /strict`, it-remote IT_DOCKER_EXTRA)
// holds the data dir; a ballast file on it takes the free space down before or during a real server start. Nothing is mocked: statfs, ENOSPC and
// SQLITE_FULL are the kernel's and SQLite's. Each leg asserts the property the fix must give (the start answers health and its data survives);
// at the base this row is the reproduction, at the fix head it is a guard.
// Runs only where /strict is a real mount (the it-remote tmpfs run); elsewhere it is skipped because there is no small filesystem to fill.
// HEADLESS ONLY: throwaway HOME under /strict and a probed port.
import { spawn, type ChildProcess } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, statfsSync, writeFileSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { waitForExit } from "./testing/cleanup.ts";
import { isLowDisk } from "./db-busy.ts";
import { RosterPostCommitError } from "./store.ts";
import { acquireDataDirLease, DataDirLeaseError } from "../electron/data-dir-lease.mjs";
import { freePortBlock } from "./testing/ports.ts";

const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
const STRICT = "/strict";
const MiB = 1024 * 1024;
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const onStrictMount = (() => { try { return readFileSync("/proc/mounts", "utf8").split("\n").some(line => line.split(" ")[1] === STRICT); } catch { return false; } })();
const free = () => { const s = statfsSync(STRICT); return s.bavail * s.bsize; };

interface Run { child: ChildProcess; out: () => string; merged: () => string; exited: () => number | null | undefined; signal: () => string | null }
function start(home: string, port: number, onFirstOutput?: () => void): Run {
  let stdout = "", stderr = "", merged = "", code: number | null | undefined, signal: string | null = null, fired = false;
  const child = spawn(process.execPath, [join(SERVER_DIR, "index.ts")], {
    windowsHide: true,
    cwd: join(SERVER_DIR, ".."),
    env: { ...(process.env.PATH ? { PATH: process.env.PATH } : {}), HOME: home, USERPROFILE: home, MURAGE_PORT: String(port), MURAGE_WEBHOOK_PORT: String(port + 1), MURAGE_ALLOW_DEV_DESKTOP_SECRET: "1" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const first = () => { if (!fired && onFirstOutput) { fired = true; onFirstOutput(); } };
  child.stdout!.on("data", chunk => { stdout += chunk; merged += chunk; first(); });
  child.stderr!.on("data", chunk => { stderr += chunk; merged += chunk; first(); });
  child.on("exit", (c, s) => { code = c; signal = s; });
  return { child, out: () => `${stdout}\n----stderr----\n${stderr}`, merged: () => merged, exited: () => code, signal: () => signal };
}
async function healthOk(port: number, deadlineMs: number, run: Run): Promise<boolean> {
  const deadline = Date.now() + deadlineMs;
  while (Date.now() < deadline) {
    if (run.exited() !== undefined) return false;
    try { if ((await fetch(`http://127.0.0.1:${port}/api/health`)).ok) return true; } catch { /* not up yet */ }
    await sleep(50);
  }
  return false;
}
/** Grows `file` until free space on /strict is at most `targetFree` bytes (0 = until ENOSPC at 1 MiB and then 4 KiB writes). */
function fillTo(file: string, targetFree: number): void {
  const fd = openSync(file, "a");
  try {
    for (const chunk of [MiB, 4096]) {
      const buf = Buffer.alloc(chunk, 1);
      for (;;) {
        const left = free() - targetFree;
        if (left <= 0 || (targetFree > 0 && chunk < MiB)) break;
        try { writeSync(fd, buf, 0, Math.min(chunk, Math.max(left, 1))); } catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOSPC") break; throw e; }
      }
    }
  } finally { closeSync(fd); }
}
const OWNER_COPY = "Your disk is almost full. Chats are read-only. Free some space, then restart Murage.";
const errorLines = (out: string) => out.split("\n").filter(line => /error|Error|ENOSPC|SQLITE_FULL|database or disk is full|DATABASE_BUSY|wal-recovery|uncaught|unhandled|^\s+at /.test(line)).slice(0, 30).join("\n");

// A run that mounts only a small filesystem of its own under /strict (the W1 LEASE row, selected by name) runs this block too.
const nestedStrictMount = (() => { try { return readFileSync("/proc/mounts", "utf8").split("\n").some(line => (line.split(" ")[1] ?? "").startsWith(`${STRICT}/`)); } catch { return false; } })();
describe.skipIf(!onStrictMount && !nestedStrictMount)("R0 low-disk start on a real small filesystem", () => {
  const runs: Run[] = [];
  afterAll(async () => {
    for (const run of runs) if (run.exited() === undefined) await waitForExit(run.child, { signal: "SIGTERM" });
    rmSync(join(STRICT, "r0"), { recursive: true, force: true });
  });

  /** A home with real data: a first start with ample space, two bots and a message through the API, then a clean stop. */
  async function fixture(leg: string, port: number): Promise<{ home: string; data: string; bots: number }> {
    rmSync(join(STRICT, "r0"), { recursive: true, force: true });
    const home = join(STRICT, "r0", leg); const data = join(home, ".murage"); mkdirSync(data, { recursive: true });
    writeFileSync(join(data, "config.json"), JSON.stringify({ instances: {} }));
    const first = start(home, port); runs.push(first);
    expect(await healthOk(port, 60_000, first), first.out().slice(-4000)).toBe(true);
    const secret = (await (await fetch(`http://127.0.0.1:${port}/api/desktop-secret`)).json()) as { secret: string };
    const headers = { "content-type": "application/json", "x-murage-surface": "desktop", "x-murage-surface-secret": secret.secret };
    for (const name of ["Fixture One", "Fixture Two"]) {
      const res = await fetch(`http://127.0.0.1:${port}/api/bots`, { method: "POST", headers, body: JSON.stringify({ name }) });
      console.log(`[R0 ${leg}] fixture POST /api/bots ${name} -> ${res.status}`);
    }
    const bots = ((await (await fetch(`http://127.0.0.1:${port}/api/bots?messages=0`, { headers })).json()) as { bots: unknown[] }).bots.length;
    await waitForExit(first.child, { signal: "SIGTERM" });
    return { home, data, bots };
  }
  async function desktopHeaders(port: number): Promise<Record<string, string>> {
    const secret = (await (await fetch(`http://127.0.0.1:${port}/api/desktop-secret`)).json()) as { secret: string };
    return { "content-type": "application/json", "x-murage-surface": "desktop", "x-murage-surface-secret": secret.secret };
  }
  /** What a read-only start shows: health's diskLow mode, the disk-low notices one owner event stream carries in 3 s, and a refused write. */
  async function readOnlyState(port: number) {
    const headers = await desktopHeaders(port);
    const diskLow = ((await (await fetch(`http://127.0.0.1:${port}/api/health`)).json()) as { diskLow?: { mode: string } }).diskLow?.mode;
    const controller = new AbortController();
    const res = await fetch(`http://127.0.0.1:${port}/api/events`, { headers, signal: controller.signal });
    const reader = res.body!.getReader(); const decoder = new TextDecoder(); let text = "";
    const timer = setTimeout(() => controller.abort(), 3_000);
    try { for (;;) { const { done, value } = await reader.read(); if (done) break; text += decoder.decode(value, { stream: true }); } } catch { /* aborted */ } finally { clearTimeout(timer); }
    type Notice = { kind: string; notification: { kind: string; id: string; body: string } };
    const notices = text.split("\n").filter(line => line.startsWith("data: ")).map(line => { try { return JSON.parse(line.slice(6)) as Notice; } catch { return null; } })
      .filter((frame): frame is Notice => frame?.kind === "notify" && frame.notification?.id === "disk.read-only-start")
      .map(frame => [frame.notification.kind, frame.notification.id, frame.notification.body]);
    const res2 = await fetch(`http://127.0.0.1:${port}/api/bots`, { method: "POST", headers, body: JSON.stringify({ name: "Refused" }) });
    return { diskLow, notices, refused: { status: res2.status, body: await res2.json() as unknown } };
  }
  function integrity(data: string): string {
    const db = new DatabaseSync(join(data, "messages.db"), { readOnly: true });
    try { return String((db.prepare("PRAGMA integrity_check").get() as { integrity_check: string }).integrity_check); } finally { db.close(); }
  }

  /** One leg: `squeeze` makes space scarce (before the start, or from inside it); then the start must answer health, and after the ballast goes a
   * plain start must answer health with the fixture intact. */
  async function leg(name: string, basePort: number, squeeze: { before?: number; duringTo?: number }) {
    const port = await freePortBlock([0, 1], basePort, 200);
    const { home, data, bots } = await fixture(name, port);
    const ballast = join(STRICT, "r0", `${name}.ballast`);
    if (squeeze.before !== undefined) fillTo(ballast, squeeze.before);
    const freeBefore = free();
    let freeAtFill = -1;
    const t0 = Date.now();
    const run = start(home, port, squeeze.duringTo === undefined ? undefined : () => { fillTo(ballast, squeeze.duringTo!); freeAtFill = free(); });
    runs.push(run);
    const ok = await healthOk(port, 60_000, run);
    const ms = Date.now() - t0;
    const exitAtCheck = run.exited();
    if (!ok && run.exited() === undefined) await waitForExit(run.child, { signal: "SIGTERM" });
    const out = run.out();
    console.log(`[R0 ${name}] free before start=${freeBefore} (${(freeBefore / MiB).toFixed(2)} MiB) free after mid-boot fill=${freeAtFill} health=${ok} after ${ms} ms exit=${exitAtCheck} signal=${run.signal()}`);
    console.log(`[R0 ${name}] error lines:\n${errorLines(out)}`);
    console.log(`[R0 ${name}] output tail:\n${out.slice(-3000)}`);
    if (ok) await waitForExit(run.child, { signal: "SIGTERM" });
    rmSync(ballast, { force: true });
    const check = integrity(data);
    const again = start(home, port); runs.push(again);
    const recovered = await healthOk(port, 60_000, again);
    const secret = recovered ? ((await (await fetch(`http://127.0.0.1:${port}/api/desktop-secret`)).json()) as { secret: string }).secret : "";
    const botsAfter = recovered ? ((await (await fetch(`http://127.0.0.1:${port}/api/bots?messages=0`, { headers: { "x-murage-surface": "desktop", "x-murage-surface-secret": secret } })).json()) as { bots: unknown[] }).bots.length : -1;
    console.log(`[R0 ${name}] after ballast removed: integrity=${check} health=${recovered} bots ${bots} -> ${botsAfter}`);
    if (again.exited() === undefined) await waitForExit(again.child, { signal: "SIGTERM" });
    expect({ startAnsweredHealth: ok, exit: exitAtCheck, integrity: check, recovered, botsAfter }, out.slice(-6000))
      .toEqual({ startAnsweredHealth: true, exit: undefined, integrity: "ok", recovered: true, botsAfter: bots });
    expect(existsSync(data)).toBe(true);
  }

  it("R0a free below the 64 MiB worker floor before the start", { timeout: 300_000 }, () => leg("floor", 19_811, { before: 40 * MiB }));
  it("R0b about 0 bytes free before the start", { timeout: 300_000 }, () => leg("zero", 19_831, { before: 0 }));
  // R0c (cl-1027-diskstart): the disk fills in the middle of the start and that same start still opens and stays open. Whatever write meets the full disk
  // first, A answers health, says the disk is low (read-only, or refusing when the fill landed after its last start write) and never ends by itself.
  // B (the next start, ballast STILL in place) answers health read-only with the notice and refuses a write with the owner copy, C (space freed) is a
  // normal start with the data intact. The row used to expect A to end 74; an app that opens is what the owner needs.
  // A guard, not base-RED proof: which write meets the full disk first depends on timing.
  it("R0c the disk fills to 0 during the start: it opens and stays open, the next start opens read-only", { timeout: 300_000 }, async () => {
    const name = "fill-zero";
    const port = await freePortBlock([0, 1], 19_851, 200);
    const { home, data, bots } = await fixture(name, port);
    // an existing chat: one message the store holds before the start that meets the full disk; after C it must still read by its text
    const seed = new DatabaseSync(join(data, "messages.db"));
    seed.exec(`INSERT INTO messages(thread_id,id,at,role,kind,text,json) VALUES ('thread-r0c','msg-r0c',1,'user','text','fixture message kept through a full disk',json_object('turnId','turn-r0c'))`);
    seed.exec("PRAGMA wal_checkpoint(TRUNCATE)"); seed.close();
    const ballast = join(STRICT, "r0", `${name}.ballast`);
    let freeAtFill = -1;
    const a = start(home, port, () => { fillTo(ballast, 0); freeAtFill = free(); }); runs.push(a);
    const aHealth = await healthOk(port, 60_000, a);
    // the runtime floor's verdict reaches health a moment after the fill: wait (15 s at most) for it, as the sweep rows do
    let aDiskLow: string | undefined;
    for (const until = Date.now() + 15_000; aHealth && !aDiskLow && Date.now() < until && a.exited() === undefined; await sleep(200))
      aDiskLow = await fetch(`http://127.0.0.1:${port}/api/health`).then(async r => ((await r.json()) as { diskLow?: { mode?: string } }).diskLow?.mode, () => undefined);
    const aOwnExit = a.exited();
    if (aOwnExit === undefined) await waitForExit(a.child, { signal: "SIGTERM" });
    const aOut = a.out();
    console.log(`[R0 ${name}] A free after fill=${freeAtFill} health=${aHealth} diskLow=${aDiskLow} own exit=${aOwnExit} exit=${a.exited()} signal=${a.signal()}\n${errorLines(aOut)}`);
    expect({ health: aHealth, ownExit: aOwnExit, saysSo: aDiskLow === "read-only" || aDiskLow === "refusing", endedInError: a.exited() === 1 }, aOut.slice(-6000))
      .toEqual({ health: true, ownExit: undefined, saysSo: true, endedInError: false });

    const b = start(home, port); runs.push(b);
    const bHealth = await healthOk(port, 60_000, b);
    const bState = bHealth ? await readOnlyState(port) : { diskLow: undefined, notices: [], refused: { status: 0, body: {} } };
    if (b.exited() === undefined) await waitForExit(b.child, { signal: "SIGTERM" });
    console.log(`[R0 ${name}] B free=${free()} health=${bHealth} exit=${b.exited()} ${JSON.stringify(bState)}\n${errorLines(b.out())}`);
    expect({ health: bHealth, ...bState }, b.out().slice(-6000)).toEqual({
      health: true, diskLow: "read-only", notices: [["disk-low", "disk.read-only-start", OWNER_COPY]],
      refused: { status: 503, body: { error: OWNER_COPY, code: "DATABASE_BUSY", reason: "read-only-start", retryable: false } },
    });

    rmSync(ballast, { force: true });
    const check = integrity(data);
    const c = start(home, port); runs.push(c);
    const cHealth = await healthOk(port, 60_000, c);
    const cDiskLow = cHealth ? ((await (await fetch(`http://127.0.0.1:${port}/api/health`)).json()) as { diskLow?: unknown }).diskLow : "no-health";
    const botsAfter = cHealth ? ((await (await fetch(`http://127.0.0.1:${port}/api/bots?messages=0`, { headers: await desktopHeaders(port) })).json()) as { bots: unknown[] }).bots.length : -1;
    if (c.exited() === undefined) await waitForExit(c.child, { signal: "SIGTERM" });
    const kept = new DatabaseSync(join(data, "messages.db"), { readOnly: true });
    const message = (() => { try { return (kept.prepare("SELECT text FROM messages WHERE id='msg-r0c'").get() as { text?: string } | undefined)?.text; } finally { kept.close(); } })();
    expect({ integrity: check, health: cHealth, diskLow: cDiskLow, botsAfter, message }, c.out().slice(-4000))
      .toEqual({ integrity: "ok", health: true, diskLow: undefined, botsAfter: bots, message: "fixture message kept through a full disk" });
    expect(existsSync(data)).toBe(true);
  });
  // W4 (LOWDISK-DESIGN rev3a T9): R0c on F0, a first-ever start (no data dir before start A) whose disk fills at its first output. Whatever A does, it
  // never ends with code 1; if it ended 74, B (ballast still in place) answers health read-only or ends 74 again; C (space freed) is a normal start.
  // A's first failing write is the atomic file writer (BrowserModeStorage under new Store): A says it turned read-only at that start write (DESIGN 6).
  it("W4 a first-ever start whose disk fills at its first output never ends with code 1", { timeout: 300_000 }, async () => {
    rmSync(join(STRICT, "r0"), { recursive: true, force: true });
    const home = join(STRICT, "r0", "first-ever"); mkdirSync(home, { recursive: true });
    const port = await freePortBlock([0, 1], 19_951, 200);
    const ballast = join(STRICT, "r0", "first-ever.ballast");
    const a = start(home, port, () => fillTo(ballast, 0)); runs.push(a);
    const aHealth = await healthOk(port, 60_000, a);
    const aState = aHealth ? (await readOnlyState(port)).diskLow : undefined;
    if (a.exited() === undefined) await waitForExit(a.child, { signal: "SIGTERM" });
    const aExit = aHealth ? "served" : a.exited();
    console.log(`[W4] A health=${aHealth} diskLow=${aState} exit=${a.exited()}\n${errorLines(a.out())}`);
    let bOutcome: unknown = "not-needed";
    if (aExit === 74) {
      const b = start(home, port); runs.push(b);
      const bHealth = await healthOk(port, 60_000, b);
      const bDiskLow = bHealth ? (await readOnlyState(port)).diskLow : undefined;
      if (b.exited() === undefined) await waitForExit(b.child, { signal: "SIGTERM" });
      bOutcome = bHealth ? bDiskLow : b.exited() === 74 ? 74 : `exit ${b.exited()}`;
      console.log(`[W4] B ${String(bOutcome)}\n${errorLines(b.out())}`);
    }
    rmSync(ballast, { force: true });
    const c = start(home, port); runs.push(c);
    const cHealth = await healthOk(port, 60_000, c);
    const cDiskLow = cHealth ? ((await (await fetch(`http://127.0.0.1:${port}/api/health`)).json()) as { diskLow?: unknown }).diskLow : "no-health";
    if (c.exited() === undefined) await waitForExit(c.child, { signal: "SIGTERM" });
    expect({ a: aExit === 74 || (aExit === "served" && aState === "read-only") ? "74-or-read-only" : `A ${String(aExit)} diskLow=${aState}`, switched: a.out().includes("[startup] low disk during start at start-write"),
      b: aExit === 74 ? (bOutcome === "read-only" || bOutcome === 74 ? "read-only-or-74" : bOutcome) : "not-needed" }, a.out().slice(-6000))
      .toEqual({ a: "74-or-read-only", switched: true, b: aExit === 74 ? "read-only-or-74" : "not-needed" });
    expect({ health: cHealth, diskLow: cDiskLow }, c.out().slice(-4000)).toEqual({ health: true, diskLow: undefined });
  });

  // W1 sweep rows (LOWDISK-DESIGN rev3a W1, a guard for the invariant, not base-RED proof): the fill lands 100, 300, 600 or 1000 ms after A's first
  // output. Whatever A meets, it ends 74, or answers health read-only with the notice, or, still running and answering, it met the full disk only
  // after it listened (not a start: the runtime floor's, failure path 6): health says the runtime floor is refusing, and its first full-disk failure,
  // if it logged one (a late fill is often refused before any write can fail), came after its listen line (A's own output in arrival order).
  // Never code 1, never a normal start whose start window met the full disk.
  for (const [i, delay] of [100, 300, 600, 1000].entries()) {
    it(`W1 sweep the disk fills ${delay} ms into the start: 74 or read-only, never 1`, { timeout: 300_000 }, async () => {
      const name = `sweep-${delay}`;
      const port = await freePortBlock([0, 1], 20_111 + i * 20, 200);
      await fixture(name, port);
      const ballast = join(STRICT, "r0", `${name}.ballast`);
      let filled = false;
      const a = start(join(STRICT, "r0", name), port, () => setTimeout(() => { fillTo(ballast, 0); filled = true; }, delay)); runs.push(a);
      const aHealth = await healthOk(port, 60_000, a);
      while (!filled && a.exited() === undefined) await sleep(50);
      // the runtime floor's verdict reaches health a moment after the fill: wait (15 s at most) for an exit or health refusing
      for (const until = Date.now() + 15_000; aHealth && Date.now() < until && a.exited() === undefined;) {
        const mode = await fetch(`http://127.0.0.1:${port}/api/health`).then(async r => ((await r.json()) as { diskLow?: { mode?: string } }).diskLow?.mode, () => undefined);
        if (mode === "refusing") break;
        await sleep(200);
      }
      const state = aHealth ? await readOnlyState(port).catch(() => undefined) : undefined; // a server that dies while it is read is classified below
      const ownExit = a.exited();
      if (a.exited() === undefined) await waitForExit(a.child, { signal: "SIGTERM" });
      rmSync(ballast, { force: true });
      const log = a.merged(), listenedAt = log.indexOf("murage server on http"), fullAt = log.search(/ENOSPC|database or disk is full|SQLITE_FULL/);
      // never 1 on any outcome: not on its own (ownExit) and not when the test stopped it (the final exit is only the test's SIGTERM or 74)
      const never1 = ownExit !== 1 && a.exited() !== 1;
      const outcome = !never1 ? `exit 1 (own ${ownExit} final ${a.exited()}) health ${aHealth} ${JSON.stringify(state)}`
        : a.exited() === 74 && !aHealth ? "74" : aHealth && state?.diskLow === "read-only" && state.notices.length === 1 ? "read-only"
        : aHealth && state !== undefined && ownExit === undefined && listenedAt >= 0 && state.diskLow === "refusing" && (fullAt < 0 || fullAt > listenedAt) ? "after-listen"
        : `exit ${a.exited()} own ${ownExit} health ${aHealth} listenedAt ${listenedAt} fullAt ${fullAt} ${JSON.stringify(state)}`;
      console.log(`[W1 sweep ${delay}] ${outcome} (own ${ownExit} final ${a.exited()} signal ${a.signal()})\n${errorLines(a.out())}`);
      expect(["74", "read-only", "after-listen"], a.out().slice(-4000)).toContain(outcome);
    });
  }
  // W1 site row on a filesystem out of INODES (LOWDISK-DESIGN rev3a W1 LEASE; CAUGHT is OPEN, q1025-lowdiskfix-r3/NEXT.md): the kernel answers ENOSPC to a new file while the bytes the
  // start check reads stay above its floor, so the start is a normal start and the first new file on that mount meets a real ENOSPC at a known site.
  // Each mount is its own small tmpfs (it-remote IT_DOCKER_EXTRA --tmpfs /strict/<name>:size=..,nr_inodes=..); elsewhere these rows are skipped.
  const mounted = (dir: string) => { try { return readFileSync("/proc/mounts", "utf8").split("\n").some(line => line.split(" ")[1] === dir); } catch { return false; } };
  /** Creates empty files in `dir` until its filesystem has no inode left (real ENOSPC); returns how many. */
  function useUpInodes(dir: string): number {
    mkdirSync(dir, { recursive: true });
    for (let n = 0; ; n++) { try { closeSync(openSync(join(dir, `i${n}`), "wx")); } catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOSPC") return n; throw e; } }
  }
  const LEASE_MOUNT = join(STRICT, "leasehome");
  // Site row LEASE (T4): the home (where the lease sits, beside the canonical data dir) and the data dir are one inode-limited mount. With every inode
  // used, the first new file of the start is the lease publication: the output names DataDirLeaseError (a row that never reached the lease is RED),
  // the start ends 74 with the 2a line. BASE RED: code 1. Stops at start A (T7 is row R0c).
  it.skipIf(!mounted(LEASE_MOUNT))("W1 LEASE a lease that cannot be written for lack of space ends 74, never 1", { timeout: 300_000 }, async () => {
    const port = await freePortBlock([0, 1], 20_211, 200);
    const data = join(LEASE_MOUNT, ".murage"); mkdirSync(data, { recursive: true });
    const first = start(LEASE_MOUNT, port); runs.push(first);
    expect(await healthOk(port, 60_000, first), first.out().slice(-4000)).toBe(true);
    await waitForExit(first.child, { signal: "SIGTERM" });
    const used = useUpInodes(join(LEASE_MOUNT, "inode-ballast"));
    const a = start(LEASE_MOUNT, port); runs.push(a);
    const aHealth = await healthOk(port, 60_000, a);
    if (a.exited() === undefined) await waitForExit(a.child, { signal: "SIGTERM" });
    const out = a.out();
    console.log(`[W1 LEASE] inodes used=${used} health=${aHealth} exit=${a.exited()}\n${errorLines(out)}`);
    rmSync(join(LEASE_MOUNT, "inode-ballast"), { recursive: true, force: true });
    expect({ leaseFrame: out.includes("DataDirLeaseError"), health: aHealth, exit: a.exited(), line: out.includes("[startup] the disk filled while Murage was starting; it will open read-only") }, out.slice(-6000))
      .toEqual({ leaseFrame: true, health: false, exit: 74, line: true });
  });
  it("R0d the disk crosses the 64 MiB floor during the start", { timeout: 300_000 }, () => leg("fill-floor", 19_871, { duringTo: 40 * MiB }));
  it("R0e about 1 MiB free before the start", { timeout: 300_000 }, () => leg("one-mib", 19_891, { before: MiB }));

  // R0f (q1025-bootlock, MAIN-RULING :14946): R0c with the fill landing at a known point. A plain node holder keeps messages.db's write lock in
  // exclusive mode (no -shm file), so the start parks in its boot wait (index.ts "boot-writer-wait", after the start mode was decided normal) and
  // says so; the disk fills to 0 there; the holder lets go; the wait's first lock must create -shm on a full disk (SQLITE_IOERR_SHMSIZE). The
  // start must still answer health (read-only), not end.
  it("R0f the disk fills while the start waits out another writer", { timeout: 300_000 }, async () => {
    const name = "fill-in-wait";
    const port = await freePortBlock([0, 1], 19_911, 200);
    const { home, data } = await fixture(name, port);
    const db = join(data, "messages.db");
    rmSync(`${db}-shm`, { force: true }); // nothing has the file open after the clean stop
    const holder = spawn(process.execPath, ["-e", `const { DatabaseSync } = require("node:sqlite"); const db = new DatabaseSync(${JSON.stringify(db)});
      db.exec("PRAGMA locking_mode=EXCLUSIVE"); db.exec("BEGIN IMMEDIATE"); db.exec("ROLLBACK"); console.log("held");
      process.stdin.on("data", () => { db.close(); process.exit(0); });`], { stdio: ["pipe", "pipe", "inherit"] });
    await new Promise<void>((resolve, reject) => { holder.stdout!.on("data", c => { if (String(c).includes("held")) resolve(); }); holder.on("exit", c => reject(new Error(`holder exited ${c}`))); });
    const ballast = join(STRICT, "r0", `${name}.ballast`);
    const run = start(home, port); runs.push(run);
    const waitDeadline = Date.now() + 60_000;
    while (!run.out().includes("waiting for another Murage to close") && run.exited() === undefined && Date.now() < waitDeadline) await sleep(50);
    const parked = run.out().includes("waiting for another Murage to close");
    fillTo(ballast, 0);
    const freeAtFill = free();
    holder.stdin!.write("go\n");
    await waitForExit(holder);
    const ok = await healthOk(port, 60_000, run);
    const exitAtCheck = run.exited();
    if (!ok && run.exited() === undefined) await waitForExit(run.child, { signal: "SIGTERM" });
    const out = run.out();
    console.log(`[R0 ${name}] parked=${parked} free after fill=${freeAtFill} health=${ok} exit=${exitAtCheck}\n${errorLines(out)}\n${out.slice(-3000)}`);
    if (ok) await waitForExit(run.child, { signal: "SIGTERM" });
    rmSync(ballast, { force: true });
    const again = start(home, port); runs.push(again);
    const recovered = await healthOk(port, 60_000, again);
    if (again.exited() === undefined) await waitForExit(again.child, { signal: "SIGTERM" });
    expect(parked, out.slice(-3000)).toBe(true);
    expect({ startAnsweredHealth: ok, exit: exitAtCheck, readOnlyAt: /low disk during start at boot-writer-wait/.test(out) }, out.slice(-6000))
      .toEqual({ startAnsweredHealth: true, exit: undefined, readOnlyAt: true });
    expect({ integrity: integrity(data), recovered }).toEqual({ integrity: "ok", recovered: true });
  });
});

// W2 (LOWDISK-DESIGN rev3a DESIGN 1, T5): low disk is still low disk inside a wrapper. Real errors from a full /strict, no hand-made codes:
// SQLite's SQLITE_FULL in RosterPostCommitError (`.original`, the R0c shape) and in `new Error(..., { cause })`, and a lease write's ENOSPC
// (DataDirLeaseError keeps only `.ioCause.errno`). A real SQLITE_BUSY wrapped the same ways is not low disk. Same file as R0 so it never fills
// /strict while another test file uses it.
describe.skipIf(!onStrictMount)("W2 isLowDisk follows wrapped errors", () => {
  const dir = join(STRICT, "w2");
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  const thrown = (run: () => unknown): unknown => { try { run(); } catch (error) { return error; } throw new Error("did not throw"); };

  it("W2 wrapped SQLITE_FULL and lease ENOSPC read as low disk; wrapped SQLITE_BUSY does not", { timeout: 120_000 }, () => {
    rmSync(dir, { recursive: true, force: true }); mkdirSync(join(dir, "lease"), { recursive: true });
    const file = join(dir, "w2.db");
    const db = new DatabaseSync(file); db.exec("PRAGMA journal_mode=DELETE; CREATE TABLE t(b BLOB)");
    const other = new DatabaseSync(file); other.exec("PRAGMA busy_timeout=0");
    db.exec("BEGIN IMMEDIATE");
    const busy = thrown(() => other.exec("INSERT INTO t VALUES (1)"));
    db.exec("ROLLBACK"); other.close();
    fillTo(join(dir, "ballast"), 0);
    const full = thrown(() => { for (;;) db.exec("INSERT INTO t VALUES (randomblob(1048576))"); });
    db.close();
    const lease = thrown(() => acquireDataDirLease(join(dir, "lease")));
    console.log(`[W2] free=${free()} full=${String(full)} errcode=${(full as { errcode?: number }).errcode} lease=${(lease as Error).name}/${(lease as { code?: string }).code} ioCause=${JSON.stringify((lease as { ioCause?: unknown }).ioCause)} busy=${(busy as { errcode?: number }).errcode}`);
    rmSync(join(dir, "ballast"), { force: true });
    expect({ fullRaw: isLowDisk(full), busyRaw: isLowDisk(busy), leaseClass: lease instanceof DataDirLeaseError, leaseIo: (lease as { ioCause?: { errno?: string } }).ioCause?.errno },
      "the raw errors are what the rows below wrap").toEqual({ fullRaw: true, busyRaw: false, leaseClass: true, leaseIo: "ENOSPC" });
    expect({
      rosterFull: isLowDisk(new RosterPostCommitError(full, [])),
      causeFull: isLowDisk(new Error("open failed", { cause: full })),
      causeRosterFull: isLowDisk(new Error("boot failed", { cause: new RosterPostCommitError(full, []) })),
      lease: isLowDisk(lease),
      causeLease: isLowDisk(new Error("lease failed", { cause: lease })),
      rosterBusy: isLowDisk(new RosterPostCommitError(busy, [])),
      causeBusy: isLowDisk(new Error("open failed", { cause: busy })),
      // NEXT.md 6 / FABLE M1: fs.watch reports the inotify watch limit as ENOSPC with syscall "watch" (libuv's shape; the limit is host-wide and cannot
      // be reached in the container, so this one error is built in that shape): not the disk.
      watchLimit: isLowDisk(Object.assign(new Error("ENOSPC: System limit for number of file watchers reached, watch '/fixture'"), { code: "ENOSPC", errno: -28, syscall: "watch" })),
    }).toEqual({ rosterFull: true, causeFull: true, causeRosterFull: true, lease: true, causeLease: true, rosterBusy: false, causeBusy: false, watchLimit: false });
  });
});
