// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// Owners: the first-prompt gate = server/drivers/acp/core.ts (the bound-starting loop, reused for added servers), its windows =
// server/drivers/mcp-readiness.ts; build + witness = q1026-fuigo151; Windows run = MAIN (WINRUN-REQ).
//
// 1.0.26 GH03 (MAIN-RULING n4:23770, terms n4:23801; customer issues #22 #25 #15 and half of #31): on the real Fuigo engine an added
// MCP server whose start takes longer than the 4 s first-prompt bound (core.ts MCP_OWN_READY_WAIT_MS) was never in the conversation:
// the prompt went out with the server still listed as starting and the model's call got "Tool not found" (real 1.0.51 probe:
// waitedMs=4013 wait=timeout notConnected=fx:initializing tools=fx:0). An added server the engine still lists as starting now gets the
// bound-mount wait (mcpBoundStartingWaitMs, 45 s from the first check, under the 60 s stall floor) with the existing wait chip; a
// failed or unnamed one keeps 4 s; Stop ends the wait; at the bound the turn starts with what is ready, never a refusal.
// Real Fuigo driver (driver dispatch: adapter.sendTurn), fake ACP engine (server/testing/fake-acp-cli.ts) whose list names the
// added server "initializing" for FAKE_ACP_MCP_LIST_SLOW ms and that reports progress (so the 4 s bound applies, as on real Fuigo).
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { ensureDirs } from "../../config.ts";
import type { ProviderDriver, ProviderInstance } from "../../contracts.ts";
import { recordEvents, type EventRecorder } from "../../testing/events.ts";
import { removeTempDirSync } from "../../testing/cleanup.ts";
import { fixtureMountTurn } from "../../testing/mcp-admission-fixture.ts";
import { fixtureBotFolder } from "../../testing/bot-folder-fixture.ts";
import { beginTurnTrace, endTurnTrace } from "../../turn-trace.ts";
import type { AcpConfig } from "./core.ts";
import { FuigoAgentDriver } from "./fuigo.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const cli = join(HERE, "..", "..", "testing", "fake-acp-cli.ts");
const FAKE_MCP = join(HERE, "..", "..", "testing", "fake-c11-mcp.mjs");
const homes: string[] = [];
let instance: ProviderInstance | undefined;
let recorder: EventRecorder | undefined;
beforeEach(() => {
  ensureDirs();
  for (const key of Object.keys(process.env)) if (/KEY|TOKEN|SECRET|PASSWORD|AUTH|CREDENTIAL|MODEL_REFRESH/i.test(key)) vi.stubEnv(key, "");
});
afterEach(async () => {
  recorder?.stop(); recorder = undefined;
  await instance?.dispose().catch(() => {}); instance = undefined;
  vi.unstubAllEnvs();
  for (const home of homes.splice(0)) removeTempDirSync(home);
});

type Ev = { type: string; turnId?: string; itemId?: string; title?: string; ok?: boolean; stopReason?: string | null };
/** One turn with one added server `fx`: when the engine was sent the prompt (ms after the send), the chip, the end. */
async function addedServerTurn(env: Record<string, string>, opts: { stopDuringWait?: boolean; noServer?: boolean; second?: boolean } = {}) {
  const home = mkdtempSync(join(tmpdir(), "murage-gh03-"));
  homes.push(home);
  const log = join(home, "rpc.jsonl");
  writeFileSync(log, "");
  const driver = FuigoAgentDriver as unknown as ProviderDriver<AcpConfig>;
  instance = await driver.create({ instanceId: "gh03", displayName: "Fuigo", enabled: true, config: driver.decodeConfig({ cli, fullAuto: false }),
    environment: { HOME: home, USERPROFILE: home, FAKE_ACP_MODE: "happy", FAKE_ACP_RPC_FULL_LOG: log, FAKE_ACP_MODELS: "fixture-model", FUIGO_API_KEY: "sk-flux-fixture-only",
      FAKE_ACP_MCP_LIST: "all:ready", FAKE_ACP_MCP_PROGRESS: "0", FAKE_ACP_MCP_PROGRESS_METHOD: "_fuigo/mcp/init_progress", ...env } });
  recorder = recordEvents(instance.adapter);
  const threadId = `gh03-${Math.random().toString(36).slice(2, 8)}`;
  const trace: string[] = [];
  vi.stubEnv("MURAGE_TURN_TRACE", "1");
  beginTurnTrace(threadId, line => trace.push(line));
  onTestFinished(() => endTurnTrace(threadId, "fixture-finished"));
  let promptAtMs: number | null = null;
  const turn = fixtureMountTurn({ cwd: fixtureBotFolder(), threadId, text: "go", onEngineWrite: () => { promptAtMs = performance.now() - sentAt; },
    integrations: opts.noServer ? {} : { custom: { fx: { command: process.execPath, args: [FAKE_MCP], env: { FIXTURE_TOOLS: JSON.stringify(["proof_echo"]) } },
      ...(opts.second ? { fy: { command: process.execPath, args: [FAKE_MCP], env: { FIXTURE_TOOLS: JSON.stringify(["other_echo"]) } } } : {}) } } } as never);
  const sentAt = performance.now();
  const sent = await instance.adapter.sendTurn(turn);
  const chipId = `mcp-wait-${sent.turnId}`;
  const completed = (e: Ev) => e.type === "turn.completed" && e.turnId === sent.turnId;
  let stopAt: number | undefined;
  let stopWaitMs: number | undefined;
  let promptedBeforeStop: boolean | null = null;
  if (opts.stopDuringWait) {
    const waiting = await recorder.until(e => e.type === "item.started" && e.itemId === chipId || completed(e), 120_000);
    expect(waiting.type).toBe("item.started");
    promptedBeforeStop = readFileSync(log, "utf8").includes('"session/prompt"');
    stopAt = performance.now();
    void instance.adapter.interruptTurn(threadId as never, sent.turnId as never).catch(() => {});
    await recorder.until(e => e.type === "item.completed" && e.itemId === chipId || completed(e), 120_000);
    stopWaitMs = performance.now() - stopAt;
  }
  const done = await recorder.until(completed, 120_000) as unknown as Ev;
  const stopToTurnEndMs = stopAt === undefined ? undefined : performance.now() - stopAt;
  const events = recorder.events as unknown as Ev[];
  const chip = events.find(e => e.type === "item.started" && e.itemId === chipId);
  const chipDone = events.find(e => e.type === "item.completed" && e.itemId === chipId);
  const readyWait = trace.find(line => line.includes(" phase=mcp.ready.wait "))?.match(/ outcome=(\w+) ms=(\d+)$/);
  const prompted = readFileSync(log, "utf8").includes('"session/prompt"');
  return { done, promptAtMs, prompted, chip, chipDone, stopWaitMs, stopToTurnEndMs, promptedBeforeStop, readyWait };
}

// G1 (12 s server = its tools reach turn 1). BASE RED (767fb5141a): the prompt went out at the 4 s bound with fx still starting.
it("G1 an added server that needs 12 s to start is up before the first prompt goes out, with the existing wait chip", async () => {
  const r = await addedServerTurn({ FAKE_ACP_MCP_LIST_SLOW: JSON.stringify({ fx: 12_000 }), FAKE_ACP_MCP_READY: "1", FAKE_ACP_MCP_READY_DELAY_MS: "12000" });
  expect(r.promptAtMs, "ms from the send to the engine's session/prompt (fx is up at 12 s)").toBeGreaterThanOrEqual(11_500);
  expect(r.promptAtMs, "ms from the send to the prompt: released when fx is up, not at the 45 s bound").toBeLessThan(25_000);
  expect(r.chip?.title, "the existing wait chip, existing words").toBe("Loading fx");
  expect(r.chipDone?.ok, "the chip ends with fx up").toBe(true);
  expect(r.done, "the turn completes").toMatchObject({ ok: true });
}, 150_000);

// G2 (a server that hangs for ever = the turn still starts at the bound, with the chip's words; a 45 s wait is never read as a stall
// and an optional server never refuses the turn). BASE RED: the prompt went out at the 4 s bound.
it("G2 an added server that never starts: the turn starts at the 45 s bound, chip shown, not a stall, not refused", async () => {
  const r = await addedServerTurn({ FAKE_ACP_MCP_LIST_SLOW: JSON.stringify({ fx: 600_000 }) });
  expect(r.done.stopReason, "an added server still starting at the bound never refuses the turn").not.toBe("memory-refused");
  expect(r.promptAtMs, "ms from the send to the prompt: the whole bound-starting wait").toBeGreaterThanOrEqual(40_000);
  expect(r.promptAtMs, "ms from the send to the prompt: below the 60 s stall floor").toBeLessThan(60_000);
  expect(r.chip?.title, "the existing wait chip, existing words").toBe("Loading fx");
  expect(r.chipDone?.ok, "the chip ends with fx still not up").toBe(false);
  expect(r.done, "the turn runs with what is ready: completed, not refused, not a stall").toMatchObject({ ok: true });
}, 150_000);

// Measure the cancelled readiness wait separately from native process teardown.
it("G3 Stop during the wait for a starting added server ends the turn at once, with no prompt sent", async () => {
  const r = await addedServerTurn({ FAKE_ACP_MCP_LIST_SLOW: JSON.stringify({ fx: 600_000 }) }, { stopDuringWait: true });
  expect(r.promptedBeforeStop, "a prompt sent before the Stop (the wait had already been cut short)").toBe(false);
  expect(r.stopWaitMs, "ms from Stop to the readiness wait ending").toBeLessThan(1_500);
  expect(r.stopToTurnEndMs, "ms from Stop to turn.completed").toBeLessThan(1_500);
  expect(r.promptAtMs, "a prompt write accepted on the cancelled turn").toBeNull();
  expect(r.prompted, "a prompt sent after the Stop").toBe(false);
  expect(r.done.ok === false || r.done.stopReason === "cancelled" || r.done.stopReason === "interrupted", JSON.stringify(r.done)).toBe(true);
}, 150_000);

// GUARDS (GREEN on base by design): what the ruling keeps as it was.
it("G4 guard: an added server that is up at once clears readiness without a chip", async () => {
  const r = await addedServerTurn({ FAKE_ACP_MCP_READY: "1" });
  expect(r.readyWait?.[1]).toBe("ready");
  expect(Number(r.readyWait?.[2]), "ms at the MCP readiness gate").toBeLessThan(2_000);
  expect(r.promptAtMs, "ms from the send to the prompt").toBeLessThan(2_000);
  expect(r.prompted).toBe(true);
  expect(r.chip, "no chip").toBeUndefined();
  expect(r.done).toMatchObject({ ok: true });
}, 60_000);

it("G5 guard: an added server the engine reports failed keeps the 4 s bound (no chip)", async () => {
  const r = await addedServerTurn({ FAKE_ACP_MCP_LIST_OVERRIDE: JSON.stringify({ fx: "failed" }) });
  expect(r.promptAtMs, "ms from the send to the prompt").toBeLessThan(6_000);
  expect(r.chip, "no chip").toBeUndefined();
  expect(r.done).toMatchObject({ ok: true });
}, 60_000);

it("G6 guard: an added server the engine's list does not name keeps the 4 s bound (no chip)", async () => {
  const r = await addedServerTurn({ FAKE_ACP_MCP_LIST: "{}" });
  expect(r.readyWait?.[1]).toBe("timeout");
  expect(Number(r.readyWait?.[2]), "ms at the MCP readiness gate").toBeLessThan(6_000);
  expect(r.promptAtMs, "ms from the send to the prompt").toBeLessThan(6_000);
  expect(r.prompted).toBe(true);
  expect(r.chip, "no chip").toBeUndefined();
  expect(r.done).toMatchObject({ ok: true });
}, 60_000);

it("G7 guard: a turn with no added server skips the readiness gate and prompt chip", async () => {
  const r = await addedServerTurn({ FAKE_ACP_MCP_LIST_SLOW: JSON.stringify({ fx: 600_000 }) }, { noServer: true });
  expect(r.readyWait).toBeUndefined();
  expect(r.promptAtMs, "ms from the send to the prompt").toBeLessThan(2_000);
  expect(r.prompted).toBe(true);
  expect(r.chip, "no chip").toBeUndefined();
  expect(r.done).toMatchObject({ ok: true });
}, 60_000);

// G8 (ASTRA pass 2 High, :23801 "only while every unproven mount is one the engine itself lists as starting"): a starting server beside
// a FAILED one keeps the first window (15 s), never the 45 s bound. BASE RED at the >= 10 s line (the prompt went out at the 4 s bound).
it("G8 a starting added server beside a failed one waits only the first window, not the 45 s bound", async () => {
  const r = await addedServerTurn({ FAKE_ACP_MCP_LIST_SLOW: JSON.stringify({ fx: 600_000 }), FAKE_ACP_MCP_LIST_OVERRIDE: JSON.stringify({ fy: "failed" }) }, { second: true });
  expect(r.promptAtMs, "ms from the send to the prompt: the starting server had its first window").toBeGreaterThanOrEqual(10_000);
  expect(r.promptAtMs, "ms from the send to the prompt: a failed server beside it keeps the first window, not the 45 s bound").toBeLessThan(25_000);
  expect(r.done).toMatchObject({ ok: true });
}, 90_000);
