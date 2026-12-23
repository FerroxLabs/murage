// The connector bridge answers a tools/list inside ONE absolute deadline
// (CONNECTOR_LIST_DEADLINE_MS). Every engine that Murage configures with a
// list/startup limit of its own must allow at least twice that, so the bridge's answer
// (the real list, or the stand-in) always reaches the engine first. A stalled
// list used to hit the engine's own limit exactly (Pi: 8 s against 8 s) and
// lose the whole mount.
import { describe, expect, it } from "vitest";

import { CONNECTOR_LIST_DEADLINE_MS, CONNECTOR_LIST_TRANSPORT_MARGIN_MS, ENGINE_MCP_LIST_LIMIT_MS } from "./connector-cache.ts";
import { CODEX_MURAGE_MCP_STARTUP_TIMEOUT_SEC } from "./drivers/codex.ts";
import { claudeMcpStartupEnv } from "./drivers/claude.ts";
import { MCP_BOUND_STARTING_WAIT_MS, MCP_RECONNECT_WAIT_MS } from "./drivers/mcp-readiness.ts";
import { MCP_LIST_TIMEOUT_MS } from "./drivers/pi-mcp-extension.ts";

const bridgeNeedsMs = CONNECTOR_LIST_DEADLINE_MS + CONNECTOR_LIST_TRANSPORT_MARGIN_MS;

describe("the bridge's tools/list deadline against every engine's limit", () => {
  it("is well below the limits of the engines that Murage configures only for its own server (at most half of each)", () => {
    expect(CONNECTOR_LIST_DEADLINE_MS).toBe(8_000);
    const limits: Record<string, number> = {
      pi: MCP_LIST_TIMEOUT_MS,
      codex: CODEX_MURAGE_MCP_STARTUP_TIMEOUT_SEC * 1000,
      shared: ENGINE_MCP_LIST_LIMIT_MS,
    };
    for (const [engine, limit] of Object.entries(limits)) {
      expect(limit, engine).toBeGreaterThan(bridgeNeedsMs);
      expect(limit, engine).toBeGreaterThanOrEqual(2 * CONNECTOR_LIST_DEADLINE_MS);
    }
  });

  // q1025-routinemount (M1-R win): 15 s let the CLI abandon Murage's own servers while a busy computer was still starting them, which
  // sealed the relay before the reply. The CLI now waits the starting bound (45 s) for any server it is connecting, custom ones
  // included; Murage's own gate still never waits for an optional server, so a slow custom server costs the turn nothing more.
  // A build that does not answer mcp_status keeps the CLI's own first-prompt hold, which waits for every pending server, so it stays at 15 s.
  it("Claude's process-wide MCP_TIMEOUT is the starting bound (45 s) when Murage gates the servers, 15 s under the CLI's own hold; the bridge's deadline plus margin is below both", () => {
    expect(MCP_RECONNECT_WAIT_MS).toBe(15_000);
    expect(MCP_BOUND_STARTING_WAIT_MS).toBe(45_000);
    expect(Number(claudeMcpStartupEnv(true).MCP_TIMEOUT)).toBe(45_000);
    expect(Number(claudeMcpStartupEnv(false).MCP_TIMEOUT)).toBe(15_000);
    expect(bridgeNeedsMs).toBeLessThan(15_000);
  });
});
