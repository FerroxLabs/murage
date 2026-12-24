// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// q1024-toolgaps M1, OPUS :11744 H1. Owners: fix + witness = q1024-toolgaps; review = rv-1c836b2049-opus.
// A Codex turn that mounts Murage's agents server has native search off (codex.ts), so a native web call is denied with the name
// of the tool that works. A bot whose Tools switches hide web_search or web_read must never be told to call the hidden one
// (the agents list leaves it out: MURAGE_TOOLS_HIDDEN). These rows drive the real hook router (routeDelivery) with the turn's
// hidden set as the driver passes it (codex.ts routeDelivery call), on both deny sites: native web names and the ChatGPT apps web tool.
// Reachability (stated, not hidden): on a bound turn the hook writes only fixed control frames (hook-control.ts), so the model
// reads "Murage did not allow this call"; codex.test.ts "q1024-toolgaps M1 ... bound turn" pins that on the real driver.
import { describe, expect, it } from "vitest";

import { codexWebRedirect, routeDelivery, type HookDelivery, type RouteContext } from "./codex-hook.ts";

const OWN_AGENTS = { engineName: "agents", mountId: "own:agents", provenance: "own" as const };
const ctx = (toolsHidden: ReadonlySet<string>): RouteContext => ({ project: "/nonexistent/bot", home: "/nonexistent", mounts: [OWN_AGENTS], toolsHidden });
const delivery = (tool_name: string): HookDelivery => ({ tool_name, tool_input: {}, tool_use_id: "u1", turn_id: "t1", cwd: "/nonexistent/bot" });
const named = (text: string, tool: string) => new RegExp(`(?<![A-Za-z0-9])${tool}(?![A-Za-z0-9_])`).test(text);

const ROWS: Array<{ hidden: string[]; offered: string[] }> = [
  { hidden: ["web_search"], offered: ["web_read"] },
  { hidden: ["web_read"], offered: ["web_search"] },
  { hidden: ["web_search", "web_read"], offered: [] },
];
const SITES = [
  { site: "codex-hook.ts native web name (web__run)", tool: "web__run" },
  { site: "codex-hook.ts ChatGPT apps web tool", tool: "mcp__codex_apps__search_service__web_run" },
];

describe("q1024-toolgaps M1: Codex's web redirect never names a tool the Tools switches hide", () => {
  for (const { site, tool } of SITES) for (const row of ROWS) {
    it(`${site}: hidden ${row.hidden.join("+")}`, () => {
      const route = routeDelivery(delivery(tool), ctx(new Set(row.hidden)));
      expect(route.route).toBe("deny");
      const reason = route.route === "deny" ? route.reason : "";
      // every hidden tool is judged even when another one fails, so base RED shows each
      for (const hidden of row.hidden) expect.soft(named(reason, hidden), `${site} names hidden ${hidden}: ${reason}`).toBe(false);
      for (const offered of row.offered) expect(reason).toContain(`mcp__agents__${offered}`);
      expect(reason).toMatch(/switched off/);
    });
  }

  it("control: nothing hidden still names both working tools", () => {
    const route = routeDelivery(delivery("web__run"), ctx(new Set()));
    expect(route).toEqual({ route: "deny", reason: codexWebRedirect("agents") });
    expect(codexWebRedirect("agents")).toContain("mcp__agents__web_search");
    expect(codexWebRedirect("agents")).toContain("mcp__agents__web_read");
  });
});
