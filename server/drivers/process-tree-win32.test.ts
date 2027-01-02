// The process-tree probes under a mocked win32: the process table comes from the
// app's native process list (stubbed here; no PowerShell starts), so warm Claude and
// Codex engines get a baseline on Windows, and a listing that fails or is cut
// off still means "never reuse". Working sets come from tasklist.exe /FO CSV /NH.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";

interface Native { pid: number; ppid: number; start: number; seq: number | null; exe: string | null; argv: string[] | null; mine: boolean | null }
const exec = vi.hoisted(() => ({
  native: null as null | Native[],           // null: the native list fails
  nativeReads: null as null | Array<Native[] | null>, // when set: what each read of the native list answers, in order (the last one repeats)
  nativeCount: 0,
  // when set: Date.now / performance.now, moved by each read of the native list. `holds`: the thread is held (both clocks move by
  // ms; the system clock also jumps by `step`) just before or just after the Nth sample of the SYSTEM clock.
  // `v8Wall` / `v8Steady`: when the JavaScript engine last looked at the system clock (what Date.now() is served from, see v8Now).
  clock: null as null | { wall: number; steady: number; readMs: number; steps: number[]; wallSamples: number; holds: Array<{ when: "before" | "after"; sample: number; ms: number; step?: number }>; v8Wall: number; v8Steady: number },
  // the system clock as the native addon reads it from the kernel (ms); unset: the real clock
  kernelNow: null as null | (() => number),
  // what is wrong with the addon's systemClock(): "absent" = an older build without the export; the others apply to its calls
  // number `from` (default: the first) to `until` (default: every later one)
  clockFault: null as null | { kind: "absent" | "nan" | "zero" | "throw"; from?: number; until?: number },
  clockCalls: 0, duringRead: null as null | (() => void), // duringRead: called inside a read of the native list, after the clocks moved
  tasklist: null as null | { error: unknown; stdout: string },
  calls: [] as Array<{ file: string; args: string[]; timeout?: number }>,
}));

vi.mock("node:child_process", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:child_process")>();
  return {
    ...real,
    execFile: (file: string, args: string[], opts: { timeout?: number }, cb: (error: unknown, stdout: string, stderr: string) => void) => {
      exec.calls.push({ file, args, timeout: opts?.timeout });
      const answer = exec.tasklist ?? { error: new Error("no stub"), stdout: "" };
      queueMicrotask(() => cb(answer.error, answer.stdout, ""));
      return {} as never;
    },
  };
});

vi.mock("../engine-exclusion.ts", async (importOriginal) => {
  const real = await importOriginal<typeof import("../engine-exclusion.ts")>();
  const systemClock = () => {
    const call = ++exec.clockCalls, fault = exec.clockFault;
    const ms = exec.kernelNow ? exec.kernelNow() : Date.now();
    if (fault && call >= (fault.from ?? 1) && call <= (fault.until ?? Infinity)) { if (fault.kind === "throw") throw new Error("no clock"); return fault.kind === "nan" ? Number.NaN : 0; }
    return (ms + 11_644_473_600_000) / 1000;
  };
  return { ...real, loadExclusionAddon: () => ({ ...(exec.clockFault?.kind === "absent" ? {} : { systemClock }), processes: () => {
    const list = exec.nativeReads ? exec.nativeReads[Math.min(exec.nativeCount, exec.nativeReads.length - 1)] ?? null : exec.native;
    // a read takes readMs on both clocks; steps[n] is what the SYSTEM clock alone jumps by during read n (negative: set back)
    if (exec.clock) { exec.clock.wall += exec.clock.readMs + (exec.clock.steps[exec.nativeCount] ?? 0); exec.clock.steady += exec.clock.readMs; exec.duringRead?.(); }
    exec.nativeCount += 1;
    if (!list) throw new Error("the process list could not be read");
    return list;
  } }) };
});

const { windowsMeasure } = await import("./warm-pool.ts");
const { argvIsServer, descendantBaseline, descendantIdentities, descendantPids, processLife, processParents, processParentsAndArgs, untrackedDescendants, untrackedIdentified, windowsClockWatch } = await import("./process-tree.ts");
const { claudeS2ProcessWitness, priorLives } = await import("./claude-s2-process-witness.ts");
const { rowsFromNative, parseTasklistMemory } = await import("./win-process-table.ts");

const realPlatform = Object.getOwnPropertyDescriptor(process, "platform")!;
beforeAll(() => { Object.defineProperty(process, "platform", { ...realPlatform, value: "win32" }); });
afterAll(() => { Object.defineProperty(process, "platform", realPlatform); });
afterEach(() => { exec.native = null; exec.nativeReads = null; exec.nativeCount = 0; exec.clock = null; exec.kernelNow = null; exec.clockFault = null; exec.clockCalls = 0; exec.duringRead = null; exec.tasklist = null; exec.calls = []; });

const FILETIME_EPOCH_OFFSET_MS = 11_644_473_600_000;
const ft = (ms: number) => String((ms + FILETIME_EPOCH_OFFSET_MS) * 10_000);
const MB = 1024 * 1024;
// [pid, ppid, creation ms, kernel creation order]. Without the fourth: the order an honest clock gives (the creation ms itself);
// no creation time, no order (both come from the same open of the process).
type Row = [number, number, number | null, (number | null)?];
const native = (rows: Row[]): Native[] => rows.map(([pid, ppid, ms, seq]) => ({ pid, ppid, start: ms === null ? 0 : (ms + FILETIME_EPOCH_OFFSET_MS) / 1000, seq: seq !== undefined ? seq : ms === null ? null : Math.round(ms), exe: "C:\\x\\p.exe", argv: [], mine: true }));
const tasklistOf = (rows: Row[]) => rows.map(([pid, , ms]) => `"p${pid}.exe","${pid}","Console","1","${ms === null ? "N/A" : `${(100 * 1024).toLocaleString("en-US")} K`}"`).join("\r\n") + "\r\n";
/** What the two sources answer for a set of rows. */
const listing = (rows: Row[], complete = true) => ({ rows, complete });
const answer = (l: { rows: Row[]; complete: boolean }, error: unknown = null) => {
  exec.native = l.complete && !error ? native(l.rows) : null;
  exec.tasklist = { error, stdout: tasklistOf(l.rows) };
};

const INIT = 1_800_000_000_000;
const ROOT = 100;
// the engine (100) with an MCP server (200) and its own child (201), all
// started before init; 300 is an unrelated process
const BEFORE: Array<[number, number, number | null]> = [
  [4, 0, null],
  [ROOT, 1, INIT - 10_000],
  [200, ROOT, INIT - 9_000],
  [201, 200, INIT - 8_500],
  [300, 1, INIT - 60_000],
];

describe("Windows process listing (mocked win32)", () => {
  it("starts no process at all for the tree probes (the native list is read in-process)", async () => {
    answer(listing(BEFORE));
    await descendantPids(ROOT);
    expect(exec.calls).toHaveLength(0);
  });

  it("the working-set read is tasklist.exe by absolute path with CSV and no header, never PowerShell", async () => {
    answer(listing(BEFORE));
    await windowsMeasure([ROOT]);
    expect(exec.calls).toHaveLength(1);
    expect(exec.calls[0]!.file).toMatch(/System32.tasklist\.exe$/);
    expect(exec.calls[0]!.args).toEqual(["/FO", "CSV", "/NH"]);
  });

  it("a listing yields a baseline for the warm engine (Claude: descendantBaseline)", async () => {
    answer(listing(BEFORE));
    expect(await descendantBaseline(ROOT, INIT)).toEqual(new Set([200, 201]));
  });

  it("a listing yields a baseline for the warm engine (Codex: descendantPids)", async () => {
    answer(listing(BEFORE));
    expect(await descendantPids(ROOT)).toEqual(new Set([200, 201]));
  });

  it("a process started after init is never part of the baseline", async () => {
    answer(listing([...BEFORE, [400, ROOT, INIT + 2_000]]));
    expect(await descendantBaseline(ROOT, INIT)).toEqual(new Set([200, 201]));
  });

  it("a new descendant after the baseline blocks reuse; the baseline alone does not", async () => {
    answer(listing(BEFORE));
    const baseline = (await descendantBaseline(ROOT, INIT))!;
    answer(listing(BEFORE));
    expect(await untrackedDescendants(ROOT, baseline)).toEqual(new Set());
    // a tool's background job (400) and its child (401), plus a worker an
    // MCP server left behind (202)
    answer(listing([...BEFORE, [400, ROOT, INIT + 5_000], [401, 400, INIT + 5_100], [202, 200, INIT + 6_000]]));
    expect(await untrackedDescendants(ROOT, baseline)).toEqual(new Set([400, 401, 202]));
  });

  it("listing failure, timeout or a cut-off answer means no baseline and no probe (never reuse)", async () => {
    answer(listing(BEFORE), Object.assign(new Error("spawn ENOENT"), { code: "ENOENT" }));
    expect(await descendantBaseline(ROOT, INIT)).toBeNull();
    answer(listing(BEFORE), Object.assign(new Error("timed out"), { killed: true, signal: "SIGKILL" }));
    expect(await descendantPids(ROOT)).toBeNull();
    answer(listing(BEFORE, false));
    expect(await untrackedDescendants(ROOT, new Set([200, 201]))).toBeNull();
    answer(listing(BEFORE, false));
    expect(await descendantIdentities(ROOT)).toBeNull();
  });

  it("identity probes (ACP) carry the creation time, so a recycled pid is new work", async () => {
    answer(listing(BEFORE));
    const ids = (await descendantIdentities(ROOT))!;
    expect(ids).toEqual(new Map([[200, `${ft(INIT - 9_000)}/${INIT - 9_000}`], [201, `${ft(INIT - 8_500)}/${INIT - 8_500}`]]));
    // pid 201 exited and Windows handed it to a new process
    answer(listing([...BEFORE.filter(([pid]) => pid !== 201), [201, 200, INIT + 7_000]]));
    const tree = (await untrackedIdentified(ROOT, ids))!;
    expect([...tree.fresh.keys()]).toEqual([201]);
    expect([...tree.alive.keys()]).toEqual([200]);
  });

  it("P15w ACP treats the same pid and timestamp with a different process sequence as new work", async () => {
    answer(listing(BEFORE));
    const baseline = (await descendantIdentities(ROOT))!;
    answer(listing([...BEFORE.filter(([pid]) => pid !== 201), [201, 200, INIT - 8_500, INIT + 100]]));
    const tree = await untrackedIdentified(ROOT, baseline);
    expect([...tree!.fresh.keys()]).toEqual([201]);
    expect([...tree!.alive.keys()]).toEqual([200]);
  });

  it("a stale parent link (the parent pid now belongs to a younger process) is not parentage", () => {
    // 500 was started by a long-gone process whose pid 200 now names the MCP
    // server, which started after 500 did
    const rows = rowsFromNative(native([[200, ROOT, INIT - 9_000], [500, 200, INIT - 30_000]]), null);
    expect(rows.find((row) => row.pid === 500)!.ppid).toBe(0);
    expect(rows.find((row) => row.pid === 200)!.ppid).toBe(ROOT);
  });
});

// The exact probe sequences the drivers run at a turn boundary on win32.
describe("warm reuse decision on mocked win32, per driver", () => {
  const settle = async (baseline: Set<number> | null, untracked: () => Promise<Set<number> | null>) => {
    if (!baseline) return "process probe has no baseline";
    const fresh = await untracked();
    if (!fresh) return "process probe unavailable";
    return fresh.size ? `child processes alive at settle (${fresh.size})` : "kept warm";
  };

  it("Claude (claude.ts: descendantBaseline at init, untrackedDescendants at settle)", async () => {
    answer(listing(BEFORE));
    const baseline = await descendantBaseline(ROOT, INIT);
    answer(listing(BEFORE));
    expect(await settle(baseline, () => untrackedDescendants(ROOT, baseline!))).toBe("kept warm");
    answer(listing([...BEFORE, [400, ROOT, INIT + 5_000]]));
    expect(await settle(baseline, () => untrackedDescendants(ROOT, baseline!))).toBe("child processes alive at settle (1)");
    answer(listing(BEFORE), new Error("the list is unavailable"));
    expect(await settle(await descendantBaseline(ROOT, INIT), async () => new Set())).toBe("process probe has no baseline");
  });

  it("Codex (codex.ts: descendantPids at spawn, untrackedDescendants at settle)", async () => {
    answer(listing(BEFORE));
    const baseline = await descendantPids(ROOT);
    answer(listing(BEFORE));
    expect(await settle(baseline, () => untrackedDescendants(ROOT, baseline!))).toBe("kept warm");
    answer(listing([...BEFORE, [400, ROOT, INIT + 5_000]]));
    expect(await settle(baseline, () => untrackedDescendants(ROOT, baseline!))).toBe("child processes alive at settle (1)");
    answer(listing(BEFORE), Object.assign(new Error("timed out"), { killed: true }));
    expect(await settle(await descendantPids(ROOT), async () => new Set())).toBe("process probe has no baseline");
  });

  it("an unrelated process tree (someone else's daemon) is never counted", async () => {
    // 300 is a foreign app-server with its own child 301: not below our engine
    answer(listing(BEFORE));
    const baseline = (await descendantBaseline(ROOT, INIT))!;
    answer(listing([...BEFORE, [301, 300, INIT + 5_000]]));
    expect(await untrackedDescendants(ROOT, baseline)).toEqual(new Set());
  });
});

describe("Windows listing hardening (review round)", () => {
  it("P1-1: a damaged tasklist answer rejects the whole table, a damaged row included", async () => {
    const good = tasklistOf(BEFORE);
    expect(parseTasklistMemory(good)).not.toBeNull();
    expect(parseTasklistMemory(good + "garbage row here\r\n")).toBeNull();
    expect(parseTasklistMemory(good.replace('"200"', '"x"'))).toBeNull();
    expect(parseTasklistMemory("")).toBeNull();
    answer(listing(BEFORE));
    exec.tasklist = { error: null, stdout: good + "garbage row here\r\n" };
    expect(await windowsMeasure([ROOT])).toBeNull();
  });

  it("a process that has ended but is still held open by a handle is not in the table", () => {
    const list = native(BEFORE);
    list[2]!.exe = "";
    expect(rowsFromNative(list, null).map((row) => row.pid)).not.toContain(200);
  });

  it("P1-2: a baseline pid reused by a new background child is not exempt", async () => {
    answer(listing(BEFORE));
    const baseline = (await descendantBaseline(ROOT, INIT))!;
    // MCP server 200 (and its child 201) exited; a tool's background job got pid 200
    answer(listing([[ROOT, 1, INIT - 10_000], [200, ROOT, INIT + 5_000], [300, 1, INIT - 60_000]]));
    expect(await untrackedDescendants(ROOT, baseline)).toEqual(new Set([200]));
    // the real MCP server (same pid AND start) is still exempt
    answer(listing(BEFORE));
    expect(await untrackedDescendants(ROOT, baseline)).toEqual(new Set());
  });

  it("P1-2: a baseline Set with no recorded identities exempts nothing on win32", async () => {
    answer(listing(BEFORE));
    expect(await untrackedDescendants(ROOT, new Set([200, 201]))).toEqual(new Set([200, 201]));
  });

  it("P1 (ACP): an unreadable creation time is no identity, so a recycled pid is never exempt", async () => {
    // baseline 200 had no readable start ("") and so does its pid's new owner
    answer(listing([[ROOT, 1, INIT - 10_000], [200, ROOT, null], [300, 1, INIT - 60_000]]));
    const tree = (await untrackedIdentified(ROOT, new Map([[200, ""]])))!;
    expect([...tree.fresh.keys()]).toEqual([200]);
    expect([...tree.alive.keys()]).toEqual([]);
  });

  it("P2-4: the working-set read is bounded below the Claude baseline wait (5 s)", async () => {
    answer(listing(BEFORE));
    await windowsMeasure([ROOT]);
    expect(exec.calls[0]!.timeout).toBeLessThan(5_000);
  });

  it("P2-5: an MCP server started 0.5 s before init is baseline even in init's own second", async () => {
    // init at x.700 s; the server started at x.200 s: same whole second
    const init = INIT + 700;
    const rows: Array<[number, number, number | null]> = [...BEFORE, [202, ROOT, init - 500], [203, ROOT, init + 100]];
    answer(listing(rows));
    const baseline = (await descendantBaseline(ROOT, init))!;
    expect(baseline).toEqual(new Set([200, 201, 202]));
    answer(listing(rows));
    expect(await untrackedDescendants(ROOT, baseline)).toEqual(new Set([203]));
  });
});

describe("warm pool resident size on mocked win32", () => {
  it("sums the working set of the engine's own tree from the same listing", async () => {
    answer(listing(BEFORE));
    expect(await windowsMeasure([ROOT])).toEqual(new Map([[ROOT, 300 * MB]]));
  });

  it("a failed listing, or a failed tasklist, leaves the size unknown", async () => {
    answer(listing(BEFORE), new Error("boom"));
    expect(await windowsMeasure([ROOT])).toBeNull();
    answer(listing(BEFORE));
    exec.tasklist = { error: new Error("tasklist failed"), stdout: "" };
    expect(await windowsMeasure([ROOT])).toBeNull();
  });
});

// S04 r3.5 R2 on Windows (q1024-warmmcp-fable; MAIN-RULING warmmcp: Windows reuse is built, the flag stays off until all three OSes
// pass). Entry: claudeS2ProcessWitness, the function the Claude driver's S2 barrier calls (claude.ts), which takes its ONE listing from
// processParents -> the native table. A parent link counts only when both creation times are known and the parent is older.
describe("S04 R2 process witness on mocked win32 (proven parent links only)", () => {
  const CLI = 100, WRAPPER = 210, SHIM = 211, OLD = 900;
  const base: Row[] = [[4, 0, null], [CLI, 1, INIT - 10_000], [300, 1, INIT - 60_000]];
  const report = (prior: number[] = []) => ({ shims: new Map([["memory", SHIM]]), prior: new Set(prior), priorKnown: true });
  // The listing compares creation times with the system clock: the clocks are the test's own here. The first read begins a
  // minute after init, every row's processes are older than that unless the row says otherwise.
  const NOW = INIT + 60_000;
  let clocks: Array<{ mockRestore: () => void }> = [];
  beforeEach(() => {
    // The JavaScript engine last looked at the system clock 30 s ago (see v8Now).
    exec.clock = { wall: NOW, steady: 5_000, readMs: 20, steps: [], wallSamples: 0, holds: [], v8Wall: NOW - 30_000, v8Steady: 5_000 - 30_000 };
    // the clocks as last looked at: these very readings. (The watch does not exist on the pre-fix sha; the rows must fail there on
    // their outcome, not here.)
    // From r11 on the watch also has a floor (only processes created after it are proven) and a heartbeat: here the app has been
    // looking, and sure of the clock, since an hour before init. (`setBack` is the pre-fix sha's field.)
    if (windowsClockWatch) Object.assign(windowsClockWatch, { offset: NOW - 5_000, at: 5_000, setBack: false, unsure: false, floor: INIT - 3_600_000, timer: null });
    const hold = (when: "before" | "after", sample: number) => {
      for (const h of exec.clock!.holds) if (h.when === when && h.sample === sample) { exec.clock!.wall += h.ms + (h.step ?? 0); exec.clock!.steady += h.ms; }
    };
    // Date.now() as the JavaScript engine serves it on Windows (review of 50a627e02e, High): the system time of its last look plus
    // the monotonic time since. It looks again only after a minute, or when the system clock is below that last look. So a clock
    // set back by less than the time since the last look is NOT in Date.now() for up to a minute.
    const v8Now = () => {
      const c = exec.clock!;
      if (c.wall < c.v8Wall || c.steady - c.v8Steady > 60_000) { c.v8Wall = c.wall; c.v8Steady = c.steady; }
      return c.v8Wall + (c.steady - c.v8Steady);
    };
    // One sample of the system clock, by either reader: `kernel` is what the native addon reads (the truth, and what creation
    // times are readings of), `engine` is what Date.now() answers at that same moment.
    const sample = () => {
      const n = ++exec.clock!.wallSamples;
      hold("before", n);
      const at = { kernel: exec.clock!.wall, engine: v8Now() };
      hold("after", n);
      return at;
    };
    exec.kernelNow = () => sample().kernel;
    clocks = [vi.spyOn(Date, "now").mockImplementation(() => sample().engine), vi.spyOn(performance, "now").mockImplementation(() => exec.clock!.steady)];
  });
  const stopHeartbeat = (watch: { timer?: ReturnType<typeof setInterval> | null } | undefined) => { if (watch?.timer) { clearInterval(watch.timer); watch.timer = null; } };
  afterEach(() => { stopHeartbeat(windowsClockWatch); for (const clock of clocks.splice(0)) clock.mockRestore(); });
  const rows: Array<{ name: string; table: Row[] | null; prior?: number[]; reuse: boolean }> = [
    { name: "the shim reaches the kept CLI through one wrapper, every link proven", table: [...base, [WRAPPER, CLI, INIT + 500], [SHIM, WRAPPER, INIT + 1_100]], reuse: true },
    { name: "the shim is the CLI's own child", table: [...base, [SHIM, CLI, INIT + 1_100]], reuse: true },
    { name: "the wrapper's pid now names a younger process than the shim", table: [...base, [WRAPPER, CLI, INIT + 2_000], [SHIM, WRAPPER, INIT + 1_100]], reuse: false },
    { name: "the wrapper's creation time is unknown", table: [...base, [WRAPPER, CLI, null], [SHIM, WRAPPER, INIT + 1_100]], reuse: false },
    { name: "the shim's creation time is unknown", table: [...base, [WRAPPER, CLI, INIT + 1_000], [SHIM, WRAPPER, null]], reuse: false },
    { name: "the kept CLI's creation time is unknown", table: [[4, 0, null], [CLI, 1, null], [SHIM, CLI, INIT + 1_100]], reuse: false },
    { name: "wrapper and shim were created in the same instant", table: [...base, [WRAPPER, CLI, INIT + 1_000], [SHIM, WRAPPER, INIT + 1_000]], reuse: false },
    { name: "the shim's parent is not in the listing", table: [...base, [SHIM, WRAPPER, INIT + 1_100]], reuse: false },
    { name: "an earlier generation's process is still listed", table: [...base, [SHIM, CLI, INIT + 1_100], [OLD, 1, INIT + 500]], prior: [OLD], reuse: false },
    { name: "an earlier generation's processes are gone", table: [...base, [SHIM, CLI, INIT + 1_100]], prior: [OLD], reuse: true },
    { name: "the native table could not be read", table: null, reuse: false },
  ];
  it.each(rows)("$name -> reuse $reuse", async ({ table, prior, reuse }) => {
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    onTestFinished(() => info.mockRestore());
    exec.native = table ? native(table) : null;
    expect(await claudeS2ProcessWitness(CLI, ["memory"], report(prior))).toBe(reuse);
  });

  // A busy PC gives a process number out again within minutes: the number of an earlier message's tool helper now names this message's
  // helper, or a stranger. Only the process itself is a leftover (its kernel creation order), and whatever cannot be told apart is one.
  const SEQ = { then: 5_001, now: 9_001 };
  const held = (seq: number | null, ms: number | null = INIT + 500) => new Set([processLife(rowsFromNative(native([[OLD, 1, ms, seq]]), null)[0])]);
  it.each([
    { name: "an earlier helper's number names a stranger now", pid: OLD, lives: held(SEQ.then), now: [OLD, 1, INIT + 900, SEQ.now] as Row, reuse: true },
    { name: "this message's own helper got an earlier helper's number", pid: SHIM, lives: held(SEQ.then), now: null, reuse: true },
    { name: "the earlier helper itself is alive", pid: OLD, lives: held(SEQ.then), now: [OLD, 1, INIT + 500, SEQ.then] as Row, reuse: false },
    { name: "the number had two earlier holders and the first is alive", pid: OLD, lives: new Set([...held(SEQ.then), ...held(7_001)]), now: [OLD, 1, INIT + 500, SEQ.then] as Row, reuse: false },
    { name: "who holds the number now cannot be read", pid: OLD, lives: held(SEQ.then), now: [OLD, 1, INIT + 900, null] as Row, reuse: false },
    { name: "who held it then was not recorded", pid: OLD, lives: undefined, now: [OLD, 1, INIT + 900, SEQ.now] as Row, reuse: false },
  ])("$name -> reuse $reuse", async ({ pid, lives, now, reuse }) => {
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    onTestFinished(() => info.mockRestore());
    exec.native = native([...base, [SHIM, CLI, INIT + 1_100], ...now ? [now] : []]);
    expect(await claudeS2ProcessWitness(CLI, ["memory"], { ...report([pid]), priorLives: new Map(lives ? [[pid, lives]] : []) })).toBe(reuse);
  });
  // Seen on a real Windows: the number went to a program whose times cannot be read. Only the engine's job tells it from a leftover.
  it.each([
    { name: "a program outside the engine's job", members: [SHIM], reuse: true },
    { name: "a program in the engine's job", members: [SHIM, OLD], reuse: false },
  ])("the number now names $name that cannot be read -> reuse $reuse", async ({ members, reuse }) => {
    exec.native = native([...base, [SHIM, CLI, INIT + 1_100], [OLD, 1, null]]);
    expect(await claudeS2ProcessWitness(CLI, ["memory"], { ...report([OLD]), priorLives: new Map([[OLD, held(SEQ.then)]]) }, undefined, () => members)).toBe(reuse);
  });
  it("every holder of a number over the messages stays known, and one unknown holder makes the number count alone", () => {
    const of = (entries: Array<[number, string]>, unknown: number[] = []) => ({ pids: new Set([...entries.map(([pid]) => pid), ...unknown]), lives: new Map(entries.map(([pid, life]) => [pid, new Set([life])])) });
    expect(priorLives(of([[1, "a"], [2, "a"]], [3]), of([[1, "b"], [3, "b"], [4, "b"]], [2])))
      .toEqual(new Map([[1, new Set(["a", "b"])], [4, new Set(["b"])]]));
  });

  // ASTRA n4:9432 (High, win-process-table.ts provenParents): one native listing is not one instant. It takes pid and parent pid from
  // a snapshot and reads each creation time afterwards, by pid; a pid that ended and was given out again in between pairs the OLD
  // process's parent with the NEW process's creation time, and "parent older than child" accepts it. The listing is now read twice
  // and a link counts only between processes both reads name with the same creation time. `reads` is what each read of the native
  // list answers, in order. Same entry as the rows above (claudeS2ProcessWitness, called by the driver's barrier at claude.ts).
  const LATER = INIT + 5_000;
  const recycled: Array<{ name: string; reads: Array<Row[] | null>; reuse: boolean }> = [
    { name: "the shim's pid was given out again inside a read: the old parent link carries the new process's creation time, and the next read shows its real parent",
      reads: [[...base, [SHIM, CLI, LATER]], [...base, [SHIM, 300, LATER]]], reuse: false },
    { name: "the shim's pid was given out again inside the second read: same parent link, another creation time",
      reads: [[...base, [SHIM, CLI, INIT + 1_100]], [...base, [SHIM, CLI, LATER]]], reuse: false },
    { name: "the wrapper's pid was given out again inside the second read, to a process still older than the shim",
      reads: [[...base, [WRAPPER, CLI, INIT + 500], [SHIM, WRAPPER, INIT + 1_100]], [...base, [WRAPPER, CLI, INIT + 550], [SHIM, WRAPPER, INIT + 1_100]]], reuse: false },
    { name: "the kept CLI's pid names another process in the second read",
      reads: [[...base, [SHIM, CLI, INIT + 1_100]], [[4, 0, null], [CLI, 1, INIT - 9_000], [300, 1, INIT - 60_000], [SHIM, CLI, INIT + 1_100]]], reuse: false },
    { name: "the first read does not name the shim at all",
      reads: [base, [...base, [SHIM, CLI, INIT + 1_100]]], reuse: false },
    { name: "the first read could not be completed",
      reads: [null, [...base, [SHIM, CLI, INIT + 1_100]]], reuse: false },
    { name: "the second read could not be completed",
      reads: [[...base, [SHIM, CLI, INIT + 1_100]], null], reuse: false },
    { name: "both reads name the same processes (control: the rule still lets a proven chain through)",
      reads: [[...base, [WRAPPER, CLI, INIT + 500], [SHIM, WRAPPER, INIT + 1_100]], [...base, [WRAPPER, CLI, INIT + 500], [SHIM, WRAPPER, INIT + 1_100], [777, 1, LATER]]], reuse: true },
  ];
  it.each(recycled)("pid recycling: $name -> reuse $reuse", async ({ reads, reuse }) => {
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    onTestFinished(() => info.mockRestore());
    exec.nativeReads = reads.map((table) => (table ? native(table) : null));
    expect(await claudeS2ProcessWitness(CLI, ["memory"], report())).toBe(reuse);
  });

  // ASTRA r10 pass 1 (High, win-process-table.ts sameLife): a creation time is a reading of the system clock. If that clock is set
  // back between the two reads, the pid's next holder can be created at the very same reading, and both reads then agree. Nothing
  // in the two tables differs in that case, so the rows below give both reads the SAME table and move only the clock: a link
  // counts only for a process created before (the clock at the first read, less the backward step measured across the reads,
  // less 50 ms). `steps` is what the system clock alone jumps by during each read; `age` is how long before the first read the
  // shim was created.
  // ASTRA r10 pass 2: the clock samples are not one instant either. `hold`: the thread is held between two samples (see exec.clock).
  type Hold = { when: "before" | "after"; sample: number; ms: number; step?: number };
  const clockRows: Array<{ name: string; age: number; steps: number[]; hold?: Hold; reuse: boolean }> = [
    { name: "set back 200 ms in read 2, thread held 200 ms before the closing clock sample, shim 100 ms old", age: 100, steps: [0, -200], hold: { when: "before", sample: 2, ms: 200 }, reuse: false },
    { name: "held 200 ms after the opening clock sample while the clock is set back 200 ms, shim 100 ms old", age: 100, steps: [], hold: { when: "after", sample: 1, ms: 200, step: -200 }, reuse: false },
    { name: "held 200 ms before the closing clock sample, clock not set, shim 100 ms old (control)", age: 100, steps: [], hold: { when: "before", sample: 2, ms: 200 }, reuse: true },
    { name: "set back 70 s inside the second read, shim 59 s old", age: 58_900, steps: [0, -70_000], reuse: false },
    { name: "set back 70 s inside the first read, shim 59 s old", age: 58_900, steps: [-70_000, 0], reuse: false },
    { name: "set back 2 s inside the second read, shim 1 s old", age: 1_000, steps: [0, -2_000], reuse: false },
    { name: "set back 2 s, shim 3 s old (control)", age: 3_000, steps: [0, -2_000], reuse: true },
    { name: "set back 20 s inside the second read, shim 10 s old (Date.now() does not show the step yet)", age: 10_000, steps: [0, -20_000], reuse: false },
    { name: "set back 20 s inside the first read, shim 10 s old (Date.now() does not show the step yet)", age: 10_000, steps: [-20_000, 0], reuse: false },
    { name: "not set, shim 10 ms old", age: 10, steps: [], reuse: false },
    { name: "not set, shim created after the first read began", age: -5, steps: [], reuse: false },
    { name: "not set, shim 1 s old (control)", age: 1_000, steps: [], reuse: true },
    { name: "set forward an hour, shim 1 s old (control)", age: 1_000, steps: [0, 3_600_000], reuse: true },
  ];
  it.each(clockRows)("system clock: $name -> reuse $reuse", async ({ age, steps, hold, reuse }) => {
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    onTestFinished(() => info.mockRestore());
    exec.clock!.steps = steps;
    if (hold) exec.clock!.holds = [hold];
    exec.native = native([...base, [SHIM, CLI, NOW - age]]);
    expect(await claudeS2ProcessWitness(CLI, ["memory"], report())).toBe(reuse);
  });

  // Fresh review of 57c7a8f233 (High, win-process-table.ts "parent older than child"): the clock is set back BEFORE the reads. The
  // wrapper that started the shim has ended; its pid now names a process created later, which reads OLDER than the shim because
  // the clock was set back in between. Both reads agree and both ends are older than the reads, so only the look at the clocks
  // (windowsClockWatch: system clock against monotonic, since the last look) can tell. `back`: how far the system clock fell
  // since the last look; `wait`: how long ago that look was. The allowance is 50 ms plus 0.1% of the wait.
  const LATER_WRAPPER: Row[] = [...base, [WRAPPER, CLI, NOW - 59_000], [SHIM, WRAPPER, NOW - 20_000]];
  const pass = (back: number, wait: number) => { exec.clock!.wall += wait - back; exec.clock!.steady += wait; };
  const history: Array<{ name: string; back: number; wait: number; reuse: boolean }> = [
    { name: "set back 60 s, last look 45 s ago", back: 60_000, wait: 45_000, reuse: false },
    { name: "set back 200 ms, last look 45 s ago", back: 200, wait: 45_000, reuse: false },
    { name: "70 ms behind, last look just now", back: 70, wait: 0, reuse: false },
    { name: "set back 20 s, last look 5 s ago (Date.now() does not show the step yet)", back: 20_000, wait: 5_000, reuse: false },
    { name: "set back 200 ms, last look 5 s ago (Date.now() does not show the step yet)", back: 200, wait: 5_000, reuse: false },
    { name: "70 ms behind, last look 45 s ago: drift (control)", back: 70, wait: 45_000, reuse: true },
    { name: "30 ms behind, last look just now: slack (control)", back: 30, wait: 0, reuse: true },
    { name: "not set back, last look 45 s ago (control)", back: 0, wait: 45_000, reuse: true },
  ];
  it.each(history)("clock history: $name -> reuse $reuse", async ({ back, wait, reuse }) => {
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    onTestFinished(() => info.mockRestore());
    pass(back, wait);
    exec.native = native(LATER_WRAPPER);
    expect(await claudeS2ProcessWitness(CLI, ["memory"], report())).toBe(reuse);
  });

  it("once the clock was seen set back, later listings stay cold for this app run", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    onTestFinished(() => info.mockRestore());
    pass(60_000, 45_000);
    exec.native = native(LATER_WRAPPER);
    expect(await processParents()).toBeNull();
    pass(0, 45_000);
    expect(await claudeS2ProcessWitness(CLI, ["memory"], report())).toBe(false);
  });

  // Review of 50a627e02e (High, process-tree.ts clock samples): every check above compared creation times with Date.now(), which
  // on Windows can run on the old time for up to a minute after the system clock is set back (v8Now above). The system clock is
  // now read from the kernel through the native addon (systemClock), the clock the creation times come from. The rows marked
  // "Date.now() does not show the step yet" above are that case; the rows below are the addon's side: no reading, no proof.
  // `fault`: what is wrong with systemClock(), and for which of its calls. Same entry (claudeS2ProcessWitness).
  const OLD_SHIM: Row[] = [...base, [SHIM, CLI, NOW - 20_000]];
  const source: Array<{ name: string; fault: { kind: "absent" | "nan" | "zero" | "throw"; from?: number; until?: number } | null; steps?: number[]; reuse: boolean }> = [
    { name: "the addon has no systemClock export (an older build)", fault: { kind: "absent" }, reuse: false },
    { name: "the addon's clock answers something that is not a number", fault: { kind: "nan" }, reuse: false },
    { name: "the addon's clock answers 0", fault: { kind: "zero" }, reuse: false },
    { name: "the addon's clock fails", fault: { kind: "throw" }, reuse: false },
    { name: "the opening reading of the clock fails, the closing one answers", fault: { kind: "throw", until: 1 }, reuse: false },
    { name: "the closing reading of the clock fails", fault: { kind: "throw", from: 2 }, reuse: false },
    { name: "the closing reading is not a number, and the clock was set back 30 s in read 2", fault: { kind: "nan", from: 2 }, steps: [0, -30_000], reuse: false },
    { name: "the addon's clock answers both times (control)", fault: null, reuse: true },
  ];
  it.each(source)("clock source: $name -> reuse $reuse", async ({ fault, steps, reuse }) => {
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    onTestFinished(() => info.mockRestore());
    exec.clockFault = fault;
    if (steps) exec.clock!.steps = steps;
    exec.native = native(OLD_SHIM);
    expect(await claudeS2ProcessWitness(CLI, ["memory"], report())).toBe(reuse);
  });

  it("seen through the kernel's clock while Date.now() still runs on the old time, and it stays cold after Date.now() catches up", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    onTestFinished(() => info.mockRestore());
    pass(20_000, 5_000);
    exec.native = native(LATER_WRAPPER);
    expect(await processParents()).toBeNull();
    pass(0, 90_000);
    expect(await claudeS2ProcessWitness(CLI, ["memory"], report())).toBe(false);
  });

  // ASTRA r11 precheck on 77aefa956a (High, process-tree.ts the watch's allowance): the allowance grew with the time since the
  // last look (50 ms + 0.1% of it), so after four hours without a look a clock set back 10 s was inside it, and the wrapper's pid,
  // given to a later process that reads older than the shim, passed. A look now says nothing across more than 60 s; a heartbeat
  // looks every 15 s; and after a look that cannot vouch for the clock only processes created afterwards are proven.
  const idle: Array<{ name: string; back: number; wait: number; reuse: boolean }> = [
    { name: "set back 10 s after 4 h without a look (the heartbeat did not run)", back: 10_000, wait: 4 * 3_600_000, reuse: false },
    { name: "set back 100 ms after 61 s without a look", back: 100, wait: 61_000, reuse: false },
    { name: "not set back, 59 s without a look (control)", back: 0, wait: 59_000, reuse: true },
  ];
  it.each(idle)("idle: $name -> reuse $reuse", async ({ back, wait, reuse }) => {
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    onTestFinished(() => info.mockRestore());
    pass(back, wait);
    // the shim was created 2 s ago by today's clock; the process that now has its wrapper's pid reads older than the shim
    exec.native = native([...base, [WRAPPER, CLI, exec.clock!.wall - 2_000 - Math.max(back / 2, 500)], [SHIM, WRAPPER, exec.clock!.wall - 2_000]]);
    expect(await claudeS2ProcessWitness(CLI, ["memory"], report())).toBe(reuse);
  });

  // ASTRA r11 precheck pass 3 on c2b5d03e49 (High, process-tree.ts the look's allowance): a look cannot see every set-back. 59 s
  // after the last look the clock has gained 58 ms on its own and is then set back 145 ms: the look measures a fall of 87 ms,
  // inside its allowance (50 ms + 0.1% of 59 s). The wrapper that started the shim has ended, and the process that took its pid
  // 30 ms after the shim was created reads 115 ms OLDER than the shim. Both reads agree, both ends are older than the reads and
  // younger than the floor. A parent must now read older than its child by more than the largest fall the looks can miss
  // (WINDOWS_PARENT_MARGIN_MS, 322 ms). `gain`/`back`: what the system clock did since the last look, `wait` ago; `older`: by how
  // much the process holding the wrapper's pid reads older than the shim. Same entry (claudeS2ProcessWitness).
  const unseen: Array<{ name: string; gain: number; back: number; wait: number; older: number; reuse: boolean }> = [
    { name: "gained 58 ms then set back 145 ms, 59 s since the last look; the wrapper's pid reads 115 ms older than the shim", gain: 58, back: 145, wait: 59_000, older: 115, reuse: false },
    { name: "gained 58 ms then set back 145 ms; the wrapper's pid reads 322 ms older than the shim (the margin itself)", gain: 58, back: 145, wait: 59_000, older: 322, reuse: false },
    { name: "clock not set; a wrapper that reads 100 ms older than its shim is not proven (the cost of the margin)", gain: 0, back: 0, wait: 5_000, older: 100, reuse: false },
    { name: "gained 58 ms then set back 145 ms; the wrapper reads 323 ms older than the shim (control)", gain: 58, back: 145, wait: 59_000, older: 323, reuse: true },
    { name: "clock not set; the wrapper reads 323 ms older than its shim (control)", gain: 0, back: 0, wait: 5_000, older: 323, reuse: true },
  ];
  it.each(unseen)("unseen set-back: $name -> reuse $reuse", async ({ gain, back, wait, older, reuse }) => {
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    onTestFinished(() => info.mockRestore());
    pass(back - gain, wait);
    exec.native = native([...base, [WRAPPER, CLI, exec.clock!.wall - 2_000 - older], [SHIM, WRAPPER, exec.clock!.wall - 2_000]]);
    expect(await claudeS2ProcessWitness(CLI, ["memory"], report())).toBe(reuse);
  });

  // The same finding, its class: MANY set-backs, each inside one look's allowance. Measured against the look before alone, each
  // is forgiven in turn and they add up to any size, past the margin too. The look now measures against the highest the clock
  // stood at any look since the last unsure one, less the drift allowed since. `back`: how far the clock is set back before each
  // look; `looks` of them, `every` ms apart; the process that has the wrapper's pid reads 2 s older than the shim.
  const creep: Array<{ name: string; back: number; looks: number; every: number; reuse: boolean }> = [
    { name: "set back 40 ms before each of six looks a second apart (240 ms in all)", back: 40, looks: 6, every: 1_000, reuse: false },
    { name: "set back 30 ms before each of two looks a second apart (60 ms in all)", back: 30, looks: 2, every: 1_000, reuse: false },
    { name: "the clock runs 0.09% slow across twenty looks 15 s apart: drift, 270 ms in all (control)", back: 13.5, looks: 20, every: 15_000, reuse: true },
    { name: "set back 40 ms before one look (control)", back: 40, looks: 1, every: 1_000, reuse: true },
  ];
  it.each(creep)("set-backs that add up: $name -> reuse $reuse", async ({ back, looks, every, reuse }) => {
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    onTestFinished(() => info.mockRestore());
    exec.native = native(base);
    for (let look = 1; look < looks; look++) { pass(back, every); await processParents(); }
    pass(back, every);
    exec.native = native([...base, [WRAPPER, CLI, exec.clock!.wall - 4_000], [SHIM, WRAPPER, exec.clock!.wall - 2_000]]);
    expect(await claudeS2ProcessWitness(CLI, ["memory"], report())).toBe(reuse);
  });

  it("the heartbeat keeps looking while the app is idle, so five idle minutes cost nothing", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    onTestFinished(() => { stopHeartbeat(windowsClockWatch); vi.useRealTimers(); info.mockRestore(); });
    exec.native = native(OLD_SHIM);
    expect(await claudeS2ProcessWitness(CLI, ["memory"], report())).toBe(true); // the first listing starts the heartbeat
    for (let beat = 0; beat < 20; beat++) { pass(0, 15_000); vi.advanceTimersByTime(15_000); }
    expect(await claudeS2ProcessWitness(CLI, ["memory"], report())).toBe(true);
  });

  // After an unsure look: what was there stays unproven, what is created afterwards is proven again (no restart needed).
  const CLI2 = 400, SHIM2 = 411;
  const report2 = () => ({ shims: new Map([["memory", SHIM2]]), prior: new Set<number>(), priorKnown: true });
  it("after the clock was seen set back, the processes from before stay cold and a kept CLI and shim created afterwards are proven", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    onTestFinished(() => info.mockRestore());
    pass(60_000, 45_000);
    exec.native = native(LATER_WRAPPER);
    expect(await claudeS2ProcessWitness(CLI, ["memory"], report())).toBe(false);
    pass(0, 30_000);
    const later: Row[] = [...LATER_WRAPPER, [CLI2, 1, exec.clock!.wall - 20_000], [SHIM2, CLI2, exec.clock!.wall - 10_000]];
    exec.native = native(later);
    expect(await claudeS2ProcessWitness(CLI, ["memory"], report())).toBe(false);
    expect(await claudeS2ProcessWitness(CLI2, ["memory"], report2())).toBe(true);
  });

  it("the clock is set back again while the listing after an unsure look is read: that listing sets no floor", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => {}); vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    onTestFinished(() => { stopHeartbeat(windowsClockWatch); vi.useRealTimers(); info.mockRestore(); });
    pass(60_000, 45_000);
    exec.clock!.steps = [-5_000]; exec.duringRead = () => vi.advanceTimersByTime(15_000); // set back during the one listing this call reads, and the heartbeat looks right after
    exec.native = native(LATER_WRAPPER);
    expect(await processParents()).toBeNull();
    exec.clock!.steps = []; exec.duringRead = null;
    pass(0, 30_000);
    // created after that listing, before the next one: had that listing set a floor, these would count now
    exec.native = native([...LATER_WRAPPER, [CLI2, 1, exec.clock!.wall - 20_000], [SHIM2, CLI2, exec.clock!.wall - 10_000]]);
    expect(await claudeS2ProcessWitness(CLI2, ["memory"], report2())).toBe(false);
  });

  // A fresh app run: process-tree.ts loaded afresh on (mocked) Windows. Its first look has no look before it.
  it("a fresh app run: the first look proves nothing about the processes already there; a kept CLI and shim created after it are proven", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    vi.resetModules();
    const fresh = await import("./claude-s2-process-witness.ts");
    const tree = await import("./process-tree.ts");
    onTestFinished(() => { stopHeartbeat(tree.windowsClockWatch); info.mockRestore(); });
    exec.native = native(OLD_SHIM);
    expect(await fresh.claudeS2ProcessWitness(CLI, ["memory"], report())).toBe(false);
    pass(0, 30_000);
    exec.native = native([...OLD_SHIM, [CLI2, 1, exec.clock!.wall - 20_000], [SHIM2, CLI2, exec.clock!.wall - 10_000]]);
    expect(await fresh.claudeS2ProcessWitness(CLI, ["memory"], report())).toBe(false);
    expect(await fresh.claudeS2ProcessWitness(CLI2, ["memory"], report2())).toBe(true);
  });

  it("a link is listed only between processes that two reads in a row both name with the same creation time", async () => {
    exec.nativeReads = [
      native([...base, [SHIM, CLI, INIT + 1_100], [212, CLI, INIT + 1_200], [213, CLI, INIT + 1_300]]),
      native([...base, [SHIM, CLI, INIT + 1_100], [212, CLI, LATER], [214, CLI, INIT + 1_400]]),
    ];
    expect(await processParents()).toEqual(new Map([[4, 0], [CLI, 0], [300, 0], [SHIM, CLI], [212, 0], [214, 0]]));
    expect(exec.nativeCount).toBe(2);
  });

  it("the listing names every running process, with a parent only where the link is proven", async () => {
    exec.native = native([...base, [WRAPPER, CLI, null], [SHIM, WRAPPER, INIT + 1_100], [212, CLI, INIT + 1_200]]);
    expect(await processParents()).toEqual(new Map([[4, 0], [CLI, 0], [300, 0], [WRAPPER, 0], [SHIM, 0], [212, CLI]]));
  });

  // ASTRA r12 precheck pass 1 on 1519f4d2cc (High, process-tree.ts the closing sample): the closing sample measured only the NET
  // change of the clock across the two reads. The clock is set back 500 ms right after the opening look; 10 ms later a process
  // takes the dead wrapper's pid and is stamped 490 ms before the look; the app is then held for 500 s inside the reads while
  // the clock drifts back up by those 500 ms (0.1%). Net change nothing; the shim (100 ms before the look) and the newcomer both
  // read older than the look, the newcomer 390 ms older than the shim, past the margin. The cutoff now also moves back by the
  // drift the reads allow. `back`: the step right after the opening look; `held`: how long the app is held before the closing
  // sample, the clock gaining `back` meanwhile; times are ms before the opening look.
  const longRead: Array<{ name: string; back: number; held: number; wrapper: number; shim: number; reuse: boolean }> = [
    { name: "set back 500 ms after the opening look, held 500 s while the clock drifts back; the wrapper's pid is stamped 490 ms before the look, the shim 100 ms", back: 500, held: 500_000, wrapper: 490, shim: 100, reuse: false },
    { name: "set back 500 ms, held 500 s; the wrapper's pid is stamped 490 ms before the look, the shim 150 ms (older than a cutoff that allows for 60 s of drift only)", back: 500, held: 500_000, wrapper: 490, shim: 150, reuse: false },
    { name: "not set back, held 500 s; wrapper 1 100 ms and shim 600 ms before the look (control: a long read alone costs half a second of cutoff)", back: 0, held: 500_000, wrapper: 1_100, shim: 600, reuse: true },
    { name: "not set back, not held; wrapper 490 ms and shim 100 ms before the look (control)", back: 0, held: 0, wrapper: 490, shim: 100, reuse: true },
  ];
  const longReadSetup = ({ back, held, wrapper, shim }: { back: number; held: number; wrapper: number; shim: number }) => {
    exec.clock!.holds = [{ when: "after", sample: 1, ms: 10, step: -back }, { when: "before", sample: 2, ms: held, step: back }];
    exec.native = native([...base, [WRAPPER, CLI, NOW - wrapper], [SHIM, WRAPPER, NOW - shim]]);
  };
  it.each(longRead)("a long read: $name -> reuse $reuse", async (row) => {
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    onTestFinished(() => info.mockRestore());
    longReadSetup(row);
    expect(await claudeS2ProcessWitness(CLI, ["memory"], report())).toBe(row.reuse);
  });
  // the same listing as the relay's link recorder takes it (cli-mount-relay.ts #noteShimLinks calls processParents itself, with no deadline)
  it.each(longRead)("a long read, the listing itself: $name -> link proven $reuse", async (row) => {
    longReadSetup(row);
    expect((await processParents())?.get(SHIM)).toBe(row.reuse ? WRAPPER : 0);
  });

  // Fresh reviewer r12 (Medium, no row for it): ONE fall alone, with no gain before it. 59 s after the last look the clock is set
  // back 100 ms, inside that look's allowance (50 ms + 0.1% of 59 s), so the look stays sure and only the margin can refuse the
  // process that took the dead wrapper's pid. `older`: by how much it reads older than the shim, on both sides of the look's
  // allowance and up to just under the margin. Same entry (claudeS2ProcessWitness). Kept at the end of the file so that the lines of
  // the rows above, which the earlier receipts name, stay where they were.
  const oneFall: Array<{ name: string; older: number; reuse: boolean }> = [
    { name: "the wrapper's pid reads 90 ms older than the shim (less than the fall)", older: 90, reuse: false },
    { name: "the wrapper's pid reads 200 ms older than the shim (more than the look's allowance, less than the margin)", older: 200, reuse: false },
    { name: "the wrapper's pid reads 300 ms older than the shim (just under the margin; the margin's own edge is the 322 / 323 pair above)", older: 300, reuse: false },
    { name: "the wrapper reads 323 ms older than the shim (control)", older: 323, reuse: true },
  ];
  it.each(oneFall)("one fall alone, set back 100 ms 59 s after the last look: $name -> reuse $reuse", async ({ older, reuse }) => {
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    onTestFinished(() => info.mockRestore());
    pass(100, 59_000);
    exec.native = native([...base, [WRAPPER, CLI, exec.clock!.wall - 2_000 - older], [SHIM, WRAPPER, exec.clock!.wall - 2_000]]);
    expect(await claudeS2ProcessWitness(CLI, ["memory"], report())).toBe(reuse);
  });

  // D55 (OPUS n4:10335, owner q1026-d55win): the system clock steps FORWARD by `step` and back by the same between two looks, so
  // both looks are sure. The shim is created in the forward window and reads `step` too new; the wrapper that started it ends, and
  // after the back step a process takes the wrapper's pid and reads older than the shim by nearly the whole step, past the 322 ms
  // margin. No rule over creation times can tell; the kernel's creation order (exclusion.c ProcessSequenceNumber) can: the
  // newcomer's is higher than the shim's. `parentSeq`: the order of the process now on the wrapper's pid, against the shim's
  // SHIM_SEQ. Same entry as every row above (claudeS2ProcessWitness). Kept at the end so earlier receipt lines stay put.
  const SHIM_SEQ = 9_000_000_000_000;
  const d55: Array<{ name: string; step: number; parentSeq: number | null; reuse: boolean }> = [
    { name: "stepped 10 s forward and back between two looks; the wrapper's pid was taken 100 ms after the shim, reads 9.9 s older", step: 10_000, parentSeq: SHIM_SEQ + 7, reuse: false },
    { name: "stepped 1 s forward and back; the wrapper's pid was taken 100 ms after the shim, reads 900 ms older", step: 1_000, parentSeq: SHIM_SEQ + 1, reuse: false },
    { name: "stepped 10 s forward and back; the wrapper's order could not be read", step: 10_000, parentSeq: null, reuse: false },
    { name: "stepped 10 s forward and back; the wrapper really is older than the shim (control)", step: 10_000, parentSeq: SHIM_SEQ - 1, reuse: true },
  ];
  it.each(d55)("D55 kernel order, one gap: $name -> reuse $reuse", async ({ step, parentSeq, reuse }) => {
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    onTestFinished(() => info.mockRestore());
    pass(0, 5_000);
    const shimAt = exec.clock!.wall - 2_000;
    exec.native = native([...base, [WRAPPER, CLI, shimAt - step + 100, parentSeq], [SHIM, WRAPPER, shimAt, SHIM_SEQ]]);
    expect(await claudeS2ProcessWitness(CLI, ["memory"], report())).toBe(reuse);
  });

  // D64 (ASTRA r13 on q1024-warmmcp-fable, same class): both steps INSIDE one call's two reads. Between the reads a process ends,
  // the clock is set back, and a new process is created on its pid at the very same reading: both reads agree on that pid's
  // creation time, so "the same process in both reads" holds by creation time alone. The kernel's order tells the two holders
  // apart. `first` / `second`: [parent, order] of the process on `pid` in each read; the shim's order is SHIM_SEQ throughout.
  // Row 1: the shim's real wrapper was started by another program (300); its pid's new holder is a child of the kept CLI.
  // Row 2: the shim itself ended; its pid's new holder is another child of the kept CLI (only the "same order in both reads"
  // rule can refuse this one: the new holder is younger than its parent).
  const d64: Array<{ name: string; pid: number; first: [number, number]; second: [number, number]; reuse: boolean }> = [
    { name: "the wrapper's pid has a new holder, a child of the kept CLI, with the old holder's creation time", pid: WRAPPER, first: [300, SHIM_SEQ - 5], second: [CLI, SHIM_SEQ + 3], reuse: false },
    { name: "the shim's pid has a new holder, a child of the kept CLI, with the shim's creation time", pid: SHIM, first: [WRAPPER, SHIM_SEQ], second: [CLI, SHIM_SEQ + 3], reuse: false },
    { name: "the same processes in both reads, the clock steps the same (control)", pid: WRAPPER, first: [CLI, SHIM_SEQ - 5], second: [CLI, SHIM_SEQ - 5], reuse: true },
  ];
  it.each(d64)("D64 kernel order, inside the reads: $name -> reuse $reuse", async ({ pid, first, second, reuse }) => {
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    onTestFinished(() => info.mockRestore());
    exec.clock!.steps = [10_000, -10_000];
    const at = { [WRAPPER]: NOW - 30_000, [SHIM]: NOW - 20_000 };
    const read = ([parent, seq]: [number, number]): Row[] => pid === WRAPPER
      ? [...base, [WRAPPER, parent, at[WRAPPER], seq], [SHIM, WRAPPER, at[SHIM], SHIM_SEQ]]
      : [...base, [WRAPPER, CLI, at[WRAPPER], SHIM_SEQ - 5], [SHIM, parent, at[SHIM], seq]];
    exec.nativeReads = [native(read(first)), native(read(second))];
    expect(await claudeS2ProcessWitness(CLI, ["memory"], report())).toBe(reuse);
  });

  it.each([
    { name: "same tick, increasing kernel order", reuse: true },
    { name: "unknown job", reuse: false },
    { name: "wrapper outside job", reuse: false },
    { name: "shim outside job", reuse: false },
    { name: "wrapper PID reused", reuse: false },
    { name: "later wrapper", reuse: false },
    { name: "parent changed", reuse: false },
    { name: "missing sequence", reuse: false },
  ])("contained shell: $name", async ({ name, reuse }) => {
    const read = (first: boolean) => native([...base,
      [WRAPPER, CLI, INIT, name === "later wrapper" ? SHIM_SEQ + 1 : SHIM_SEQ - (first && name === "wrapper PID reused" ? 2 : 1)],
      [SHIM, first && name === "parent changed" ? 300 : WRAPPER, INIT, name === "missing sequence" ? null : SHIM_SEQ],
    ]);
    exec.nativeReads = [read(true), read(false)];
    const members = name === "unknown job" ? null : name === "wrapper outside job" ? [SHIM] : name === "shim outside job" ? [WRAPPER] : [SHIM, WRAPPER];
    expect(await claudeS2ProcessWitness(CLI, ["memory"], report(), undefined, () => members)).toBe(reuse);
  });

  // r2209 B, as read on a real Windows: Claude -> Git Bash's launcher -> its shell -> Murage's wrapper, which starts the command's shell
  // through a process that ends at once; below that shell Murage's launcher and the tool helper.
  const [LAUNCHER, GIT, EXEC, GONE, SHELL, RUNNER, TOOL, TOOL2] = [501, 502, 503, 504, 505, 506, 507, 508];
  const MOUNT = "'node' 'cli-mount-shim.ts' '--server' 'memory'", SCRIPT = "D:/t/murage-exec-8zmLwS/murage-exec-478638b57e20430d";
  const BASH = "C:\\Program Files\\Git\\usr\\bin\\bash.exe", ORDER = SHIM_SEQ - 1_000;
  const gitBash = () => {
    const all = native([...base, ...([[LAUNCHER, CLI], [GIT, LAUNCHER], [EXEC, GIT], [SHELL, GONE], [RUNNER, SHELL], [SHIM, RUNNER]] as const).map(([pid, ppid], i): Row => [pid, ppid, INIT + i * 1_000, ORDER + i * 10])]);
    const at = (pid: number) => all.find((entry) => entry.pid === pid)!;
    Object.assign(at(EXEC), { exe: BASH, argv: [BASH, "-p", SCRIPT, MOUNT] });
    Object.assign(at(SHELL), { exe: BASH, argv: [BASH, "--norc", "-c", MOUNT] });
    /** One more process, like `pid` unless `over` says otherwise. */
    const more = (pid: number, like: number, over: Partial<Native>) => { all.push({ ...at(like), pid, seq: ORDER + 500 + pid, ...over }); };
    return { all, at, more };
  };
  type Tree = ReturnType<typeof gitBash>;
  /** The engine's job: everything here but what ran before the engine, and `outside`. */
  const jobOf = ({ all }: Tree, outside: number[] = []) => () => all.map((entry) => entry.pid).filter((pid) => (pid > 300 || pid === SHIM) && !outside.includes(pid));
  it.each([
    { name: "as it is", reuse: true },
    { name: "another chat's wrapper with the same command", change: ({ more }) => more(TOOL, EXEC, {}), outside: [TOOL], reuse: true },
    { name: "a member that has ended, its handle still open", change: ({ more }) => more(TOOL, EXEC, { exe: "" }), reuse: true },
    { name: "the wrapper was given another command", change: ({ at }) => { at(EXEC).argv![3] = "npm run watch"; }, reuse: false },
    { name: "a second wrapper has the command", change: ({ more }) => more(TOOL, EXEC, {}), reuse: false },
    { name: "an unproven second wrapper has it", change: ({ more }) => more(TOOL, EXEC, { ppid: 300, seq: null }), reuse: false },
    { name: "a second shell has the command", change: ({ more }) => more(TOOL, SHELL, {}), reuse: false },
    { name: "the same command twice at once", change: ({ more }) => { more(TOOL, EXEC, {}); more(TOOL2, SHELL, {}); }, reuse: false },
    { name: "a member's command line is unread", change: ({ more }) => more(TOOL, SHIM, { argv: null }), reuse: false },
    { name: "a member's program is unread", change: ({ more }) => more(TOOL, SHIM, { exe: null }), reuse: false },
    { name: "the wrapper is not Murage's", change: ({ at }) => { at(EXEC).argv![2] = "D:/t/other.sh"; }, reuse: false },
    { name: "the wrapper runs another Bash", change: ({ at }) => { at(EXEC).exe = "C:\\other\\bash.exe"; }, reuse: false },
    { name: "both programs are PowerShell", change: ({ at }) => { at(EXEC).exe = at(SHELL).exe = "C:\\test\\powershell.exe"; }, reuse: false },
    { name: "the wrapper started after the shell", change: ({ at }) => { at(EXEC).seq = ORDER + 35; }, reuse: false },
    { name: "the wrapper's own parent is not proven", change: ({ at }) => { at(EXEC).ppid = 300; }, reuse: false },
    { name: "the shell was not given a command", change: ({ at }) => { at(SHELL).argv![2] = "--"; }, reuse: false },
    { name: "the shell's parent runs", change: ({ more }) => more(GONE, 300, { seq: 1 }), reuse: false },
    { name: "the parent's number has a new holder", change: ({ more }) => more(GONE, 300, {}), reuse: false },
    { name: "the parent number is zero", change: ({ at }) => { at(SHELL).ppid = 0; }, reuse: false },
    { name: "the shell is too young to be proven", change: ({ at }) => { at(SHELL).start += 120; }, reuse: false },
    { name: "the shell is outside the job", outside: [SHELL], reuse: false },
    { name: "the wrapper is outside the job", outside: [EXEC], reuse: false },
    { name: "the shell's number changed hands", last: (entry) => entry.pid === SHELL ? { ...entry, seq: entry.seq! + 1 } : entry, reuse: false },
    { name: "the wrapper's number changed hands", last: (entry) => entry.pid === EXEC ? { ...entry, seq: entry.seq! + 1 } : entry, reuse: false },
  ] as Array<{ name: string; change?: (tree: Tree) => void; outside?: number[]; last?: (entry: Native) => Native; reuse: boolean }>)("Git Bash: $name -> $reuse", async ({ change, outside, last, reuse }) => {
    const tree = gitBash(); change?.(tree);
    const members = jobOf(tree, outside), read = () => { exec.nativeCount = 0; exec.nativeReads = [tree.all, tree.all, last ? tree.all.map(last) : tree.all]; };
    read(); expect((await processParents({ cli: CLI, members }))!.get(SHELL) === EXEC).toBe(reuse);
    read(); expect(await claudeS2ProcessWitness(CLI, ["memory"], report(), undefined, members, async () => [])).toBe(reuse);
  });
  // A command of an earlier message, still at work, whose text is that of the tool helper's own command.
  it.each([
    { name: "nothing else runs", left: () => {}, reuse: true },
    { name: "its wrapper and shell run", left: ({ more }) => { more(TOOL, EXEC, { seq: ORDER - 20 }); more(TOOL2, SHELL, { seq: ORDER - 10 }); }, reuse: false },
    { name: "only its shell runs", left: ({ more }) => more(TOOL2, SHELL, { seq: ORDER - 10 }), reuse: false },
    { name: "only what its shell started runs", left: ({ more }) => more(TOOL, RUNNER, { ppid: 999, seq: ORDER - 10 }), reuse: false },
  ] as Array<{ name: string; left: (tree: Tree) => void; reuse: boolean }>)("Git Bash, background command: $name -> $reuse", async ({ left, reuse }) => {
    const tree = gitBash(); left(tree); exec.native = tree.all;
    const members = jobOf(tree);
    expect(await claudeS2ProcessWitness(CLI, ["memory"], report(), undefined, members, async (chains) => members().filter((pid) => !chains.has(pid)))).toBe(reuse);
  });
  it("Git Bash: an earlier message's wrapper that still runs is a leftover", async () => {
    const tree = gitBash(); exec.native = tree.all;
    expect(await claudeS2ProcessWitness(CLI, ["memory"], report([EXEC]), undefined, jobOf(tree), async () => [])).toBe(false);
  });
  it("five wrappers are the limit on Windows, three elsewhere", async () => {
    const tree = gitBash(); tree.more(TOOL, RUNNER, { ppid: RUNNER, seq: ORDER + 45 }); tree.at(SHIM).ppid = TOOL; exec.native = tree.all;
    expect(await claudeS2ProcessWitness(CLI, ["memory"], report(), undefined, jobOf(tree), async () => [])).toBe(false);
    const elsewhere = async (...chain: number[]) => {
      exec.tasklist = { error: null, stdout: [...chain, CLI].map((pid, i, all) => `${pid} ${all[i + 1] ?? 1} S`).join("\n") };
      Object.defineProperty(process, "platform", { ...realPlatform, value: "linux" });
      try { return await claudeS2ProcessWitness(CLI, ["memory"], report()); } finally { Object.defineProperty(process, "platform", { ...realPlatform, value: "win32" }); }
    };
    expect(await elsewhere(SHIM, RUNNER, SHELL, EXEC)).toBe(true);
    expect(await elsewhere(SHIM, RUNNER, SHELL, EXEC, GIT)).toBe(false);
  });

  it.each([
    { name: "nothing else runs", rest: [], reuse: true },
    { name: "another program runs", rest: [777], reuse: false },
    { name: "the job cannot be read", rest: null, reuse: false },
  ])("engine job at release: $name -> reuse $reuse", async ({ rest, reuse }) => {
    exec.native = native([...base, [WRAPPER, CLI, INIT, SHIM_SEQ - 1], [SHIM, WRAPPER, INIT, SHIM_SEQ]]);
    let explained: ReadonlySet<number> | undefined;
    expect(await claudeS2ProcessWitness(CLI, ["memory"], report(), undefined, () => [SHIM, WRAPPER], async chains => { explained = chains; return rest; })).toBe(reuse);
    expect(explained).toEqual(new Set([SHIM, WRAPPER]));
  });
});

// D55 class, the listing's own parent rule (win-process-table.ts rowsFromNative, owner q1026-d55win): Windows keeps a dead
// parent's pid on its children. When the clock was set back, the process that later took that pid can read OLDER than the child,
// and the creation-time rule then hands it the child: a warm engine on that pid would count, measure and stop a process that is
// not its own. `rootSeq`: the kernel order of the process on ROOT's pid against the orphan's ORPHAN_SEQ.
describe("D55 kernel order in the listing's parent rule (mocked win32)", () => {
  const ORPHAN = 501, ORPHAN_SEQ = 9_000_000_000_000;
  const cases: Array<{ name: string; rootSeq: number; mine: boolean }> = [
    { name: "ROOT's pid was taken after the orphan was created, and reads 5 s older", rootSeq: ORPHAN_SEQ + 9, mine: false },
    { name: "ROOT really started the orphan (control)", rootSeq: ORPHAN_SEQ - 9, mine: true },
  ];
  it.each(cases)("descendantPids: $name -> the orphan is ROOT's $mine", async ({ rootSeq, mine }) => {
    answer(listing([]));
    exec.native = native([[4, 0, null], [ROOT, 1, INIT - 5_000, rootSeq], [ORPHAN, ROOT, INIT, ORPHAN_SEQ]]);
    expect((await descendantPids(ROOT))?.has(ORPHAN)).toBe(mine);
  });
});

// P15w (q1026-winwarm): a kept ACP engine admits a new child only as one of this turn's MCP servers, by its exact argv. On Windows
// the argv comes from the native list (exclusion.c splits the command line as CommandLineToArgvW does), one argument per element.
describe("P15w: the ACP argv probe on Windows (processParentsAndArgs from the native list)", () => {
  // whole seconds: FILETIME ticks pass 2^53, and only a whole second keeps them exact on both sides of the comparison
  const T0 = 1_766_000_000_000;
  const proc = (pid: number, ppid: number, ms: number, argv: string[] | null, exe: string | null = "C:\\x\\p.exe"): Native =>
    ({ pid, ppid, start: (ms + FILETIME_EPOCH_OFFSET_MS) / 1000, seq: Math.round(ms), exe, argv, mine: true });
  const NODE = "C:\\Program Files\\nodejs\\node.exe";
  const SERVER = ["C:\\fixture srv\\mcp.js", "--name", "agents"];

  it("answers parent, creation identity and every argument whole for a child of the engine", async () => {
    exec.native = [proc(4, 0, T0 - 5_000, null), proc(100, 4, T0, ["fuigo.exe", "acp"]), proc(200, 100, T0 + 1_000, [NODE, ...SERVER])];
    const seen = await processParentsAndArgs([200]);
    expect(seen?.get(200)).toEqual({ ppid: 100, start: `${ft(T0 + 1_000)}/${T0 + 1_000}`, args: [NODE, ...SERVER].join(" "), argv: [NODE, ...SERVER] });
    expect(exec.calls).toEqual([]); // in-process: no ps, no PowerShell
  });

  it("a pid the list leaves out, or one that has ended under an open handle, is gone; an unreadable row or a failed list is unknown", async () => {
    exec.native = [proc(100, 4, T0, ["fuigo.exe"]), proc(201, 100, T0 + 1_000, [NODE, ...SERVER], "")];
    const gone = await processParentsAndArgs([200, 201]);
    expect(gone).toEqual(new Map());
    exec.native = [proc(100, 4, T0, ["fuigo.exe"]), { ...proc(202, 100, T0 + 1_000, [NODE]), ppid: -1 }];
    expect(await processParentsAndArgs([202])).toBeNull();
    exec.native = null;
    expect(await processParentsAndArgs([200])).toBeNull();
  });

  it("a stale parent link (the parent pid now names a younger process) is no parent, so the child is never the engine's", async () => {
    exec.native = [proc(100, 4, T0 + 5_000, ["fuigo.exe"]), proc(200, 100, T0 + 1_000, [NODE, ...SERVER])];
    const seen = await processParentsAndArgs([200]);
    expect(seen?.get(200)?.ppid).toBe(0);
  });

  it("an argv the OS could not read is carried as null and matches no server (the kept engine is recycled, cold)", async () => {
    exec.native = [proc(100, 4, T0, ["fuigo.exe"]), proc(200, 100, T0 + 1_000, null)];
    const seen = await processParentsAndArgs([200]);
    expect(seen?.get(200)).toEqual({ ppid: 100, start: `${ft(T0 + 1_000)}/${T0 + 1_000}`, args: "", argv: null });
    expect(argvIsServer(seen!.get(200)!, [{ command: NODE, args: SERVER }])).toBe(false);
  });

  it("argument boundaries decide: [\"a b\"] is never [\"a\", \"b\"], nor is a prefix, an extra argument or another order", async () => {
    exec.native = [proc(100, 4, T0, ["fuigo.exe"]), proc(200, 100, T0 + 1_000, [NODE, ...SERVER])];
    const seen = await processParentsAndArgs([200]);
    expect(seen?.get(200)?.argv).toEqual([NODE, ...SERVER]);
    const entry = seen!.get(200)!;
    expect(argvIsServer(entry, [{ command: NODE, args: SERVER }])).toBe(true);
    expect(argvIsServer(entry, [{ command: NODE, args: ["C:\\fixture", "srv\\mcp.js", "--name", "agents"] }])).toBe(false);
    expect(argvIsServer(entry, [{ command: NODE, args: SERVER.slice(0, 2) }])).toBe(false);
    expect(argvIsServer(entry, [{ command: NODE, args: [...SERVER, "x"] }])).toBe(false);
    expect(argvIsServer(entry, [{ command: NODE, args: [SERVER[0]!, SERVER[2]!, SERVER[1]!] }])).toBe(false);
    // ps (no argv array): the joined line, as before
    expect(argvIsServer({ ppid: 100, start: "1", args: entry.args }, [{ command: NODE, args: SERVER }])).toBe(true);
  });
});
