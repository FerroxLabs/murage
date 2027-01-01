// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Sean log 12-09: "[io-budget] write coverage unknown (the write meter does not cover every writer yet; the os write count was read):
// background work runs at half rate". MAIN: cover the writers or delete the warning, no pacing. The real OS reading (readProcess) of
// a process whose meter does not cover every writer: 30 one-minute ticks keep background work at full rate and log no such line;
// the minutes stay invalid evidence.
import { expect, it } from "vitest";
import type { IoSample } from "../shared/health-protocol.mjs";
import { IoBudget, readProcess } from "./io-budget.ts";

const MINUTE = 60_000;

it("IC1209-1: a minute whose OS count was read but whose meter does not cover every writer neither paces nor logs, and is not valid evidence", () => {
  let at = Date.now();
  // Windows has no independent OS counter. Exercise the getrusage path when its meter is incomplete.
  const read = () => readProcess(process.platform === "win32" ? "linux" : process.platform);
  const first = read();
  expect(first.osKnown, "the OS write count is readable here").not.toBe(false);
  expect(first.coverageKnown, "this process's meter does not cover every writer").toBe(false);
  const lines: string[] = [], scales: number[] = [], samples: IoSample[] = [];
  const budget = new IoBudget({ read: () => ({ ...read(), at }), log: (line: string) => lines.push(line), onScale: (scale: number) => scales.push(scale),
    onSample: (sample: IoSample) => samples.push(sample), isIdle: () => true, systemOverloaded: () => null } as never);
  for (let minute = 0; minute <= 30; minute++) { budget.tick(); at += MINUTE; }
  expect(scales.filter(scale => scale > 1)).toEqual([]);
  expect(lines.filter(line => /unknown/.test(line))).toEqual([]);
  expect(samples.length).toBeGreaterThan(0);
  expect(samples.every(sample => sample.discontinuity === true)).toBe(true);
});
