// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// Owner: ACP driver MCP gate (acp/core.ts), lane q1026-kill-acpbackoff (KILLLIST-1025 L3 / A8). Rulings: MAIN.
// 1.0.26 L3: the per-thread ACP backoff (60 s doubling to 15 min) is deleted. A decided owner turn whose required mount failed runs with
// the existing "tools unavailable" notice on every turn of the thread, with no window that skips a server; every other audience (room
// member, guest, undecided owner) keeps the gate and is refused. Real driver dispatch: fake ACP engine process, real mount relay and
// child, real fenced submit; the gate's own line is read from console.info.
import { chmodSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ensureDirs } from "../../config.ts";
import type { ProviderInstance } from "../../contracts.ts";
import { recordEvents } from "../../testing/events.ts";
import { fixtureMountTurn } from "../../testing/mcp-admission-fixture.ts";
import { removeTempDir } from "../../testing/cleanup.ts";
import { createAcpDriver, resetAcpMcpReadinessForTests, type AcpSupport } from "./core.ts";
import * as native from "../engine-input.ts";

const CLI = fileURLToPath(new URL("../../testing/fake-acp-cli.ts", import.meta.url));
const support: AcpSupport = {
  driverKind: "fuigoAgent", displayName: "Gate ACP", asksBeforeReads: true, defaultCli: CLI, nativeSource: "acpbackoff-kill.acp",
  models: { default: "", options: [] }, loginNote: "fixture", spawnArgs: () => [],
  pickAuthMethod: () => null, authFailure: "continue", isAuthenticated: () => true,
  pooledSessions: true, mcpListMethod: "_fuigo/mcp/list", fluxReach: () => "elsewhere",
};
const ALIVE = ["-e", "process.stdin.resume()"];
let root: string, instance: ProviderInstance | undefined;
let prompts: number;
const gateLines: string[] = [];
beforeEach(() => {
  resetAcpMcpReadinessForTests(); ensureDirs(); chmodSync(CLI, 0o755);
  root = mkdtempSync(join(tmpdir(), "acpbackoff-kill-"));
  vi.stubEnv("MURAGE_ACP_POOL", "1");
  vi.stubEnv("FAKE_ACP_RPC_LOG", join(root, "rpc.jsonl"));
  // The agents mount is alive but the engine lists it as failed on every turn (a backend that keeps failing).
  vi.stubEnv("FAKE_ACP_MCP_LIST", "all:error");
  vi.stubEnv("MURAGE_MCP_RECOVERY_MS", "1500");
  prompts = 0; gateLines.length = 0;
  const submit = native.fencedSubmit;
  // Observation only: every frame still goes through the real fenced submit.
  vi.spyOn(native, "fencedSubmit").mockImplementation((turn, write, serialized, validate) =>
    submit(turn, () => { if (serialized && JSON.parse(serialized).method === "session/prompt") prompts++; return write(); }, serialized, validate));
  const info = console.info.bind(console);
  vi.spyOn(console, "info").mockImplementation((...args: unknown[]) => { if (String(args[0]).startsWith("acp mcp gate ")) gateLines.push(String(args[0])); info(...args); });
});
afterEach(async () => {
  await instance?.dispose(); instance = undefined;
  vi.restoreAllMocks(); vi.unstubAllEnvs();
  await removeTempDir(root);
});
async function turns(audience: { audience: "owner" | "non-owner"; decidedOwner: boolean }, count: number) {
  instance = await createAcpDriver(support).create({ instanceId: "acpbackoff-kill", displayName: "Gate ACP", enabled: true,
    environment: { HOME: root }, config: { cli: CLI, fullAuto: false } });
  const records = recordEvents(instance.adapter);
  const done: Array<{ ok?: boolean; stopReason?: string | null; toolsUnavailable?: string[] }> = [];
  // Every turn on one thread, well inside the deleted 60 s window.
  for (let n = 0; n < count; n++) {
    const sent = await instance.adapter.sendTurn(fixtureMountTurn({ threadId: "acpbackoff-thread", cwd: root, text: "hello",
      warmIdentity: { botId: "acpbackoff-bot", ...audience }, integrations: { agents: { command: process.execPath, args: ALIVE, env: {} } } }));
    done.push(await records.until(e => e.type === "turn.completed" && e.turnId === sent.turnId, 40_000) as never);
  }
  return done;
}

describe("1.0.26 L3: no ACP per-thread backoff; owner turns run with the notice, every other audience keeps the gate", () => {
  it("W1: a decided owner's three turns in a row with a failing required mount are each prompted and told the tools are unavailable", async () => {
    const done = await turns({ audience: "owner", decidedOwner: true }, 3);
    expect(done.map(turn => ({ ok: turn.ok, unavailable: turn.toolsUnavailable }))).toEqual(new Array(3).fill({ ok: true, unavailable: ["messaging other bots"] }));
    expect(prompts).toBe(3);
    // The gate line has no backoff field: nothing is held back per thread.
    expect(gateLines.filter(line => line.includes("backedOff="))).toEqual([]);
  }, 90_000);
  for (const row of [{ id: "K1-undecided", audience: { audience: "owner" as const, decidedOwner: false } },
    { id: "K2-room-or-guest", audience: { audience: "non-owner" as const, decidedOwner: false } }]) {
    it(`${row.id}: every turn of a non-owner audience with the same failing mount is still refused, never prompted`, async () => {
      const done = await turns(row.audience, 2);
      expect(done.map(turn => ({ ok: turn.ok, stopReason: turn.stopReason }))).toEqual(new Array(2).fill({ ok: false, stopReason: "memory-refused" }));
      expect(prompts).toBe(0);
    }, 90_000);
  }
});
