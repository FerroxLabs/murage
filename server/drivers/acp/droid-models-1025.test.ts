// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 1.0.25 int (MAIN 2026-12-01 MODEL-DEPRECATION): Anthropic deprecated claude-sonnet-4-5-20250929. Murage's Droid model picker is built
// from droidSupport.models (the list a bot's model pick and the default come from), so it must not OFFER the deprecated id, and must
// still offer the current Sonnet. Owner of this list: server/drivers/acp/droid.ts; owner of the check: q1025-int.
import { describe, expect, it } from "vitest";

import { droidSupport } from "./droid.ts";

describe("1.0.25 int: the Droid model picker offers no deprecated model", () => {
  it("claude-sonnet-4-5-20250929 is not offered; the current Sonnet is", () => {
    const ids = droidSupport.models.options.map((option) => option.id);
    expect(ids, "deprecated Sonnet 4.5 is offered").not.toContain("claude-sonnet-4-5-20250929");
    expect(ids, "current Sonnet is offered").toContain("claude-sonnet-5-5");
    expect(ids, "the default is offered").toContain(droidSupport.models.default);
  });
});
