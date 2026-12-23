// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// Owners: the engine connect bound (claudeMcpStartupEnv MCP_TIMEOUT, mcpEngineConnectBoundMs) = lane q1025-routinemount;
// the relay's drop/seal of a closed engine connection = server/drivers/cli-mount-relay.ts (unchanged); rulings = MAIN.
//
// M1-R win (q1025-canaryrun-r11, MAIN-RULING :16346 (2)): a Windows routine run on a busy 2-core box spawned a new Claude CLI; its
// MCP servers were all still pending when Murage's gate ended (17.8 s), and about 34 s after spawn the CLI abandoned every one of
// them at once at its own connect bound (MCP_TIMEOUT, then 15 s from its late start). Each abandoned connection closed its relay
// socket: "mount unavailable ... cause=socket" for the droppable mounts, and the box (never droppable) sealed the relay, so the
// turn ended before its reply (exit_before_result). A server still starting is not a failed one: the CLI must keep waiting for it
// as long as a bound turn does (MCP_BOUND_STARTING_WAIT_MS).
//
// Real path: ClaudeDriver.sendTurn spawns the fake CLI with the driver's own env, every mount goes through the real CliMountRelay,
// and the fake CLI ends a server connect at the MCP_TIMEOUT it was handed, as the real CLI does (FAKE_CLAUDE_MCP_START_MS=MCP_TIMEOUT).
// Times are scaled: the reconnect wait is 2 s and the starting bound 8 s; the connected-apps server answers 4 s after it starts.
import { chmodSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ensureDirs } from "../config.ts";
import type { ProviderInstance, RuntimeEvent } from "../contracts.ts";
import { recordEvents, type EventRecorder } from "../testing/events.ts";
import { removeTempDir } from "../testing/cleanup.ts";
import { ClaudeDriver, resetClaudeMcpReadinessForTests } from "./claude.ts";
import { resetClaudeVersionGate } from "./claude-guards.ts";
import { fixtureBotFolder } from "../testing/bot-folder-fixture.ts";
import { bindFixtureAdapter } from "../testing/mcp-admission-fixture.ts";
import { setWarmS2rSource } from "./warm-s2r-flag.ts";

setWarmS2rSource(() => ({ warmS2r: true }));
vi.mock("./claude-s2-qualification.ts", async original => {
  const actual = await original<typeof import("./claude-s2-qualification.ts")>();
  const { withClaudeWireReceipt } = await import("../testing/claude-s2-wire-receipt.ts");
  return withClaudeWireReceipt(actual);
});

const FAKE_CLI = join(dirname(fileURLToPath(import.meta.url)), "..", "testing", "fake-claude-cli.ts");
const SLOW_MCP = fileURLToPath(new URL("../testing/fake-slow-start-mcp.mjs", import.meta.url));
const ENV_KEYS = ["FAKE_CLAUDE_DUMP", "FAKE_CLAUDE_MCP_START_MS", "MURAGE_MCP_RECONNECT_WAIT_MS", "MURAGE_MCP_BOUND_STARTING_WAIT_MS"] as const;
const RECONNECT_MS = 2_000;
const STARTING_MS = 8_000;
const SERVER_START_MS = 4_000;

describe("q1025-routinemount: the CLI never abandons a mount that is still starting", () => {
  let instance: ProviderInstance;
  let recorder: EventRecorder;
  let scratch: string;
  let dump: string;

  beforeEach(async () => {
    ensureDirs();
    chmodSync(FAKE_CLI, 0o755);
    scratch = mkdtempSync(join(tmpdir(), "murage-routinemount-"));
    dump = join(scratch, "dump.json");
    process.env.FAKE_CLAUDE_DUMP = dump;
    process.env.FAKE_CLAUDE_MCP_START_MS = "MCP_TIMEOUT";
    process.env.MURAGE_MCP_RECONNECT_WAIT_MS = String(RECONNECT_MS);
    process.env.MURAGE_MCP_BOUND_STARTING_WAIT_MS = String(STARTING_MS);
    instance = await ClaudeDriver.create({
      instanceId: "claude-routinemount",
      displayName: "Claude",
      environment: {},
      enabled: true,
      config: { cli: FAKE_CLI, permissionMode: "bypassPermissions" },
    });
    bindFixtureAdapter(instance.adapter);
    recorder = recordEvents(instance.adapter);
  });

  afterEach(async () => {
    for (const key of ENV_KEYS) delete process.env[key];
    resetClaudeVersionGate();
    resetClaudeMcpReadinessForTests();
    recorder?.stop();
    await instance?.dispose();
    await removeTempDir(scratch);
  });

  it("W1: a required mount that answers after the reconnect wait but inside the starting bound connects, and the turn runs with it", async () => {
    const warned: string[] = [];
    const spy = vi.spyOn(console, "warn").mockImplementation((line: unknown) => { if (typeof line === "string") warned.push(line); });
    const composio = { command: process.execPath, args: [SLOW_MCP], env: { SLOW_MCP_DELAY_MS: String(SERVER_START_MS), SLOW_MCP_TOOLS: "3" } };
    let done: Extract<RuntimeEvent, { type: "turn.completed" }>;
    try {
      const { turnId } = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-routine-cold", text: "Open the page", integrations: { composio } });
      done = await (recorder.until((e) => e.type === "turn.completed" && e.turnId === turnId, 60_000) as Promise<Extract<RuntimeEvent, { type: "turn.completed" }>>);
    } finally { spy.mockRestore(); }
    // The canary's failure: the CLI closed the still-starting mount's relay connection at its connect bound.
    expect(warned.filter((line) => /\[mount-relay\] mount unavailable .*cause=socket|seals the relay/.test(line))).toEqual([]);
    const dumped = JSON.parse(readFileSync(dump, "utf8")) as { env: Record<string, string>; prompt: { message: { content: string } } };
    expect(Number(dumped.env.MCP_TIMEOUT)).toBe(STARTING_MS);
    expect(done).toMatchObject({ ok: true });
    expect(done.toolsUnavailable).toBeUndefined();
    expect(dumped.prompt.message.content).not.toContain("[Murage:");
  }, 60_000);
});
