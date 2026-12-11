// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// SR05 (SWEEP-1210 bricking), Astra pass 2 on 5b2c117a2e: a break claim left by a breaker that died was dropped by its age and then
// removed by name. Taker B judged the dead claim old and paused; A dropped it, claimed afresh and judged the left-over lease; B removed
// A's fresh claim; C claimed, removed the left-over and took the lease; A then removed C's lease by name and took it too: two holders.
// Only that claim's file reads as two minutes old; every clock is the real one. A is a real second process (paused just before it removes the lease it judged); B and C are this process. Taker B is stepped at
// every one of its calls on the lease files; at each point A starts, then B finishes, then C takes, then A goes on.
import { spawn } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { removeTempDirSync } from "../testing/cleanup.ts";

// Every call on a lease file reports to the schedule after it ran (the real file system does the work).
const step = vi.hoisted(() => ({ after: null as null | (() => void), deadIno: -1 }));
vi.mock("node:fs", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs")>();
  const wrapped: Record<string, unknown> = {};
  for (const name of ["writeFileSync", "linkSync", "unlinkSync", "renameSync", "statSync", "lstatSync", "readFileSync", "existsSync"] as const) {
    const call = real[name] as (...args: unknown[]) => unknown;
    wrapped[name] = (...args: unknown[]) => {
      try {
        const out = call(...args);
        // the claim the dead breaker left reads as made two minutes ago (only that file; every clock is the real one)
        if (name === "lstatSync" && out && (out as { ino?: number }).ino === step.deadIno) return Object.assign(Object.create(Object.getPrototypeOf(out)), out, { ctimeMs: (out as { ctimeMs: number }).ctimeMs - DEAD_AGE_MS });
        return out;
      } finally { if (step.after && typeof args[0] === "string" && args[0].includes(".prune.lock")) step.after(); }
    };
  }
  return { ...real, ...wrapped, default: { ...real, ...wrapped } };
});

const DEAD_AGE_MS = vi.hoisted(() => 120_000);
let lease: typeof import("./scoped-cli-home.ts");
beforeAll(async () => { vi.resetModules(); lease = await import("./scoped-cli-home.ts"); });
const dirs: string[] = [];
const children: Array<ReturnType<typeof spawn>> = [];
afterEach(() => { step.after = null; step.deadIno = -1; });
afterAll(() => { for (const c of children) if (c.exitCode === null) c.kill("SIGKILL"); for (const d of dirs.splice(0)) removeTempDirSync(d); });

const pause = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const waitFor = (test: () => boolean, what: string) => {
  const until = Date.now() + 60_000;
  while (!test()) { if (Date.now() > until) throw new Error(`setup: ${what} never came`); pause(10); }
};

// Taker A, a process of its own: takes the lease as the scope setups do (a busy answer is tried once more); just before it removes
// the lease file it judged, it says so and waits for "go"; it then reports whether it holds the lease and stays alive until "exit".
const TAKER_A = `
import fs from "node:fs"; import { syncBuiltinESMExports } from "node:module";
const { LOCK, SIG, MOD, DEAD_INO, DEAD_AGE } = process.env; const realLstat = fs.lstatSync;
fs.lstatSync = (...args) => { const s = realLstat(...args); return s && String(s.ino) === DEAD_INO ? Object.assign(Object.create(Object.getPrototypeOf(s)), s, { ctimeMs: s.ctimeMs - Number(DEAD_AGE) }) : s; };
const realUnlink = fs.unlinkSync; let paused = false; const wait = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
fs.unlinkSync = (p, ...rest) => { if (!paused && p === LOCK) { paused = true; fs.writeFileSync(SIG + "/paused", ""); while (!fs.existsSync(SIG + "/go")) wait(5); } return realUnlink(p, ...rest); };
syncBuiltinESMExports();
const lease = await import(MOD);
const root = process.env.ROOT; const took = lease.leaseForTests.acquire(root) || lease.leaseForTests.acquire(root);
fs.writeFileSync(SIG + "/result", took ? "took" : "refused");
while (!fs.existsSync(SIG + "/exit")) wait(20);
`;

/** A scope whose lease file is a left-over (empty, ten minutes old) and whose break claim a breaker that died left behind. */
function leftOverScope(): { root: string; lock: string; sig: string; deadIno: number } {
  const parent = mkdtempSync(join(tmpdir(), "sr05-dc-")); dirs.push(parent);
  const root = join(parent, "bot-x"); mkdirSync(root);
  const lock = lease.scopeLockPath(root);
  writeFileSync(lock, "");
  const at = (Date.now() - 10 * 60_000) / 1000;
  utimesSync(lock, at, at);
  writeFileSync(`${lock}.break`, ""); // the dead breaker's claim
  const sig = join(parent, "sig"); mkdirSync(sig);
  return { root, lock, sig, deadIno: lstatSync(`${lock}.break`).ino };
}

const NEVER = -1;
/** B takes; after B's call number `a` taker A starts and runs until it is about to remove the lease it judged (or ends); B finishes;
 *  C takes; A goes on. The takers that hold the lease at the end, and B's number of stepped calls. */
async function schedule(a: number): Promise<{ holders: string[]; calls: number }> {
  const { root, lock, sig, deadIno } = leftOverScope();
  step.deadIno = deadIno;
  const holders: string[] = [];
  let calls = 0, started = false;
  const startA = () => {
    started = true;
    const child = spawn(process.execPath, ["--experimental-strip-types", "--no-warnings", "--input-type=module", "-e", TAKER_A], {
      env: { ...process.env, LOCK: lock, SIG: sig, ROOT: root, DEAD_INO: String(deadIno), DEAD_AGE: String(DEAD_AGE_MS), MOD: pathToFileURL(fileURLToPath(new URL("./scoped-cli-home.ts", import.meta.url))).href },
      stdio: ["ignore", "ignore", "inherit"],
    });
    children.push(child);
    waitFor(() => existsSync(join(sig, "paused")) || existsSync(join(sig, "result")), "taker A at its removal");
  };
  step.after = () => {
    calls++;
    const resume = step.after; step.after = null;
    try { if (calls === a) startA(); } finally { step.after = resume; }
  };
  try { if (lease.leaseForTests.acquire(root)) holders.push("B"); } finally { step.after = null; }
  if (lease.leaseForTests.acquire(root)) holders.push("C");
  if (started) {
    writeFileSync(join(sig, "go"), "");
    waitFor(() => existsSync(join(sig, "result")), "taker A's answer");
    if (readFileSync(join(sig, "result"), "utf8") === "took") holders.push("A");
    writeFileSync(join(sig, "exit"), "");
  }
  step.deadIno = -1;
  return { holders, calls };
}

describe("SR05: a break claim a dead breaker left is never dropped from under a live breaker", () => {
  it("at every point in B's take, A breaking the left-over and C taking: exactly one holder, never two", async () => {
    const { calls } = await schedule(NEVER);
    expect({ stepped: calls > 0 }).toEqual({ stepped: true }); // setup: B's calls on the lease files are stepped
    const notOne: string[] = []; // the left-over is broken and exactly one taker holds the lease
    for (const a of [NEVER, ...Array.from({ length: calls }, (_, i) => i + 1)]) {
      const { holders } = await schedule(a);
      if (holders.length !== 1) notOne.push(`A@${a}: ${holders.join("+") || "nobody"}`);
    }
    expect(notOne).toEqual([]);
  }, 300_000);
});
