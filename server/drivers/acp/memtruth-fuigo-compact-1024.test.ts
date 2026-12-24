// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// q1024-memtruth (ASTRA-MEMCLAIMS row 4, Astra/Fable/Opus High): after Fuigo compacts its context on its own (auto_compact_completed on
// _fuigo/session_notification), the next prompt on that thread carries the recovery line; a failed or cancelled compaction adds none; a
// turn that carried the line and then failed leaves it for the next prompt, and only a turn that ends ok spends it. Real FuigoAgentDriver,
// scripted fake Fuigo (fake-acp-cli fuigo-script); every value here is fake. A carrying turn the owner stopped leaves the line too, also when
// Fuigo answers the cancel with end_turn (Opus :9547 H2, Fable :9549 H2). Each row runs on its own thread, so no row sees another's mark.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { DATA_DIR, ensureDirs } from "../../config.ts";
import type { ProviderDriver, ProviderInstance, RuntimeEvent, SendTurnInput } from "../../contracts.ts";
import { bindFixtureAdapter } from "../../testing/mcp-admission-fixture.ts";
import { recordEvents, type EventRecorder } from "../../testing/events.ts";
import { removeTempDirSync } from "../../testing/cleanup.ts";
import type { AcpConfig } from "./core.ts";
import { FuigoAgentDriver } from "./fuigo.ts";
import { replayMetadata } from "../../turn-context.ts";
import { decorateMemoryInstance } from "../../harness/memory-adapter.ts";
import { droppedPinAddresses } from "../../memory/bundle.ts";
import { murageTool } from "../../murage-tool-surface.ts";
import { MEMORY_REFERENCE_CLOSE, MEMORY_REFERENCE_OPEN, MEMORY_REFERENCE_PREAMBLE, type MemoryBundle } from "../../../shared/memory.ts";

vi.mock("../../env-path.ts", async (original) => {
  const real = await original<typeof import("../../env-path.ts")>();
  return {
    ...real,
    captureOwnerEnv: vi.fn(async () => {
      const env: Record<string, string> = {};
      for (const [name, value] of Object.entries(process.env)) if (typeof value === "string") env[name] = value;
      return { env: { ...env, PATH: real.augmentedPath() }, capture: "session" as const };
    }),
  };
});

const cli = fileURLToPath(new URL("../../testing/fake-acp-cli.ts", import.meta.url));
const homes: string[] = [];
let instance: ProviderInstance | undefined;
let recorder: EventRecorder | undefined;

beforeEach(() => {
  ensureDirs();
  for (const key of Object.keys(process.env)) if (/KEY|TOKEN|SECRET|PASSWORD|AUTH|CREDENTIAL|MODEL_REFRESH/i.test(key)) vi.stubEnv(key, "");
});
afterEach(async () => {
  recorder?.stop();
  recorder = undefined;
  await instance?.dispose();
  instance = undefined;
  vi.unstubAllEnvs();
  for (const home of homes.splice(0)) removeTempDirSync(home);
});

type Step = Record<string, unknown>;
const chunk = (at: number, text = "Hello. "): Step => ({ at, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } });
const notify = (at: number, sessionUpdate: string): Step => ({ at, rail: "_fuigo/session_notification", update: { sessionUpdate } });
const endTurn = (at: number): Step => ({ at, result: { stopReason: "end_turn" } });
const failTurn = (at: number): Step => ({ at, error: { code: -32603, message: "fixture provider failure" } });
const RECOVERY = /\[This engine compacted its context since your last reply, so earlier details may be summarized or missing\. Murage keeps the full record: before relying on an earlier detail, look it up with memory_search or thread_search when those tools are available, and if you cannot, tell the user you only have part of the history\.\]\n\n/;

async function fuigo(threadId: string, integrations?: SendTurnInput["integrations"], engineEnv: Record<string, string> = {}, memoryDecorated = false) {
  const home = mkdtempSync(join(tmpdir(), "murage-memtruth-fuigo-"));
  homes.push(home);
  const scriptFile = join(home, "script.json"), promptDump = join(home, "prompt.json"), spawnDump = join(home, "spawn.json");
  // q1024-toolaudit: a turn with Murage mounts needs the engine to list and hold them, as in acp/murage-surface.test.ts
  const mcpEnv: Record<string, string> = integrations ? { FAKE_ACP_DUMP: spawnDump, FAKE_ACP_MCP_LIST: "all:ready", FAKE_ACP_MCP_CONNECT: "1",
    FAKE_ACP_MCP_READY_AFTER_LIST: "1", FAKE_ACP_MCP_READY_METHOD: "_fuigo/mcp_initialized" } : {};
  const driver = FuigoAgentDriver as unknown as ProviderDriver<AcpConfig>;
  const start = async () => {
    instance = await driver.create({ instanceId: "memtruth-fuigo", displayName: "Fuigo", enabled: true,
      config: driver.decodeConfig({ cli, fullAuto: true }),
      environment: { HOME: home, USERPROFILE: home, FAKE_ACP_MODE: "fuigo-script", FAKE_ACP_SCRIPT_FILE: scriptFile, FAKE_ACP_PROMPT_DUMP: promptDump,
        FAKE_ACP_MCP_READY: "1", FAKE_ACP_MODELS: "fixture-model", FUIGO_API_KEY: "sk-flux-fixture-only", ...mcpEnv, ...engineEnv } });
    if (integrations) bindFixtureAdapter(instance.adapter);
    // the registry's memory decorator (harness/memory-adapter.ts), which delivers the remembered-context frame once per session
    if (memoryDecorated) instance = decorateMemoryInstance(instance);
    recorder = recordEvents(instance.adapter);
  };
  await start();
  /** Murage restarts: the driver instance goes and a new one starts on the same data folder. */
  const restart = async () => { recorder!.stop(); await instance!.dispose(); await start(); };
  const sent: string[] = [];
  const turn = async (text: string, script: Step[], ok: boolean, extra: Partial<SendTurnInput> = {}) => {
    writeFileSync(scriptFile, JSON.stringify(script));
    writeFileSync(promptDump, "null");
    const { turnId } = await instance!.adapter.sendTurn({ threadId, text, cwd: home, ...(integrations ? { integrations } : {}), ...extra });
    const done = await recorder!.until((e) => e.type === "turn.completed" && e.turnId === turnId, 15_000) as RuntimeEvent & { ok: boolean };
    expect(done).toMatchObject({ ok });
    sent.push(promptText());
  };
  const promptText = () => {
    const prompt = JSON.parse(readFileSync(promptDump, "utf8")) as Array<{ type: string; text?: string }> | null;
    return String(prompt?.find((part) => part.type === "text")?.text ?? "");
  };
  /** The owner presses Stop once Fuigo has taken the prompt; Fuigo then ends the prompt with `answer` (its reply to session/cancel). */
  const stopped = async (text: string, answer: "cancelled" | "end_turn") => {
    const gate = join(home, `answer-${sent.length}`);
    writeFileSync(scriptFile, JSON.stringify([chunk(20), { at: 0, gate, result: { stopReason: answer } }]));
    writeFileSync(promptDump, "null");
    const { turnId } = await instance!.adapter.sendTurn({ threadId, text, cwd: home });
    await vi.waitFor(() => expect(promptText()).toMatch(new RegExp(`${text}$`)), { timeout: 15_000, interval: 20 });
    await recorder!.until((e) => e.turnId === turnId && JSON.stringify(e).includes("Hello. "), 15_000);
    const stop = instance!.adapter.interruptTurn(threadId);
    writeFileSync(gate, "answer");
    await recorder!.until((e) => e.type === "turn.completed" && e.turnId === turnId, 15_000);
    await stop;
    sent.push(promptText());
  };
  const mounted = () => (JSON.parse(readFileSync(spawnDump + ".mcp.json", "utf8")) as Array<{ name: string }>).map((server) => server.name);
  return { turn, stopped, restart, carried: () => sent.map((text) => RECOVERY.test(text)), sent, mounted };
}

describe("q1024-memtruth row 4: Fuigo auto-compaction", () => {
  it("M304 uses full room history for a new session with a reissued id, and preserves recall on the next load", async () => {
    const history = mkdtempSync(join(tmpdir(), "murage-room-history-"));
    homes.push(history);
    const memory = { command: process.execPath, args: [fileURLToPath(new URL("../../testing/fake-idle-mcp.mjs", import.meta.url)), "fixture-memory"], env: {} };
    const f = await fuigo("t-room-history", { memory }, { FAKE_ACP_SESSION_HISTORY_DIR: history }, true);
    const current = "next room question";
    const earlier = "the earlier room exchange";
    const roomResumeText = `${current}\n${murageTool("memory_get")}`;
    const room = { roomMember: true as const, resumeCursor: "fake-acp-session", roomResumeText };
    const reply = [chunk(20), endTurn(40)];
    await f.turn(`${earlier}\n${roomResumeText}`, reply, true, room);
    expect(f.sent[0]).toContain(earlier);
    const bundle: MemoryBundle = { bundleId: "room-fixture", text: "Remember the fixture deadline.", policyRevision: 1, deletionEpoch: 0,
      tokenCount: 6, recordVersions: [], sourceVersions: [] };
    await f.turn(`${earlier}\n${roomResumeText}`, reply, true, { ...room, memoryContext: bundle });
    expect(f.sent[1]).not.toContain(earlier);
    expect(f.sent[1]).toContain(bundle.text);
    expect(f.sent[1]).toContain(current);
    const mountedName = f.mounted().find(name => name.startsWith("murage-memory"));
    expect(mountedName).toBeDefined();
    expect(f.sent[1]).toContain(`use_tool with tool_name "${mountedName}__memory_get"`);
  }, 60_000);

  it("W4-FUIGO-COMPACT the prompt after a completed auto-compaction carries the recovery line once; a failed or cancelled one adds none", async () => {
    const f = await fuigo("t-fuigo-compact");
    await f.turn("first question", [chunk(20), notify(40, "auto_compact_started"), notify(60, "auto_compact_completed"), endTurn(80)], true);
    await f.turn("second question", [chunk(20), notify(40, "auto_compact_started"), notify(60, "auto_compact_failed"), endTurn(80)], true);
    await f.turn("third question", [chunk(20), notify(40, "auto_compact_started"), notify(60, "auto_compact_cancelled"), endTurn(80)], true);
    await f.turn("fourth question", [chunk(20), endTurn(40)], true);
    expect(f.carried()).toEqual([false, true, false, false]);
    expect(f.sent[1]).toMatch(/second question$/);
  }, 60_000);

  // q1024-toolaudit W-COMPACT-FUIGO (OPUS :11873 class sweep): Fuigo reaches Murage's MCP tools only through use_tool, so the recovery
  // line's bare memory_search / thread_search named tools Fuigo cannot call. With the bot's memory mounted, the line names both through
  // use_tool under this session's memory mount.
  it("W-COMPACT-FUIGO with memory mounted, the recovery line names memory_search and thread_search through use_tool under the session mount", async () => {
    const memory = { command: process.execPath, args: [fileURLToPath(new URL("../../testing/fake-idle-mcp.mjs", import.meta.url)), "fixture-memory"], env: {} };
    const f = await fuigo("t-fuigo-compact-tools", { memory });
    await f.turn("first question", [chunk(20), notify(40, "auto_compact_started"), notify(60, "auto_compact_completed"), endTurn(80)], true);
    await f.turn("second question", [chunk(20), endTurn(40)], true);
    expect(f.sent[1]).toMatch(/second question$/);
    const named = /look it up with use_tool with tool_name "([^"]+)__memory_search" or use_tool with tool_name "\1__thread_search" when those tools are available/.exec(f.sent[1]!);
    expect(named?.[1], "recovery line names the memory tools through use_tool").toBeTruthy();
    expect(f.mounted()).toContain(named![1]);
  }, 60_000);

  // q1024-toolaudit W-REPLAY-FUIGO (ASTRA r3 / FABLE :11956 High 1): when the stored session cannot be restored, the driver rebuilds the
  // prompt from the transcript and turn.replayMetadata (acp/core.ts replayTurn) after the turn was rendered, so the omitted-lines notice in
  // that metadata still named bare memory_search / thread_search, which Fuigo can reach only through use_tool. The engine answers
  // session/load with null (session gone), the way a real agent may.
  it("W-REPLAY-FUIGO after a failed session restore, the replayed omitted-lines notice names memory_search and thread_search through use_tool under the session mount", async () => {
    const memory = { command: process.execPath, args: [fileURLToPath(new URL("../../testing/fake-idle-mcp.mjs", import.meta.url)), "fixture-memory"], env: {} };
    const f = await fuigo("t-fuigo-replay-tools", { memory }, { FAKE_ACP_LOAD_NULL: "1" });
    await f.turn("latest question", [chunk(20), endTurn(40)], true, { resumeCursor: "fixture-gone-session", replayMetadata: replayMetadata(5),
      transcript: [{ id: "row-1", role: "user", text: "earlier question" }, { id: "row-2", role: "assistant", text: "earlier answer" }] });
    expect(f.sent[0]).toContain("[Your previous session could not be restored. Continue from this conversation history:]");
    expect(f.sent[0]).toContain("earlier answer");
    const named = /look it up with use_tool with tool_name "([^"]+)__memory_search" or use_tool with tool_name "\1__thread_search" when those tools are available/.exec(f.sent[0]!);
    expect(named?.[1], "replayed notice names the memory tools through use_tool").toBeTruthy();
    expect(f.mounted()).toContain(named![1]);
  }, 60_000);

  // q1024-toolaudit W-FRAME-FUIGO-2TURN (ASTRA :11982 High, ASTRA :12032): the remembered-context frame is kept across turns. Fuigo
  // mounted memory under a new alias every turn then, so a frame naming turn 1's alias pointed turn 2 at a server that is no longer
  // mounted. H104 (1) (MAIN-RULING TRAIN 2 REDS :24898): the name is the chat's now (acp/fuigo-memory-permission.ts fuigoMemoryAliasFor),
  // the same on turn 2, and new only on a turn whose memory was reset (memoryAliasReset); turn 3 is that turn. The fake engine opens its own session id (FAKE_ACP_UNIQUE_SESSIONS), keeps each session's
  // prompts on disk and restores them on session/load (FAKE_ACP_SESSION_HISTORY_DIR), and on turn 2 its model calls memory_get the way
  // the RESTORED turn-1 frame names it, reading this turn's binding line as a model does; the call goes through the server the session
  // was handed under that name to the memory server, which must answer it.
  it("W-FRAME-FUIGO-2TURN turn 2 calls memory_get as the restored turn-1 frame names it, and the call resolves on turn 2's mount", async () => {
    const work = mkdtempSync(join(tmpdir(), "murage-frame-2turn-"));
    homes.push(work);
    const memoryCalls = join(work, "memory-calls.jsonl"), toolLog = join(work, "tool-calls.jsonl"), history = join(work, "history");
    mkdirSync(history);
    const memory = { command: process.execPath, args: [fileURLToPath(new URL("../../testing/fake-idle-mcp.mjs", import.meta.url)), "fixture-memory-tools", memoryCalls], env: {} };
    const threadId = "t-fuigo-frame-2turn";
    const f = await fuigo(threadId, { memory }, { FAKE_ACP_UNIQUE_SESSIONS: "1", FAKE_ACP_SESSION_HISTORY_DIR: history, FAKE_ACP_TOOL_LOG: toolLog }, true);
    const pins = [{ id: `pin-a-${"0".repeat(80)}`, version: 1 }, { id: `pin-b-${"0".repeat(80)}`, version: 2 }];
    const pinLine = Array.from({ length: 2000 }, (_, at) => droppedPinAddresses(pins, at)).find((line) => line.includes("pin-a-") && line.includes(" more that "));
    expect(pinLine, "the real dropped-pin line names one pin and counts the other").toBeTruthy();
    const frame = [MEMORY_REFERENCE_PREAMBLE, MEMORY_REFERENCE_OPEN, '- m1 (you said; fact) "The budget is fixed."', MEMORY_REFERENCE_CLOSE].join("\n") + pinLine;
    const memoryContext: MemoryBundle = { bundleId: "bundle-fixture", text: frame, policyRevision: 1, deletionEpoch: 0, tokenCount: 1, recordVersions: [{ id: "rec-1", version: 1 }], sourceVersions: [] };
    await f.turn("first question", [chunk(20), endTurn(40)], true, { memoryContext });
    expect(f.sent[0]).toContain("Background memory (reference only)");
    const firstAlias = f.mounted().find((name) => name.startsWith("murage-memory"));
    const sessions = () => recorder!.events.flatMap((e) => e.type === "session.started" ? [(e as RuntimeEvent & { sessionId: string }).sessionId] : []);
    const [sessionId] = sessions();
    expect(sessionId, "the engine opened its own session id, not the fixture default").toMatch(/^fake-acp-session-[0-9a-f-]+-\d+$/);
    // memory_get as the frame's preamble names it, memory_search as its dropped-pin line names it
    const useTool: Step = { at: 40, useTool: [{ tool: "memory_get", arguments: { id: "m1" } }, { tool: "memory_search", arguments: { query: "pin" } }], thenResult: { stopReason: "end_turn" } };
    await f.turn("second question", [chunk(20), useTool], true, { memoryContext, resumeCursor: sessionId });
    expect(sessions().at(-1), "turn 2 loads the session that holds turn 1's frame").toBe(sessionId);
    expect(f.sent[1]).toMatch(/second question$/);
    const secondAlias = f.mounted().find((name) => name.startsWith("murage-memory"));
    expect(secondAlias, "the chat keeps its memory name between the turns").toBe(firstAlias);
    const calls = readFileSync(toolLog, "utf8").trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(calls.map((call) => call.tool)).toEqual(["memory_get", "memory_search"]);
    for (const call of calls) {
      expect(call, "the engine read the tool from turn 1's prompt, restored with the session").toMatchObject({ sessionId, restoredPrompts: 1 });
      expect(call.fromHistory, `the restored frame names ${call.tool} through use_tool`).toBeTruthy();
      expect(call.server, `turn 2 dispatches ${call.tool} to the memory server mounted for turn 2`).toBe(secondAlias);
      expect(call.status, "the use_tool call resolves").toBe("completed");
    }
    expect(readFileSync(memoryCalls, "utf8").trim().split("\n").map((line) => JSON.parse(line)), "the calls reached the memory server").toEqual([{ name: "memory_get", arguments: { id: "m1" } }, { name: "memory_search", arguments: { query: "pin" } }]);
    // a turn whose memory was revoked, rebuilt or turned off (index.ts sets memoryAliasReset) mounts memory under a new name
    await f.turn("third question", [chunk(20), endTurn(40)], true, { memoryContext, resumeCursor: sessionId, memoryAliasReset: true });
    expect(f.mounted().find((name) => name.startsWith("murage-memory")), "a memory reset gives the chat a new memory name").not.toBe(firstAlias);
  }, 60_000);

  it("W4-FUIGO-COMPACT-FAIL a turn that failed after its prompt was taken leaves the recovery line for the next prompt", async () => {
    const f = await fuigo("t-fuigo-compact-fail");
    await f.turn("first question", [chunk(20), notify(40, "auto_compact_started"), notify(60, "auto_compact_completed"), endTurn(80)], true);
    await f.turn("failed question", [chunk(20), failTurn(40)], false);
    await f.turn("second question", [chunk(20), endTurn(40)], true);
    await f.turn("third question", [chunk(20), endTurn(40)], true);
    expect(f.carried()).toEqual([false, true, true, false]);
  }, 60_000);

  it("W4-FUIGO-COMPACT-RESTART a restart between the compaction and the next prompt keeps the recovery line", async () => {
    const f = await fuigo("t-fuigo-compact-restart");
    await f.turn("first question", [chunk(20), notify(40, "auto_compact_started"), notify(60, "auto_compact_completed"), endTurn(80)], true);
    await f.restart();
    // what a new process reads: the mark is on disk once the old instance is gone
    const marksFile = join(DATA_DIR, "engine-compaction-marks.json");
    const onDisk = existsSync(marksFile) ? Object.keys(JSON.parse(readFileSync(marksFile, "utf8")) as object) : [];
    await f.turn("after restart", [chunk(20), endTurn(40)], true);
    expect(f.carried()).toEqual([false, true]);
    expect(onDisk).toContain("t-fuigo-compact-restart");
  }, 60_000);

  it("W4-FUIGO-COMPACT-STOP a carrying turn the owner stopped leaves the recovery line for the next prompt", async () => {
    const f = await fuigo("t-fuigo-compact-stop");
    await f.turn("first question", [chunk(20), notify(40, "auto_compact_started"), notify(60, "auto_compact_completed"), endTurn(80)], true);
    await f.stopped("stopped question", "cancelled");
    await f.turn("second question", [chunk(20), endTurn(40)], true);
    await f.turn("third question", [chunk(20), endTurn(40)], true);
    expect(f.carried()).toEqual([false, true, true, false]);
  }, 60_000);

  it("W4-FUIGO-COMPACT-STOP-ENDTURN a stopped carrying turn that Fuigo still ends with end_turn leaves the recovery line", async () => {
    const f = await fuigo("t-fuigo-compact-stop-end");
    await f.turn("first question", [chunk(20), notify(40, "auto_compact_started"), notify(60, "auto_compact_completed"), endTurn(80)], true);
    await f.stopped("stopped question", "end_turn");
    await f.turn("second question", [chunk(20), endTurn(40)], true);
    await f.turn("third question", [chunk(20), endTurn(40)], true);
    expect(f.carried()).toEqual([false, true, true, false]);
  }, 60_000);
});
