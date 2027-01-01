// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// Routine history for the connector-reconnect-r3-schedule-*.test.ts files: a real manager and the production dispatch block of server/index.ts.
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, vi } from "vitest";
import type { AppConfig } from "../config.ts";
import { RoutineManager, type RoutineManagerOptions, type RoutineRun } from "../routines.ts";
import { removeTempDirSync } from "./cleanup.ts";

const cfg = {} as AppConfig;
let clock = 10_000_000;
const historyDirs: string[] = [];
beforeEach(() => { clock += 4_000_000; vi.spyOn(Date, "now").mockImplementation(() => clock); });
afterEach(() => { vi.restoreAllMocks(); for (const dir of historyDirs.splice(0)) removeTempDirSync(dir); });

export function historyFixture() {
  const dir = mkdtempSync(join(tmpdir(), "murage-connector-history-")); historyDirs.push(dir);
  const options: RoutineManagerOptions = { file: join(dir, "routines.json"), now: () => clock,
    botState: () => "ready", createTask: () => ({ threadId: "execution-thread" }), startTurn: async () => {} };
  const manager = new RoutineManager(options);
  const definition = manager.create({ name: "Fixture", prompt: "Fixture", botId: "r3-fixture", enabled: false,
    schedule: { type: "interval", everyMinutes: 60, anchorAt: clock }, permissionMode: "ask" });
  // List injection is the same watched boundary used by load/rollback. Every lookup below is production code.
  const state = manager as unknown as { runs: RoutineRun[]; routines: Array<typeof definition>; save(): void; journal: { append(value: unknown): void } };
  const run = (id: string, status = "completed", threadId = `thread-${id}`) => ({ id, routineId: definition.id,
    botId: "r3-fixture", threadId, status, target: "bot", createdAt: clock, triggerSource: "schedule" } as RoutineRun);
  return { manager, definition, state, run, options };
}

/** One real dispatch against `count` retained runs: the lookup may touch the live run only, whatever the history holds. */
export async function expectBoundedVisits(count: number, scheduled: boolean): Promise<void> {
  const { manager, definition, state, run } = historyFixture();
  let visits = 0;
  let measuring = false;
  const visited = new Set<RoutineRun>();
  const measure: ProxyHandler<RoutineRun> = { get(target, key, receiver) {
    if (measuring) { visits++; visited.add(target); }
    return Reflect.get(target, key, receiver);
  } };
  const retained = Array.from({ length: count }, (_, n) => new Proxy(run(`old-${n}`), measure));
  retained.push(new Proxy(run("live", "running", "execution-thread"), measure));
  // Install the complete history once through the watched boundary.
  state.runs = retained;
  const source = readFileSync(new URL("../index.ts", import.meta.url), "utf8");
  const start = source.indexOf("        // Actions get an operation identity");
  const end = source.indexOf("        authorize();", start);
  const { stripTypeScriptTypes } = await import("node:module");
  const relayStart = source.lastIndexOf("        const relayNoLimits =", start);
  const relay = source.slice(relayStart, source.indexOf("        const relayInventory =", relayStart));
  const js = stripTypeScriptTypes(relay + source.slice(start, end), { mode: "strip" });
  // Vitest keeps every spy, and with it the object it was put on, until the process ends. On the manager that would be its whole
  // history (about 3.7 GB at 100,000 runs), so the spies go on the class and drop their recorded calls below.
  const list = vi.spyOn(RoutineManager.prototype, "listRoutines");
  const ready = vi.spyOn(RoutineManager.prototype, "readyRun");
  const lookup = vi.spyOn(RoutineManager.prototype, "routineRunForThread");
  const threadId = scheduled ? "execution-thread" : "ordinary-thread";
  try {
    measuring = true; list.mockClear(); lookup.mockClear();
    let options: any;
    await new Function("composio", "cfg", "routines", "req", "internalClaim", "authorize", "CONNECTED_APP_WAIT_HEADER", "body", "internalCapabilities", "serviceNoLimits", "searchListRead",
      `return (async () => { ${js} })();`)(
      { relayConnectedAppCall: async (...args: any[]) => { options = args[4]; } }, cfg, manager,
      { headers: {} }, { threadId, botId: "r3-fixture" }, () => {}, "x-fixture-wait", {}, { providerTurnOf: () => "fixture-turn" }, () => false, undefined);
    expect(options.noLimits).toBe(false);
    expect(options.scheduled).toBe(threadId === "execution-thread");
    expect(options.routineId).toBe(threadId === "execution-thread" ? definition.id : undefined);
    expect(options.routineRevision).toBe(threadId === "execution-thread" ? definition.updatedAt : undefined);
    expect(list).not.toHaveBeenCalled();
    expect(ready).toHaveBeenCalledExactlyOnceWith(threadId);
    expect(lookup).toHaveBeenCalledTimes(1);
    expect(visited.size).toBeLessThanOrEqual(1);
    expect(visits).toBeLessThanOrEqual(6);
  } finally { ready.mockReset(); list.mockReset(); lookup.mockReset(); }
}
