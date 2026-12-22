// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// H71 (Sean 10-28; design 6.2): the exported diagnostics report carries the same "Extra protection on this computer" line as the
// Diagnostics card, from the server's answer that main.mjs gatherDiagnostics reads (GET /api/diagnostics/protection), nothing while
// the server is still checking, and never the word sandbox.
import { expect, it } from "vitest";
import { buildDiagnosticsReport } from "./diagnostics.mjs";

it.each([
  ["on", "Extra protection on this computer: On"],
  ["not-available", "Extra protection on this computer: Not available"],
  ["checking", null],
  [null, null],
])("the exported report shows the server's answer %s as the card's line", (state, line) => {
  const report = buildDiagnosticsReport({ extraProtection: state, appInfo: { version: "1.0.26" }, now: "2026-12-10T00:00:00.000Z", homeDir: "/home/fixture" });
  const found = report.split("\n").filter((text) => text.startsWith("Extra protection on this computer"));
  expect(found).toEqual(line ? [line] : []);
  expect(report).not.toMatch(/sandbox/i);
});
