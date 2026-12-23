// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, expect, it } from "vitest";

import { claudeResultLimit, usageLimitLine } from "./usage-limit-line.ts";

describe("the usage limit line and the result it reads", () => {
  it("words the reset on the given clock", () => {
    const at = Date.UTC(2026, 10, 29, 5, 0, 0);
    expect(usageLimitLine("Claude", at, "UTC")).toBe("Claude has hit its usage limit; it resets at Sun, Nov 29, 5:00 AM UTC.");
    expect(usageLimitLine("Claude", at, "America/New_York")).toBe("Claude has hit its usage limit; it resets at Sun, Nov 29, 12:00 AM EST.");
  });
  it("reads 429 or a rejected rate_limit_info, only from an error result", () => {
    expect(claudeResultLimit({ is_error: true, api_error_status: 429, rate_limit_info: { status: "rejected", resetsAt: 1_795_000_000 } })).toEqual({ resetsAt: 1_795_000_000_000 });
    expect(claudeResultLimit({ is_error: true, rate_limit_info: { status: "rejected" } })).toEqual({});
    expect(claudeResultLimit({ is_error: true, api_error_status: 500 })).toBeUndefined();
    expect(claudeResultLimit({ is_error: false, api_error_status: 429 })).toBeUndefined();
  });
});
