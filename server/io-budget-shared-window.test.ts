// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { IoBudget, IO_BUDGET_IDLE_BYTES_PER_MINUTE } from "./io-budget.ts";
const MB = 1024 * 1024;
const opened: IoBudget[] = [];
beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(0); });
afterEach(() => { for (const budget of opened.splice(0)) budget.stop(); vi.useRealTimers(); });
function watching(isIdle = () => true) {
  const lines: string[] = [];
  const budget = new IoBudget({ read: () => ({ at: Date.now(), fsWriteBlocks: 0, cpuMicros: 0 }),
    isIdle, systemOverloaded: () => null, log: line => lines.push(line) });
  budget.start(); opened.push(budget); return { budget, lines };
}
it("separate periodic writers share the idle allowance before the next watchdog sample", () => {
  const { budget } = watching();
  budget.noteBytes("memory-idle", IO_BUDGET_IDLE_BYTES_PER_MINUTE * 0.6);
  budget.noteBytes("record-keys-backfill", IO_BUDGET_IDLE_BYTES_PER_MINUTE * 0.6);
  expect(budget.shouldDefer("search-index")).toBe(true);
  expect(budget.deferredForMs("memory-upgrade")).toBeGreaterThan(0);
});
it("an oversized background slice leaves debt across watchdog samples", () => {
  const { budget } = watching(); budget.noteBytes("memory-idle", 2 * MB);
  vi.advanceTimersByTime(60_001);
  expect(budget.shouldDefer("search-index")).toBe(true);
});
it("background debt never defers an owner turn or its explicit route write", () => {
  const { budget } = watching(); budget.noteBytes("memory-idle", 100 * MB);
  expect(budget.shouldDefer("owner-turn")).toBe(false);
  expect(budget.deferredForMs("route:POST /api/bots/:id/messages")).toBe(0);
});
it("background work becomes eligible again as its measured debt is repaid", () => {
  const { budget } = watching(); budget.noteBytes("memory-idle", 300 * 1024);
  expect(budget.shouldDefer("search-index")).toBe(true);
  vi.advanceTimersByTime(90_000);
  expect(budget.shouldDefer("search-index")).toBe(false);
});
it("a short owner turn retains the active budget until that sample ends, then idle returns", () => {
  const { budget, lines } = watching();
  budget.noteForegroundActivity(); budget.noteBytes("owner-turn", 10 * MB);
  vi.advanceTimersByTime(60_000); expect(lines).toEqual([]);
  // (idle bar 4 MiB, MAIN-RULING 2026-11-30T20:14:18Z: was 2 MB against budget 1)
  budget.noteBytes("memory-idle", 5 * MB); vi.advanceTimersByTime(60_000);
  expect(lines).toHaveLength(1); expect(lines[0]).toContain("writing 5.0 MB/min (budget 4)");
});
it("an active sample above fifty MB still reports its writing", () => {
  const { budget, lines } = watching();
  budget.noteForegroundActivity(); budget.noteBytes("owner-turn", 60 * MB);
  vi.advanceTimersByTime(60_000);
  expect(lines).toHaveLength(1); expect(lines[0]).toContain("writing 60.0 MB/min (budget 50)");
});
it("admission does not suppress diagnostics for an already written oversized idle slice", () => {
  const { budget, lines } = watching(); budget.noteBytes("memory-idle", 5 * MB); // (idle bar 4 MiB: was 2 MB against budget 1)
  vi.advanceTimersByTime(60_000);
  expect(lines).toHaveLength(1); expect(lines[0]).toContain("writing 5.0 MB/min (budget 4)");
});
it("owner CRUD keeps its sampled writes on the active budget", () => {
  const { budget, lines } = watching();
  budget.noteOwnerRequest("POST", "/api/bots"); budget.noteBytes("route:POST /api/bots", 21 * MB);
  vi.advanceTimersByTime(60_000); expect(lines).toEqual([]);
});
it("an automatic presence beat leaves the idle budget intact", () => {
  const { budget, lines } = watching();
  budget.noteOwnerRequest("POST", "/api/presence"); budget.noteBytes("background", 5 * MB); // (idle bar 4 MiB: was 2 MB against budget 1)
  vi.advanceTimersByTime(60_000);
  expect(lines).toHaveLength(1); expect(lines[0]).toContain("writing 5.0 MB/min (budget 4)");
});
it("periodic push retries share the allowance with other background writers", () => {
  const { budget } = watching(); budget.noteBytes("memory-idle", 2 * MB);
  expect(budget.shouldDefer("push-delivery")).toBe(true);
});
it("a live turn's phone delivery never waits behind idle background debt", () => {
  let idle = false;
  const { budget } = watching(() => idle);
  budget.noteBytes("memory-idle", 100 * MB);
  expect(budget.shouldDefer("push-delivery")).toBe(false);
  expect(budget.deferredForMs("push-delivery")).toBe(0);
  expect(budget.shouldDefer("search-index")).toBe(true);
  idle = true;
  expect(budget.shouldDefer("push-delivery")).toBe(true);
});
it("push's own writing backoff cannot hold delivery during a live turn", () => {
  let idle = false;
  const { budget, lines } = watching(() => idle);
  budget.noteBytes("push-delivery", 60 * MB);
  vi.advanceTimersByTime(60_000);
  expect(lines).toHaveLength(1);
  expect(budget.shouldDefer("push-delivery")).toBe(false);
  idle = true;
  expect(budget.shouldDefer("push-delivery")).toBe(true);
});
it("W-IDLE-BAR-4 (MAIN-RULING 2026-11-30T20:14:18Z q1024-catchup, Sean 11-30 bar: idle 3-4 MiB/min is fine) the watchdog judges an idle minute against 4 MiB: 3 MiB says nothing, 5 MiB is over, and the active budget and its storm line are unchanged (base: the 3 MiB idle minute printed `budget 1`)", () => {
  const { budget, lines } = watching();
  budget.noteBytes("memory-idle", 3 * MB); vi.advanceTimersByTime(60_000);
  expect(lines, "an idle minute of 3 MiB is under the bar").toEqual([]);
  budget.noteBytes("memory-idle", 5 * MB); vi.advanceTimersByTime(60_000);
  expect(lines).toHaveLength(1); expect(lines[0]).toContain("writing 5.0 MB/min (budget 4)");
  budget.noteForegroundActivity(); budget.noteBytes("owner-turn", 60 * MB); vi.advanceTimersByTime(60_000);
  expect(lines).toHaveLength(2); expect(lines[1]).toContain("writing 60.0 MB/min (budget 50)");
});
