// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The words behind since/until (time-window.ts), against a fixed clock: Wednesday 2026-11-18 15:30:00 UTC.
import { expect, it } from "vitest";
import { resolveTimeWindow } from "./time-window.ts";

const NOW = Date.parse("2026-11-18T15:30:00.000Z");
const at = (iso: string) => Date.parse(iso);
const win = (since?: string, until?: string) => resolveTimeWindow({ ...since !== undefined ? { since } : {}, ...until !== undefined ? { until } : {} }, NOW, "UTC");

it("reads ISO dates as whole days and date-times as one instant", () => {
  expect(win("2026-11-01", "2026-11-01")).toEqual({ since: at("2026-11-01T00:00:00Z"), until: at("2026-11-02T00:00:00Z") });
  expect(win("2026-11-01T10:00:00.000Z", "2026-11-01T10:00:00.000Z")).toEqual({ since: at("2026-11-01T10:00:00Z"), until: at("2026-11-01T10:00:00Z") + 1 });
});
it("reads calendar words as the stretch they name", () => {
  expect(win("yesterday", "yesterday")).toEqual({ since: at("2026-11-17T00:00:00Z"), until: at("2026-11-18T00:00:00Z") });
  expect(win("last month", "last month")).toEqual({ since: at("2026-10-01T00:00:00Z"), until: at("2026-11-01T00:00:00Z") });
  expect(win("this month")).toEqual({ since: at("2026-11-01T00:00:00Z") });
  expect(win("last week", "last week")).toEqual({ since: at("2026-11-09T00:00:00Z"), until: at("2026-11-16T00:00:00Z") });
  expect(win("this week")).toEqual({ since: at("2026-11-16T00:00:00Z") });
  expect(win("last year", "last year")).toEqual({ since: at("2025-01-01T00:00:00Z"), until: at("2026-01-01T00:00:00Z") });
  expect(win(undefined, "today")).toEqual({ until: at("2026-11-19T00:00:00Z") });
});
it("reads counted words, rolling or by the day", () => {
  expect(win("past 10 days")).toEqual({ since: NOW - 10 * 86_400_000 });
  expect(win("last 2 weeks")).toEqual({ since: NOW - 14 * 86_400_000 });
  expect(win("past 3 months")).toEqual({ since: at("2026-08-18T15:30:00Z") });
  expect(win("3 days ago", "3 days ago")).toEqual({ since: at("2026-11-15T00:00:00Z"), until: at("2026-11-16T00:00:00Z") });
  expect(win("2 months ago", "2 months ago")).toEqual({ since: at("2026-09-18T00:00:00Z"), until: at("2026-09-19T00:00:00Z") });
  expect(win("last tuesday", "last tuesday")).toEqual({ since: at("2026-11-17T00:00:00Z"), until: at("2026-11-18T00:00:00Z") });
  expect(win("Wednesday", "Wednesday")).toEqual({ since: at("2026-11-11T00:00:00Z"), until: at("2026-11-12T00:00:00Z") });
});
it("refuses what it cannot read, and a window that ends before it starts", () => {
  for (const word of ["whenever", "", "2026-02-30", "last fortnight", "0 days ago", "past 0 days", "11/17/2026"]) expect(() => win(word), word).toThrow(/is not a time/);
  expect(() => win("2026-11-10", "2026-11-09")).toThrow("since is not before until");
  expect(() => win("today", "yesterday")).toThrow("since is not before until");
});
