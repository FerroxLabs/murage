// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// A throw anywhere in a turn's start after admission gives the thread back
// (rehearsal 2, 1.0.3: a routine due at boot threw there and kept its slot).
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { giveBackAdmitted, startAdmittedTurn, type AdmittedTurnState } from "./admitted-turn.ts";
import { IndependentThreadRuns, type DirectThreadRun } from "./independent-thread-runs.ts";

const giveBackFor = (runs: IndependentThreadRuns<object>, run: DirectThreadRun<object>) => () => { if (runs.current(run)) runs.release(run); };

describe("startAdmittedTurn", () => {
  it("a throw before the background setup releases the thread, and the error still reaches the caller", () => {
    const runs = new IndependentThreadRuns<object>();
    const run = runs.admit("bot", "thread", {});
    expect(() => startAdmittedTurn(() => { throw new TypeError("Cannot read properties of undefined (reading 'size')"); }, giveBackFor(runs, run), () => {}))
      .toThrow(/reading 'size'/);
    expect(runs.get("thread")).toBeUndefined();
    // the next turn on the thread is admitted at once
    expect(runs.admit("bot", "thread", {}).threadId).toBe("thread");
  });

  it("a rejection of the background work releases the thread", async () => {
    const runs = new IndependentThreadRuns<object>();
    const run = runs.admit("bot", "thread", {});
    const lines: string[] = [];
    await startAdmittedTurn(() => Promise.reject(new Error("cleanup failed")), giveBackFor(runs, run), (line) => lines.push(line));
    expect(runs.get("thread")).toBeUndefined();
    expect(lines.join("\n")).toMatch(/cleanup failed/);
  });

  it("a started turn keeps its thread", async () => {
    const runs = new IndependentThreadRuns<object>();
    const run = runs.admit("bot", "thread", {});
    await startAdmittedTurn(() => Promise.resolve(), giveBackFor(runs, run), () => {});
    expect(runs.current(run)).toBe(true);
  });

  it("never releases a newer turn's run", () => {
    const runs = new IndependentThreadRuns<object>();
    const old = runs.admit("bot", "thread", {});
    runs.release(old);
    const newer = runs.admit("bot", "thread", {});
    expect(() => startAdmittedTurn(() => { throw new Error("late"); }, giveBackFor(runs, old), () => {})).toThrow("late");
    expect(runs.current(newer)).toBe(true);
  });

  it("a failing give-back is logged and never replaces the original error", () => {
    const lines: string[] = [];
    expect(() => startAdmittedTurn(() => { throw new Error("original"); }, () => { throw new Error("release failed"); }, (line) => lines.push(line)))
      .toThrow("original");
    expect(lines.join("\n")).toMatch(/release failed/);
  });
});

describe("giveBackAdmitted (the failure handler of a started turn itself failed)", () => {
  const harness = (state: Partial<AdmittedTurnState>, world: { current?: boolean; held?: boolean; failing?: string[] } = {}) => {
    const calls: string[] = [];
    const step = (name: string) => () => { calls.push(name); if (world.failing?.includes(name)) throw new Error(`${name} failed`); };
    const deps = {
      current: () => world.current ?? true, threadHeld: () => world.held ?? false,
      endMarks: step("endMarks"), release: step("release"), markIdle: step("markIdle"), drain: step("drain"),
      report: (error: unknown) => { calls.push(`report:${error instanceof Error ? error.message : String(error)}`); },
    };
    const lines: string[] = [];
    giveBackAdmitted({ keepThread: false, reported: false, ...state }, "setup", new Error("boom"), deps, (line) => lines.push(line));
    return { calls, lines };
  };

  it("a handler that already released the slot and then threw still clears busy, reports and drains (Astra P2 1)", () => {
    const { calls } = harness({}, { current: false, held: false });
    expect(calls).toEqual(["endMarks", "markIdle", "report:boom", "drain"]);
  });

  it("a turn whose engine stop was unconfirmed keeps its thread even when writing the notice threw (Astra P2 2)", () => {
    const { calls } = harness({ keepThread: true });
    expect(calls).toEqual(["endMarks"]);
  });

  it("releases a run it still owns, and never touches a newer turn's busy mark", () => {
    expect(harness({}, { current: true, held: false }).calls).toEqual(["endMarks", "release", "markIdle", "report:boom", "drain"]);
    expect(harness({}, { current: false, held: true }).calls).toEqual(["endMarks", "report:boom", "drain"]);
  });

  it("does not report twice when the handler already reported", () => {
    expect(harness({ reported: true }, { current: false }).calls).toEqual(["endMarks", "markIdle", "drain"]);
  });

  it("a failing step never stops the ones after it: the bot is never left marked busy", () => {
    const { calls, lines } = harness({}, { current: true, failing: ["endMarks", "release"] });
    expect(calls).toEqual(["endMarks", "release", "markIdle", "report:boom", "drain"]);
    expect(lines.join("\n")).toMatch(/endMarks failed[\s\S]*release failed/);
  });

  it("a throw before setup started (phase start) is rethrown to the caller, so it is not reported here", () => {
    const calls: string[] = [];
    giveBackAdmitted({ keepThread: false, reported: false }, "start", new Error("x"), {
      current: () => true, threadHeld: () => false, endMarks: () => calls.push("endMarks"), release: () => calls.push("release"),
      markIdle: () => calls.push("markIdle"), drain: () => calls.push("drain"), report: () => calls.push("report"),
    }, () => {});
    expect(calls).toEqual(["endMarks", "release", "markIdle", "drain"]);
  });
});

describe("server wiring", () => {
  const source = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "index.ts"), "utf8");

  it("guards everything after a direct turn's admission", () => {
    // MAIN RULING 1115-SOURCE-PINS B: follow the current admission claim; retain every cleanup guard.
    const admit = source.indexOf("const run=directRuns.admit(bot.id,threadId,{...routingBot,tasks:[task]},[]");
    expect(admit).toBeGreaterThan(0);
    // the admission line carries the rebuild takeover (DELETION-DRAIN-V2: takeOver), so the window reaches past it
    // 1.0.20 (ctxstop-lease 60b8718354, 47d2ac6f53): directHumanInput and the lease checks now sit between the admission and the start,
    // so the start is found after the admission, in the same top-level function, instead of inside a byte count
    const start = source.indexOf("void startAdmittedTurn(async () => {", admit);
    expect(start).toBeGreaterThan(admit);
    expect(source.slice(admit, start)).not.toMatch(/\n(?:async )?function \w+/);
    // 1.0.25 S5 B2c: the callback still closes the allowance and gives the turn back. The owed one-time re-run is gone: 8281054382
    // (q1025-cut1, MAIN-RULING n4:17674 (4)) deleted lock-wait.ts and every caller's owed retry, so no relaunch is passed.
    expect(source).toMatch(/\}, \(error, phase\) => \{\s*allowance\.close\(\);[\s\S]{0,4000}?giveBackAdmittedTurn\(run, bot\.id, threadId, admitted, phase, error, opts\?\.onDispatchError\);\s*\}\);/);
    // the unconfirmed-stop branch marks the thread kept before anything in it can throw, and each report is remembered
    expect(source).toMatch(/if\(acceptedTurnCleanupFailed\) \{\s*admitted\.keepThread = true;/);
    // REDSP2-DESIGN section 3.4 adds a fourth report: superseded after a rebuild's answer. Every callback has its own once-only mark.
    const guarded = source.slice(admit, source.indexOf("giveBackAdmittedTurn(run, bot.id, threadId, admitted, phase, error, opts?.onDispatchError)", admit));
    expect(guarded.match(/opts\?\.onDispatchError\?\.\(/g)?.length).toBe(4);
    expect(guarded.match(/admitted\.dispatchErrorCalled = true;\s*opts\?\.onDispatchError\?\.\(/g)?.length).toBe(4);
    // three reports mark themselves right after the call; the dispatch-failure report (f6e18476c9) marks after its rebuild release
    // and idle lines, still before anything drains
    expect(guarded.match(/opts\?\.onDispatchError\?\.\([^;]*\);\s*admitted\.reported = true;/g)?.length).toBe(3);
    expect(guarded).toMatch(/opts\?\.onDispatchError\?\.\(message, [^;]*\);\n\s*\}\n\s*if \(rebuildFailed\) admitted\.rejectionOwner\.release\(\);[^\n]*\n\s*if \(!rebuildFailed \|\| !directRuns\.get\(threadId\)\) store\.setTaskActivity\(bot\.id,threadId, "idle"\);\n\s*retryDelegationsWaitingOn\(bot\.id\);\n\s*admitted\.reported = true;\n/);
  });

  // 4628abcf45: Signal-origin runs wait while Signal custody replays. SR17 (ledger :21107) narrowed that fence from every routine to
  // Signal-origin runs only: dispatch opens with the module, and the held replay holds only runs it can cancel. Its own test, so an
  // earlier pin of the scheduler test cannot hide it.
  it("a held Signal replay holds Signal-origin routine runs only", () => {
    expect(source).toContain("dispatchOpen: () => routineDispatchOpen,");
    expect(source).toContain('runHeld: run => signalAuthorityReplayHeld && run.channelOrigin?.platform === "signal",');
  });
  it("creates the routine-run map before the scheduler exists, and starts the scheduler after the last module state", () => {
    const decl = source.indexOf("const routineRunByTurn = new Map");
    expect(decl).toBeGreaterThan(0);
    expect(decl).toBeLessThan(source.indexOf("routines = new RoutineManager("));
    const start = source.indexOf("homeExecutionGate.open()) routines.start();");
    expect(start).toBeGreaterThan(0);
    // routine work dispatches only after the module's last step opens it, right before the scheduler starts
    expect(source.indexOf("let routineDispatchOpen = false;")).toBeLessThan(source.indexOf("routines = new RoutineManager("));
    // 574446f46a (read-only start on a nearly full disk): a read-only start records the skip instead of starting the scheduler
    expect(source).toMatch(/routineDispatchOpen = true;\nif \(isReadOnly\(\)\) skippedAtStart\.push\("routines\.start"\);\nelse if \(!homeExecutionGate \|\| homeExecutionGate\.open\(\)\) routines\.start\(\);/);
    // no module-level const, let or var is declared after the scheduler starts
    expect(source.slice(start).split("\n").filter((line) => /^(export\s+)?(const|let|var)\s/.test(line))).toEqual([]);
    // and nothing awaits at module level after it: a due run could otherwise dispatch before the module finished
    expect(source.slice(start).split("\n").filter((line) => /^await\s|^\S.*=\s*await\s/.test(line))).toEqual([]);
  });
});
