import { useOutsideStoreFixture } from "../testing/outside-store-fixture.ts";
import { fixtureBotFolder } from "../testing/bot-folder-fixture.ts";
// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// When a Pi turn is really over (designs/PI-SETTLE-AGENT-END-1013.md). The frame orders below are recorded from
// real pi 1.4.0 (scenario names match reports-1012/pi-settle/r2-evidence).
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { DATA_DIR, ensureDirs } from "../config.ts";
import type { ProviderInstance, RuntimeEvent } from "../contracts.ts";
import { removeTempDirSync } from "../testing/cleanup.ts";
import { recordEvents, type EventRecorder } from "../testing/events.ts";
import { invalidateCliVersions } from "../cli-version-cache.ts";
import { resetIsolationCache } from "./isolation-cache.ts";
import { PI_TURN_MIN, PiDriver, piRefusedLine } from "./pi.ts";

const FAKE_CLI = join(dirname(fileURLToPath(import.meta.url)), "..", "testing", "fake-pi-cli.ts");
type Frame = Record<string, unknown>;
const usage = (input: number, output: number) => ({ input, output });
const text = (delta: string): Frame => ({ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta } });
const opened: Frame = { type: "message_start", message: { role: "assistant" } };
const ended = (stopReason: string, extra: Frame = {}): Frame => ({ type: "message_end", message: { role: "assistant", stopReason, ...extra } });
const turnEnd = (stopReason: string, extra: Frame = {}): Frame => ({ type: "turn_end", message: { role: "assistant", stopReason, ...extra }, toolResults: [] });
const agentEnd = (willRetry = false): Frame => ({ type: "agent_end", willRetry });
const settledFrame = (aborted = false): Frame => ({ type: "agent_settled", aborted });
const start: Frame[] = [{ type: "agent_start" }, { type: "turn_start" }, opened];
const done = (reply: string, u = usage(10, 2)): Frame[] => [opened, text(reply), ended("stop", { usage: u }), turnEnd("stop", { usage: u }), agentEnd(), settledFrame()];
const retryStart = (attempt: number, errorMessage = "500: upstream failed"): Frame => ({ type: "auto_retry_start", attempt, maxAttempts: 3, delayMs: 2000, errorMessage });

const scratch: string[] = [];
let instance: ProviderInstance | undefined;
let recorder: EventRecorder | undefined;
beforeEach(() => { ensureDirs(); chmodSync(FAKE_CLI, 0o755); });
afterEach(async () => {
  recorder?.stop();
  await instance?.dispose().catch(() => {});
  instance = undefined;
  for (const dir of scratch.splice(0)) removeTempDirSync(dir);
});
const tempDir = () => { const dir = mkdtempSync(join(tmpdir(), "murage-pi-settle-")); scratch.push(dir); return dir; };
const create = async (environment: Record<string, string>) => {
  instance = await PiDriver.create({ instanceId: "pi-settle", displayName: "Pi", environment, enabled: true, config: { cli: FAKE_CLI, fullAuto: false } });
  recorder = recordEvents(instance.adapter);
  return instance;
};
/** One turn over a recorded frame order; resolves at its one terminal event. */
const playTurn = async (frames: Frame[], environment: Record<string, string> = {}) => {
  const dir = tempDir(), script = join(dir, "script.json");
  writeFileSync(script, JSON.stringify(frames));
  await create({ FAKE_PI_SCRIPT: script, ...environment });
  const { turnId } = await instance!.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: `t-${Math.random().toString(36).slice(2)}`, text: "go" });
  const completed = await recorder!.until((e) => e.type === "turn.completed" && e.turnId === turnId) as Extract<RuntimeEvent, { type: "turn.completed" }>;
  return { turnId, completed };
};
const ofType = <T extends RuntimeEvent["type"]>(type: T) => recorder!.events.filter((e) => e.type === type) as Array<Extract<RuntimeEvent, { type: T }>>;
const replies = () => ofType("item.completed").filter((e) => e.itemType === "assistant_text").map((e) => (e as { text: string }).text);
const errors = () => ofType("runtime.error").map((e) => e.message);
const dumpRows = (file: string) => readFileSync(file, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as { uiResponse?: { id: string; cancelled?: boolean } });
const settle = () => new Promise((resolve) => setTimeout(resolve, 150));

describe("a turn ends at agent_settled, with its result read from the last assistant message", () => {
  it("tool calls with finish_reason stop reach the second round's reply (tool_finish_stop)", async () => {
    const { completed } = await playTurn([...start, ended("stop", { usage: usage(5, 1) }),
      { type: "tool_execution_start", toolCallId: "c1", toolName: "read", args: {} }, { type: "tool_execution_end", toolCallId: "c1", toolName: "read", isError: false },
      turnEnd("stop", { usage: usage(5, 1) }), { type: "turn_start" }, ...done("the reply")]);
    expect(completed).toMatchObject({ ok: true, stopReason: "end_turn", usage: { input: 15, output: 3 } });
    expect(replies()).toEqual(["the reply"]);
  });

  it("a retry that succeeds is one reply and no error, with no reset when nothing streamed (retry_then_ok)", async () => {
    const { completed } = await playTurn([...start, ended("error", { errorMessage: "500: upstream failed" }), turnEnd("error"), agentEnd(true), retryStart(1), { type: "agent_start" }, ...done("whole"), { type: "auto_retry_end", success: true }]);
    expect(completed).toMatchObject({ ok: true, stopReason: "end_turn" });
    expect(replies()).toEqual(["whole"]);
    expect(errors()).toEqual([]);
    expect(ofType("content.reset")).toEqual([]);
    expect(ofType("turn.retrying")).toMatchObject([{ attempt: 1, delayMs: 2000, maxAttempts: 4, reason: "server_error" }]);
    expect(JSON.stringify(ofType("turn.retrying"))).not.toContain("upstream failed");
  });

  it("a retry replaces the part text of the failed attempt, once for each stream (partial_break_retry)", async () => {
    await playTurn([...start, text("half"), ended("error", { errorMessage: "terminated" }), turnEnd("error"), agentEnd(true), retryStart(1, "terminated"), { type: "agent_start" }, ...done("whole")]);
    expect(replies()).toEqual(["whole"]);
    expect(ofType("content.reset").map((e) => e.streamKind).sort()).toEqual(["assistant_text", "reasoning_text"]);
  });

  it("a reset keeps an earlier committed round (tool_then_partial_then_ok)", async () => {
    await playTurn([...start, text("first"), ended("toolUse"), { type: "tool_execution_start", toolCallId: "c1", toolName: "read", args: {} }, { type: "tool_execution_end", toolCallId: "c1", toolName: "read", isError: false }, turnEnd("toolUse"),
      { type: "turn_start" }, opened, text("half"), ended("error", { errorMessage: "terminated" }), turnEnd("error"), agentEnd(true), retryStart(1, "terminated"), { type: "agent_start" }, ...done("whole")]);
    expect(replies()).toEqual(["first", "whole"]);
  });

  it("retries used up report exactly one error, after the last attempt (retry_exhausted)", async () => {
    const failed = [opened, ended("error", { errorMessage: "500: upstream failed" }), turnEnd("error")];
    const { completed } = await playTurn([...start.slice(0, 2), ...failed, agentEnd(true), retryStart(1), { type: "agent_start" }, ...failed, agentEnd(false), { type: "auto_retry_end", success: false }, settledFrame()]);
    expect(completed).toMatchObject({ ok: false, stopReason: "failed" });
    expect(errors()).toEqual(["500: upstream failed"]);
  });

  it("recovery with no auto_retry_start: the cut text is replaced and no error shows (w_length_recover)", async () => {
    const { completed } = await playTurn([...start, text("cut re"), ended("length"), turnEnd("length"), agentEnd(), { type: "compaction_start", reason: "overflow" },
      { type: "compaction_end", reason: "overflow", result: {}, aborted: false, willRetry: true }, { type: "agent_start" }, { type: "turn_start" }, ...done("full reply")]);
    expect(completed).toMatchObject({ ok: true });
    expect(replies()).toEqual(["full reply"]);
    expect(errors()).toEqual([]);
    expect(recorder!.events.some((e) => e.type === "item.started" && (e as { title?: string }).title === "compact")).toBe(true);
  });

  it("a reply cut with no compaction event fails with its text kept (length_recover, 1.4.0 and 0.80.5)", async () => {
    const { completed } = await playTurn([...start, text("cut re"), ended("length"), turnEnd("length"), agentEnd(), settledFrame()]);
    expect(completed).toMatchObject({ ok: false, stopReason: "failed" });
    expect(replies()).toEqual(["cut re"]);
    expect(errors()).toEqual(["This reply stopped at the model's length limit, so it is not complete. Ask Pi to continue, or choose a model with a longer limit."]);
  });

  it("a failed recovery keeps the text and shows one error (w_length_twice)", async () => {
    const { completed } = await playTurn([...start, text("cut re"), ended("length"), turnEnd("length"), agentEnd(), { type: "compaction_end", reason: "overflow", aborted: false, willRetry: false, errorMessage: "Truncated response recovery failed after one compact-and-retry attempt." }, settledFrame()]);
    expect(completed).toMatchObject({ ok: false });
    expect(replies()).toEqual(["cut re"]);
    expect(errors()).toEqual(["Truncated response recovery failed after one compact-and-retry attempt."]);
  });

  it("compaction after a finished reply runs to its end and never fails the turn (threshold_compact_fails)", async () => {
    const { completed } = await playTurn([...start, text("reply"), ended("stop"), turnEnd("stop"), agentEnd(), { type: "compaction_start", reason: "threshold" }, { type: "wait", wait: 50 }, { type: "compaction_end", reason: "threshold", aborted: false, willRetry: false, errorMessage: "nope" }, settledFrame()]);
    expect(completed).toMatchObject({ ok: true, stopReason: "end_turn" });
    expect(errors()).toEqual([]);
  });

  // q1024-memtruth (ASTRA-MEMCLAIMS row 4): pi keeps resuming its own session after it compacts, so no replay notice is sent; the next
  // prompt is told the engine compacted its context and to recover details through the scoped lookup. A failed compaction tells nothing.
  it("W4-PI-COMPACT the prompt after a finished compaction carries the recovery line, and a failed one adds none", async () => {
    const dir = tempDir(), script = join(dir, "script.json"), log = join(dir, "commands.log"), threadId = "t-compact-pi";
    const compaction = (errorMessage?: string): Frame[] => [{ type: "compaction_start", reason: "threshold" }, { type: "compaction_end", reason: "threshold", aborted: false, willRetry: false, ...errorMessage ? { errorMessage } : {} }];
    await create({ FAKE_PI_SCRIPT: script, FAKE_PI_COMMAND_LOG: log });
    const turn = async (text: string, frames: Frame[]) => {
      writeFileSync(script, JSON.stringify(frames));
      const { turnId } = await instance!.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId, text });
      expect(await recorder!.until((e) => e.type === "turn.completed" && e.turnId === turnId)).toMatchObject({ ok: true });
    };
    await turn("first question", [...start, text("one"), ended("stop"), turnEnd("stop"), agentEnd(), ...compaction(), settledFrame()]);
    await turn("second question", [...start, text("two"), ended("stop"), turnEnd("stop"), agentEnd(), ...compaction("nope"), settledFrame()]);
    await turn("third question", done("three"));
    const prompts = readFileSync(log, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as { type: string; message?: string }).filter((cmd) => cmd.type === "prompt").map((cmd) => String(cmd.message));
    const recovery = /\[This engine compacted its context since your last reply, so earlier details may be summarized or missing\. Murage keeps the full record: before relying on an earlier detail, look it up with memory_search or thread_search when those tools are available, and if you cannot, tell the user you only have part of the history\.\]\n\n/;
    expect(prompts.map((message) => recovery.test(message))).toEqual([false, true, false]);
    expect(prompts[1]).toMatch(/second question$/);
  });

  // q1024-memtruth (Astra/Fable/Opus row 4 High): a written prompt that carried the recovery line and then failed never spent it; the
  // next prompt carries it again, and only a turn that ends done clears it.
  it("W4-PI-COMPACT-FAIL a turn that failed after its prompt was written leaves the recovery line for the next prompt", async () => {
    const dir = tempDir(), script = join(dir, "script.json"), log = join(dir, "commands.log"), threadId = "t-compact-pi-fail";
    await create({ FAKE_PI_SCRIPT: script, FAKE_PI_COMMAND_LOG: log });
    const turn = async (text: string, frames: Frame[], ok: boolean) => {
      writeFileSync(script, JSON.stringify(frames));
      const { turnId } = await instance!.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId, text });
      expect(await recorder!.until((e) => e.type === "turn.completed" && e.turnId === turnId)).toMatchObject({ ok });
    };
    await turn("first question", [...start, text("one"), ended("stop"), turnEnd("stop"), agentEnd(), { type: "compaction_start", reason: "threshold" }, { type: "compaction_end", reason: "threshold", aborted: false, willRetry: false }, settledFrame()], true);
    await turn("failed question", [...start, text("cut re"), ended("length"), turnEnd("length"), agentEnd(), settledFrame()], false);
    await turn("second question", done("two"), true);
    await turn("third question", done("three"), true);
    const prompts = readFileSync(log, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as { type: string; message?: string }).filter((cmd) => cmd.type === "prompt").map((cmd) => String(cmd.message));
    const recovery = /\[This engine compacted its context since your last reply, so earlier details may be summarized or missing\. Murage keeps the full record: before relying on an earlier detail, look it up with memory_search or thread_search when those tools are available, and if you cannot, tell the user you only have part of the history\.\]\n\n/;
    expect(prompts.map((message) => recovery.test(message))).toEqual([false, true, true, false]);
  });

  // q1024-memtruth (Astra/Fable High): the mark outlives a Murage restart, so the pi session resumed afterwards is told.
  it("W4-PI-COMPACT-RESTART a restart between the compaction and the next prompt keeps the recovery line", async () => {
    const dir = tempDir(), script = join(dir, "script.json"), log = join(dir, "commands.log"), threadId = "t-compact-pi-restart";
    const env = { FAKE_PI_SCRIPT: script, FAKE_PI_COMMAND_LOG: log };
    await create(env);
    writeFileSync(script, JSON.stringify([...start, text("one"), ended("stop"), turnEnd("stop"), agentEnd(), { type: "compaction_start", reason: "threshold" }, { type: "compaction_end", reason: "threshold", aborted: false, willRetry: false }, settledFrame()]));
    const first = await instance!.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId, text: "first question" });
    expect(await recorder!.until((e) => e.type === "turn.completed" && e.turnId === first.turnId)).toMatchObject({ ok: true });
    recorder!.stop();
    await instance!.dispose();
    // what a new process reads: the mark is on disk once this one is gone
    const marksFile = join(DATA_DIR, "engine-compaction-marks.json");
    const onDisk = existsSync(marksFile) ? Object.keys(JSON.parse(readFileSync(marksFile, "utf8")) as object) : [];
    await create(env);
    writeFileSync(script, JSON.stringify(done("two")));
    const next = await instance!.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId, text: "after restart" });
    expect(await recorder!.until((e) => e.type === "turn.completed" && e.turnId === next.turnId)).toMatchObject({ ok: true });
    const prompts = readFileSync(log, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as { type: string; message?: string }).filter((cmd) => cmd.type === "prompt").map((cmd) => String(cmd.message));
    expect(prompts.map((message) => /\[This engine compacted its context since your last reply, so earlier details may be summarized or missing\. Murage keeps the full record: before relying on an earlier detail, look it up with memory_search or thread_search when those tools are available, and if you cannot, tell the user you only have part of the history\.\]\n\n/.test(message))).toEqual([false, true]);
    expect(onDisk).toContain(threadId);
  });

  it("slow hooks between the events do not end the turn (ext_slow_agent_end)", async () => {
    const { completed } = await playTurn([...start, text("reply"), ended("stop"), turnEnd("stop"), { wait: 200 }, agentEnd(), { wait: 200 }, settledFrame()]);
    expect(completed).toMatchObject({ ok: true });
    const reply = recorder!.events.find((e) => e.type === "item.completed")!;
    expect(Date.parse(completed.createdAt) - Date.parse(reply.createdAt)).toBeGreaterThanOrEqual(350);
    expect(ofType("turn.completed")).toHaveLength(1);
  });

  it("a repeated agent_settled adds nothing", async () => {
    await playTurn([...start, ...done("reply").slice(1), settledFrame()]);
    await settle();
    expect(ofType("turn.completed")).toHaveLength(1);
    expect(replies()).toEqual(["reply"]);
  });

  it.each([["no assistant message", []], ["toolUse", [ended("toolUse")]], ["pending", [ended("pending")]], ["deferred", [ended("deferred")]]])("agent_settled after %s is a failure, never success", async (_name, frames) => {
    const { completed } = await playTurn([{ type: "agent_start" }, ...(frames as Frame[]), settledFrame()]);
    expect(completed).toMatchObject({ ok: false, stopReason: "failed" });
    expect(errors()).toEqual(["Pi could not finish this turn."]);
  });

  it("aborted with a last error message reads cancelled (abort_in_tool)", async () => {
    const { completed } = await playTurn([...start, ended("error", { errorMessage: "This operation was aborted" }), { type: "agent_settled", aborted: true }]);
    expect(completed).toMatchObject({ ok: true, stopReason: "cancelled" });
    expect(errors()).toEqual([]);
  });
});

describe("a prompt pi does not run", () => {
  it.each([
    ["No API key found for the selected model.\n\nUse /login to log into a provider via OAuth or API key.", "No API key found for the selected model"],
    ["No model selected.", "No model selected"],
  ])("a refused prompt is one error, at once: %s", async (error, reason) => {
    const { completed } = await playTurn([], { FAKE_PI_PROMPT_RESPONSE: JSON.stringify({ success: false, error }) });
    expect(completed).toMatchObject({ ok: false, stopReason: "failed" });
    expect(errors()).toEqual([`Pi did not take this message: ${reason}. Check this bot's engine and model in Settings, then send it again.`]);
  });

  describe("the reason in that line", () => {
    const reasonOf = (error: unknown) => /did not take this message: (.*)\. Check this bot's/.exec(piRefusedLine("Pi", error))![1];
    const key = `sk-${"a1B2c3D4e5".repeat(4)}`;

    it("a refusal Murage knows reads in Murage's own words, with no sign-in advice", () => {
      expect(reasonOf("Authentication failed for \"openai\". Credentials may have expired. Run '/login openai' to re-authenticate.")).toBe("Authentication failed");
      expect(reasonOf("No model selected.")).toBe("No model selected");
      expect(reasonOf(`No API key found for ${key}.`)).toBe("No API key found for the selected model");
    });
    it.each([
      [`Rejected by the provider with key ${key}`],
      ["Rejected token=/tmp/sk-abcdefghijklmnop/qrstuvwxyzabcdef"],
      ["Could not read /Users/exampleuser/secret-plans/auth.json"],
      ["Extension failed, blocking execution: Error: boom"],
      ['{"error":{"message":"bad","code":400}}'],
      ["word ".repeat(200)],
      [""],
      [undefined],
    ])("anything else carries none of pi's text: %s", (error) => {
      expect(reasonOf(error)).toBe("no reason given");
    });
  });

  it("a handled prompt ends at once and reads as a finished turn (ext_input_handled)", async () => {
    const { completed } = await playTurn([], { FAKE_PI_PROMPT_RESPONSE: JSON.stringify({ data: { disposition: "handled" } }) });
    expect(completed).toMatchObject({ ok: true, stopReason: "end_turn" });
  });
});

describe("a pi that goes away", () => {
  it("a crash after the reply and before agent_settled fails, reply and usage kept (ext_exit_agent_end)", async () => {
    const { completed } = await playTurn([...start, text("reply"), ended("stop", { usage: usage(7, 2) }), turnEnd("stop", { usage: usage(7, 2) }), { exit: 7 }]);
    expect(completed).toMatchObject({ ok: false, stopReason: "failed", usage: { input: 7, output: 2 } });
    expect(replies()).toEqual(["reply"]);
    expect(errors()).toHaveLength(1);
    expect(errors()[0]).toMatch(/exit code 7/);
  });

  it("a crash after a message_end and before its turn_end keeps that usage", async () => {
    const { completed } = await playTurn([...start, ended("toolUse", { usage: usage(9, 4) }), { exit: 3 }]);
    expect(completed).toMatchObject({ ok: false, usage: { input: 9, output: 4 } });
  });

  it("a round reported at both message_end and turn_end counts once", async () => {
    const { completed } = await playTurn(start.concat(done("reply", usage(6, 2)).slice(1)));
    expect(completed).toMatchObject({ ok: true, usage: { input: 6, output: 2 } });
  });

  it("stdout end, then close inside the bound, keeps the exit line", async () => {
    const { completed } = await playTurn([...start, text("part"), { closeStdout: true }, { exit: 1 }]);
    expect(completed).toMatchObject({ ok: false });
    expect(errors()).toHaveLength(1);
    expect(errors()[0]).toMatch(/exit code 1/);
  });
});

describe("Stop", () => {
  it("answers an open gate card so the abort finishes inside its grace, and no tool runs", async () => {
    const dir = tempDir(), dump = join(dir, "dump.jsonl");
    await create({ FAKE_PI_MODE: "gate", FAKE_PI_DUMP: dump, FAKE_PI_ABORT_MS: "50" });
    const { turnId } = await instance!.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-stop-card", text: "go" });
    await recorder!.until((e) => e.type === "request.opened");
    await instance!.adapter.interruptTurn("t-stop-card", turnId);
    expect(dumpRows(dump).filter((row) => row.uiResponse?.id === "ask-host")).toMatchObject([{ uiResponse: { cancelled: true } }]);
    expect(ofType("turn.completed")).toMatchObject([{ ok: true, stopReason: "cancelled" }]);
    expect(recorder!.events.filter((e) => e.type === "item.started")).toEqual([]);
    expect(await instance!.adapter.respondToRequest("t-stop-card", "ask-host", { behavior: "allow" })).toBe("unavailable");
  });

  it("a dialog in the abort grace is cancelled and opens no card", async () => {
    const dir = tempDir(), dump = join(dir, "dump.jsonl");
    await create({ FAKE_PI_MODE: "gate", FAKE_PI_DUMP: dump, FAKE_PI_ABORT_MS: "150", FAKE_PI_ABORT_DIALOG: "1" });
    const { turnId } = await instance!.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-stop-late", text: "go" });
    await recorder!.until((e) => e.type === "request.opened");
    await instance!.adapter.interruptTurn("t-stop-late", turnId);
    expect(dumpRows(dump).filter((row) => row.uiResponse?.id === "ask-late")).toMatchObject([{ uiResponse: { cancelled: true } }]);
    expect(ofType("request.opened")).toHaveLength(1);
  });

  it("Stop during compaction after the reply keeps the reply and the usage (abort_after_turn_end)", async () => {
    const dir = tempDir(), script = join(dir, "s.json");
    writeFileSync(script, JSON.stringify([...start, text("reply"), ended("stop", { usage: usage(4, 1) }), turnEnd("stop", { usage: usage(4, 1) }), agentEnd(), { type: "compaction_start", reason: "threshold" }]));
    await create({ FAKE_PI_SCRIPT: script });
    const { turnId } = await instance!.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-stop-compact", text: "go" });
    await recorder!.until((e) => e.type === "item.started");
    await instance!.adapter.interruptTurn("t-stop-compact", turnId);
    expect(ofType("turn.completed")).toMatchObject([{ ok: true, stopReason: "cancelled", usage: { input: 4, output: 1 } }]);
    expect(replies()).toEqual(["reply"]);
  });

  it("a late delta, tool and dialog after the turn closed emit nothing", async () => {
    const dir = tempDir(), script = join(dir, "s.json");
    writeFileSync(script, JSON.stringify([...start, text("reply"), ...done("x").slice(2), text("late"), { type: "tool_execution_start", toolCallId: "c9", toolName: "read", args: {} }]));
    await create({ FAKE_PI_SCRIPT: script });
    const { turnId } = await instance!.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-late", text: "go" });
    await recorder!.until((e) => e.type === "turn.completed" && e.turnId === turnId);
    await settle();
    const at = recorder!.events.findIndex((e) => e.type === "turn.completed");
    expect(recorder!.events.slice(at + 1)).toEqual([]);
  });
});

describe("the Pi floor", () => {
  /** A pi of this version: the version a process has read is remembered per file, so that goes first. */
  const piAt = (version: string, environment: Record<string, string> = {}) => {
    resetIsolationCache();
    invalidateCliVersions();
    return create({ FAKE_PI_VERSION: version, ...environment });
  };
  afterEach(() => { resetIsolationCache(); invalidateCliVersions(); });

  it("the floor is the first pi that reports agent_settled", () => {
    expect(PI_TURN_MIN).toEqual([0, 80, 5]);
  });

  it("below the floor the engine reads as needing an update, and its version shows", async () => {
    await piAt("0.73.1");
    expect(await instance!.snapshot()).toMatchObject({ state: "unavailable", version: "pi 0.73.1 (fake)", reason: "Your Pi engine is version 0.73.1, and Murage needs 0.80.5 or newer." });
  });

  it("below the floor a turn fails at once with the setup card and spawns nothing", async () => {
    const dir = tempDir(), dump = join(dir, "dump.jsonl");
    await piAt("0.75.4", { FAKE_PI_DUMP: dump });
    const { turnId } = await instance!.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-old", text: "go" });
    const completed = await recorder!.until((e) => e.type === "turn.completed" && e.turnId === turnId);
    expect(completed).toMatchObject({ ok: false, stopReason: "failed" });
    expect(ofType("runtime.error")).toMatchObject([{ setup: true, message: "Your Pi engine is version 0.75.4, and Murage needs 0.80.5 or newer. Update it in Settings under Engines, then send your message again." }]);
    expect(instance!.adapter.hasSession("t-old")).toBe(false);
    await expect(instance!.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-old", text: "again" })).resolves.toBeTruthy();
  });

  it("at the floor a turn runs", async () => {
    await piAt("0.80.5");
    expect((await instance!.snapshot()).state).toBe("available");
    const { turnId } = await instance!.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-floor", text: "go" });
    expect(await recorder!.until((e) => e.type === "turn.completed" && e.turnId === turnId)).toMatchObject({ ok: true });
  });
});

describe("nothing can run after agent_settled (design section 3)", () => {
  const source = (name: string) => readFileSync(join(dirname(fileURLToPath(import.meta.url)), name), "utf8");
  const loaded = ["pi-permission-gate.ts", "pi-mcp-extension.ts"] as const;

  it("Murage's extensions register only the events the contract lists and queue no work", () => {
    for (const file of loaded) {
      const text = source(file);
      const events = [...text.matchAll(/\bpi\.on\(\s*"([a-z_]+)"/g)].map((match) => match[1]!);
      for (const event of events) expect(["tool_call", "tool_result", "turn_end", "agent_end", "session_shutdown"], `${file} ${event}`).toContain(event);
      expect(text, file).not.toMatch(/\bagent_settled\b|\bregisterCommand\b|\bsendMessage\b|\bsendUserMessage\b|\bctx\.abort\b|\bterminate\s*:/);
    }
  });

  it("the gate's loop over turn_end and agent_end stays those two", () => {
    expect(source("pi-permission-gate.ts")).toMatch(/for \(const name of \["turn_end", "agent_end"\] as const\)/);
  });

  it("the driver writes one prompt and never steers or queues", async () => {
    const text = source("pi.ts");
    expect(text).not.toMatch(/type: "(steer|follow_up)"/);
  });

  it("a turn loads no extension but Murage's own", async () => {
    const dump = join(tempDir(), "dump.jsonl");
    await create({ FAKE_PI_DUMP: dump });
    const { turnId } = await instance!.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-args", text: "go" });
    await recorder!.until((e) => e.type === "turn.completed" && e.turnId === turnId);
    const argv = (readFileSync(dump, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as { argv?: string[] }).findLast((row) => row.argv?.includes("--mode"))?.argv) ?? [];
    expect(argv).toContain("--no-extensions");
    const loadedFiles = argv.flatMap((arg, at) => (arg === "-e" ? [argv[at + 1]!] : []));
    for (const file of loadedFiles) expect(file).toMatch(/pi-(mcp-extension|permission-gate)|pinned-bash/);
  });
});

// Adapter turns in this suite use an isolated durable store.
useOutsideStoreFixture();
