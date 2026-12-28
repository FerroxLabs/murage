// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, expect, it } from "vitest";
import { runsWithoutCard } from "./registry.ts";

describe("which phone apps run a request without a card", () => {
  it.each([
    ["ios", "1.0.0", false], ["ios", "1.0.1", false], ["ios", "1.0.2", true], ["ios", "1.0.10", true], ["ios", "1.1.0", true], ["ios", "2.0.0", true],
    ["android", "1.0.2", false], ["android", "1.0.12", false], ["android", "1.0.13", true], ["android", "1.1.0", true],
    ["ios", "", false], ["ios", "1.0", false], ["ios", "1.0.2-beta", false], ["android", "dev", false],
  ] as const)("%s %s: %s", (platform, appVersion, expected) => {
    expect(runsWithoutCard({ platform, appVersion })).toBe(expected);
  });
  it("a phone that never registered: no", () => { expect(runsWithoutCard(null)).toBe(false); });
});
