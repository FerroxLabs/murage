// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 1.0.25 routinebrowser (05bm M1-R win): the browser call of a bot at Full access, judged the way the approval site
// (server/index.ts baseEngineVerdict -> routineTurnApproval) judges it. Row 1: the owner's own manual routine run on
// its execution thread opens the browser with no card. Row 2: a turn an incident report started (nobody at the
// keyboard, Ember delegating the failed request to the same bot) keeps the unattended block.
import { describe, expect, it } from "vitest";

import { applyRoutinePermissionMode, routineTurnApproval } from "./routine-permissions.ts";

const fullBot = applyRoutinePermissionMode({ id: "bot-browser" }, "full");
const tool = "mcp__browser__agent_browser_open";
const summary = "http://127.0.0.1:9/page";

describe("browser open at Full access", () => {
  it("the owner's own manual routine run opens the browser with no card", () => {
    const { mode, verdict } = routineTurnApproval({
      bot: fullBot, speaker: fullBot, tool, summary,
      run: { permissionExplicit: true, permissionMode: "full", alwaysAllow: [] },
      context: { unattended: false, automated: true, fullAccessOrigin: "owner", noLimitsOrigin: "owner-routine", ownerStarted: false },
    });
    expect(mode).toBe("full");
    expect(verdict.approve).not.toBeNull();
  });

  it("a turn an incident report started (unattended, no routine run bound) still asks", () => {
    const { verdict } = routineTurnApproval({
      bot: fullBot, speaker: fullBot, tool, summary, run: undefined,
      context: { unattended: true, automated: false, fullAccessOrigin: "other", noLimitsOrigin: "unproven", ownerStarted: false },
    });
    expect(verdict).toMatchObject({ approve: null, source: "unattended-block" });
  });
});
