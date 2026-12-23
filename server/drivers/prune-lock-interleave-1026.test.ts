// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// SR05 (SWEEP-1210 bricking), Astra pass 2 on eb80f46b1b: three takers of a left-over scope lease. A and B judge the same
// left-over; A removes it and takes the lease; B moved A's live lease aside, C took the lease in the vacant window, and A and C
// both held it (and A's release unlinked by path whatever lease was there). Astra pass 1 on 4cedc778a8: a breaker that claimed A's live
// lease, then saw A gone after A gave it back and exited, removed C's new lease by path. Taker B is stepped at every one of its calls on
// the lease files; at each combination of those points A takes, A gives back and exits, and C takes. No schedule may have two holders.
// The takers are three processes: the process identity answers for the taker running (its own pid, and which pids are still running).
import { existsSync, mkdirSync, mkdtempSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { recordOf } from "./process-identity.ts";
import { removeTempDirSync } from "../testing/cleanup.ts";

// Every call on a lease file reports to the schedule after it ran (the real file system does the work).
const step = vi.hoisted(() => ({ after: null as null | (() => void), noHardLinks: false }));
vi.mock("node:fs", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs")>();
  const wrapped: Record<string, unknown> = {};
  for (const name of ["writeFileSync", "linkSync", "unlinkSync", "renameSync", "statSync", "lstatSync", "readFileSync"] as const) {
    const call = real[name] as (...args: unknown[]) => unknown;
    wrapped[name] = (...args: unknown[]) => {
      // a drive with no hard links (exFAT, FAT32)
      if (name === "linkSync" && step.noHardLinks) throw Object.assign(new Error("EPERM: operation not permitted, link"), { code: "EPERM" });
      try { return call(...args); } finally { if (step.after && typeof args[0] === "string" && args[0].includes(".prune.lock")) step.after(); }
    };
  }
  return { ...real, ...wrapped, default: { ...real, ...wrapped } };
});

// The test setup has loaded the lease file already, with the plain file system: load it again under the stepped one.
let lease: typeof import("./scoped-cli-home.ts");
beforeAll(async () => { vi.resetModules(); lease = await import("./scoped-cli-home.ts"); });
const scopeLockPath = (root: string) => lease.scopeLockPath(root);
const actor = vi.hoisted(() => ({ on: false, current: 0, live: new Set<number>() }));
vi.mock("./process-identity.ts", async (importOriginal) => {
  const real = await importOriginal<typeof import("./process-identity.ts")>();
  return { ...real,
    ownProcessRecord: () => actor.on ? { pid: actor.current, id: `taker-${actor.current}` } : real.ownProcessRecord(),
    processRunning: (record: { pid: number; id: string | null }) => actor.on ? actor.live.has(record.pid) : real.processRunning(record) };
});
// each taker's own pid, as process.pid of that process
const realPid = process.pid;
Object.defineProperty(process, "pid", { configurable: true, enumerable: true, get: () => actor.on && actor.current ? actor.current : realPid });
afterAll(() => { Object.defineProperty(process, "pid", { configurable: true, enumerable: true, writable: false, value: realPid }); });
const A = 900_001, B = 900_002, C = 900_003;
const as = <T>(pid: number, run: () => T): T => { const was = actor.current; actor.current = pid; try { return run(); } finally { actor.current = was; } };

const dirs: string[] = [];
afterEach(() => { step.after = null; step.noHardLinks = false; actor.on = false; vi.restoreAllMocks(); for (const d of dirs.splice(0)) removeTempDirSync(d); });
/** A scope whose lease file is a left-over: empty, last written ten minutes ago (well past UNREADABLE_LEASE_STALE_MS). */
const leftOverScope = (): string => {
  const parent = mkdtempSync(join(tmpdir(), "sr05-3t-")); dirs.push(parent);
  const root = join(parent, "bot-x"); mkdirSync(root);
  writeFileSync(scopeLockPath(root), "");
  const at = (Date.now() - 10 * 60_000) / 1000;
  utimesSync(scopeLockPath(root), at, at);
  return root;
};

type Start = "a left-over" | "held by A";
const NEVER = -1;
/** B takes the lease; after B's call number `a` A takes, after `r` A gives it back and exits, after `c` C takes. The takes that
 *  succeeded while another taker held the lease, and B's number of stepped calls. */
function schedule(start: Start, a: number, r: number, c: number): { twice: string[]; calls: number } {
  const root = leftOverScope();
  actor.on = true; actor.live = new Set([A, B, C]);
  const holders = new Set<number>(), twice: string[] = [];
  const name = (pid: number) => ({ [A]: "A", [B]: "B", [C]: "C" })[pid] ?? String(pid);
  const take = (pid: number) => { if (as(pid, () => lease.leaseForTests.acquire(root))) { if (holders.size) twice.push(`${name(pid)} while ${[...holders].map(name).join("+")}`); holders.add(pid); } };
  const giveBack = (pid: number) => { if (!holders.has(pid)) return; as(pid, () => lease.leaseForTests.release(root)); holders.delete(pid); actor.live.delete(pid); };
  if (start === "held by A") take(A);
  let calls = 0;
  step.after = () => {
    calls++;
    const resume = step.after; step.after = null; // A and C run whole, as other processes between two of B's calls
    try { if (calls === a) take(A); if (calls === r) giveBack(A); if (calls === c) take(C); } finally { step.after = resume; }
  };
  try { take(B); } finally { step.after = null; actor.on = false; }
  return { twice, calls };
}

describe("SR05: a left-over lease taken by three takers at once still has one holder", () => {
  it.each([["hard links", "a left-over", false], ["hard links", "held by A", false], ["no hard links (exFAT)", "a left-over", true], ["no hard links (exFAT)", "held by A", true]] as const)("%s, lease %s at first: at every combination of points in B's take, A taking, A giving back and exiting, C taking: never two holders", (_drive, start: Start, noLinks) => {
    step.noHardLinks = noLinks;
    const { calls } = schedule(start, NEVER, NEVER, NEVER);
    expect({ stepped: calls > 0 }).toEqual({ stepped: true }); // setup: B's calls on the lease files are stepped
    const points = [...Array.from({ length: calls + 1 }, (_, i) => i + 1), NEVER];
    const twoHolders: string[] = [];
    for (const a of start === "held by A" ? [NEVER] : points) for (const r of points) for (const c of points) {
      const { twice } = schedule(start, a, r, c);
      if (twice.length) twoHolders.push(`A@${a} A-gone@${r} C@${c}: ${twice.join(", ")}`);
    }
    expect(twoHolders).toEqual([]);
  });

  it("giving the lease back never removes a lease that names another live process", () => {
    const root = leftOverScope();
    writeFileSync(scopeLockPath(root), JSON.stringify(recordOf(process.ppid)));
    lease.leaseForTests.release(root);
    expect(existsSync(scopeLockPath(root))).toBe(true);
  });

  it.each([["hard links", false], ["no hard links (exFAT)", true]] as const)("%s: a lease left by a holder that died (a crash), and a break left by a taker that died inside it, do not refuse the scope for good", (_drive, noLinks) => {
    step.noHardLinks = noLinks;
    const root = leftOverScope();
    writeFileSync(scopeLockPath(root), JSON.stringify({ pid: 2 ** 22 + 7, id: "gone" })); // a holder that is not running
    writeFileSync(`${scopeLockPath(root)}.break`, "");
    const now = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(now + 120_000);
    const tries = [lease.leaseForTests.acquire(root), lease.leaseForTests.acquire(root)];
    expect(tries).toContain(true);
  });
});
