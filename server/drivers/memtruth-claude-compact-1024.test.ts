// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// q1024-memtruth (ASTRA-MEMCLAIMS row 4, Astra/Fable/Opus High): after the Claude CLI compacts the conversation on its own (its system
// compact_boundary frame), the next prompt on that thread carries the recovery line once; a turn that carried it and then failed leaves it
// for the next prompt, and only a turn that ends ok spends it; a carrying turn the owner stopped leaves it too (Opus :9547 H2, Fable :9549 H2).
// Real ClaudeDriver, fake Claude CLI (FAKE_CLAUDE_SCRIPT); every value is fake. Each row runs on its own thread, so no row sees another's mark.
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ProviderInstance } from "../contracts.ts";
import { DATA_DIR, ensureDirs } from "../config.ts";
import { invalidateCliVersions } from "../cli-version-cache.ts";
import { fixtureBotFolder } from "../testing/bot-folder-fixture.ts";
import { removeTempDir } from "../testing/cleanup.ts";
import { recordEvents, type EventRecorder } from "../testing/events.ts";
import { bindFixtureAdapter } from "../testing/mcp-admission-fixture.ts";
import { ClaudeDriver, resetClaudeMcpReadinessForTests } from "./claude.ts";
import { resetClaudeVersionGate } from "./claude-guards.ts";

vi.mock("node:child_process", async original => (await import("../testing/exec-check-spy.ts")).withExecCheckSpy(await original()));
vi.mock("./claude-s2-qualification.ts", async original => {
  const actual = await original<typeof import("./claude-s2-qualification.ts")>();
  return (await import("../testing/claude-s2-wire-receipt.ts")).withClaudeWireReceipt(actual);
});

const FAKE_CLI = fileURLToPath(new URL("../testing/fake-claude-cli.ts", import.meta.url));
const RECOVERY = /\[This engine compacted its context since your last reply, so earlier details may be summarized or missing\. Murage keeps the full record: before relying on an earlier detail, look it up with memory_search or thread_search when those tools are available, and if you cannot, tell the user you only have part of the history\.\]\n\n/;
let scratch: string;
let instance: ProviderInstance | undefined;
let recorder: EventRecorder;

beforeEach(() => {
  ensureDirs();
  chmodSync(FAKE_CLI, 0o755);
  scratch = mkdtempSync(join(tmpdir(), "murage-memtruth-claude-"));
  resetClaudeMcpReadinessForTests();
});
afterEach(async () => {
  recorder?.stop();
  await instance?.dispose();
  instance = undefined;
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  resetClaudeVersionGate();
  resetClaudeMcpReadinessForTests();
  invalidateCliVersions();
  await removeTempDir(scratch);
});

/** Plays one scripted CLI turn per sendTurn and returns the user prompts the CLI read, in order. */
async function claude(threadId: string, script: Array<Array<[string, string?]>>) {
  const inputLog = join(scratch, "input.jsonl");
  vi.stubEnv("FAKE_CLAUDE_SCRIPT", JSON.stringify(script));
  vi.stubEnv("FAKE_CLAUDE_SCRIPT_STATE", join(scratch, "script-state"));
  vi.stubEnv("FAKE_CLAUDE_INPUT_LOG", inputLog);
  const dump = join(scratch, "dump.json"), gates = join(scratch, "finish-gates");
  mkdirSync(gates, { recursive: true });
  vi.stubEnv("FAKE_CLAUDE_DUMP", dump);
  vi.stubEnv("FAKE_CLAUDE_DUMP_EACH_TURN", "1");
  vi.stubEnv("FAKE_CLAUDE_FINISH_GATE_DIR", gates);
  const start = async () => {
    instance = await ClaudeDriver.create({ instanceId: "memtruth-claude", displayName: "Claude", enabled: true, environment: {},
      config: { cli: FAKE_CLI, permissionMode: "acceptEdits" } });
    bindFixtureAdapter(instance.adapter);
    recorder = recordEvents(instance.adapter);
  };
  await start();
  /** Murage restarts: the driver instance goes and a new one starts on the same data folder. */
  const restart = async () => { recorder.stop(); await instance!.dispose(); await start(); };
  const turn = async (text: string, ok: boolean) => {
    const sent = await instance!.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId, text });
    expect(await recorder.until(e => e.type === "turn.completed" && e.turnId === sent.turnId)).toMatchObject({ ok });
  };
  /** The CLI reads the prompt and keeps the turn open (the fake's hold marker); the owner presses Stop. */
  /** `endTurn`: the CLI still finishes the turn with a clean end_turn result right after the Stop reached it (the race a real CLI can win). */
  const stopped = async (text: string, endTurn = false) => {
    const before = prompts().length;
    const sent = await instance!.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId, text: `${text} __fixture_hold_authority__` });
    await vi.waitFor(() => expect(prompts().length).toBe(before + 1), { timeout: 20_000, interval: 20 });
    // the CLI's own dump of the turn it is running names its pid, which keys the finish gate
    await vi.waitFor(() => expect(existsSync(dump) && readFileSync(dump, "utf8").includes(text)).toBe(true), { timeout: 20_000, interval: 20 });
    const stop = instance!.adapter.interruptTurn(threadId);
    if (endTurn) writeFileSync(join(gates, String((JSON.parse(readFileSync(dump, "utf8")) as { pid: number }).pid)), "finish");
    const done = await recorder.until(e => e.type === "turn.completed" && e.turnId === sent.turnId);
    await stop;
    return done;
  };
  const prompts = () => (existsSync(inputLog) ? readFileSync(inputLog, "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line) as { type?: string; message?: { content?: unknown } })
    .filter(frame => frame.type === "user").map(frame => {
      const content = frame.message?.content;
      return typeof content === "string" ? content : Array.isArray(content) ? content.map((part: { text?: string }) => part.text ?? "").join("") : "";
    }) : []);
  return { turn, stopped, restart, carried: () => prompts().map(text => RECOVERY.test(text)), prompts };
}

describe("q1024-memtruth row 4: Claude auto-compaction", () => {
  it("W4-CLAUDE-COMPACT the prompt after the CLI compacted carries the recovery line, and only that prompt", async () => {
    const c = await claude("t-claude-compact", [[["text", "one"], ["compact"], ["text", "one, after compacting"]], [["text", "two"]], [["text", "three"]]]);
    await c.turn("first question", true);
    await c.turn("second question", true);
    await c.turn("third question", true);
    expect(c.carried()).toEqual([false, true, false]);
    expect(c.prompts()[1]).toMatch(/second question$/);
  }, 60_000);

  it("W4-CLAUDE-COMPACT-FAIL a turn that failed after its prompt was written leaves the recovery line for the next prompt", async () => {
    const c = await claude("t-claude-compact-fail", [[["text", "one"], ["compact"]], [["apifail", "API Error: 500 fixture"]], [["text", "two"]], [["text", "three"]]]);
    await c.turn("first question", true);
    await c.turn("failed question", false);
    await c.turn("second question", true);
    await c.turn("third question", true);
    expect(c.carried()).toEqual([false, true, true, false]);
  }, 60_000);

  it("W4-CLAUDE-COMPACT-RESTART a restart between the compaction and the next prompt keeps the recovery line", async () => {
    const c = await claude("t-claude-compact-restart", [[["text", "one"], ["compact"]], [["text", "two"]]]);
    await c.turn("first question", true);
    await c.restart();
    // what a new process reads: the mark is on disk once the old instance is gone
    const marksFile = join(DATA_DIR, "engine-compaction-marks.json");
    const onDisk = existsSync(marksFile) ? Object.keys(JSON.parse(readFileSync(marksFile, "utf8")) as object) : [];
    await c.turn("after restart", true);
    expect(c.carried()).toEqual([false, true]);
    expect(onDisk).toContain("t-claude-compact-restart");
  }, 60_000);

  it("W4-CLAUDE-COMPACT-STOP a carrying turn the owner stopped leaves the recovery line for the next prompt", async () => {
    const c = await claude("t-claude-compact-stop", [[["text", "one"], ["compact"]], [["text", "two"]], [["text", "three"]]]);
    await c.turn("first question", true);
    await c.stopped("stopped question");
    await c.turn("second question", true);
    await c.turn("third question", true);
    expect(c.carried()).toEqual([false, true, true, false]);
  }, 60_000);

  it("W4-CLAUDE-COMPACT-STOP-ENDTURN a stopped carrying turn that the CLI still ends with end_turn leaves the recovery line", async () => {
    const c = await claude("t-claude-compact-stop-end", [[["text", "one"], ["compact"]], [["text", "two"]], [["text", "three"]]]);
    await c.turn("first question", true);
    const done = await c.stopped("stopped question", true);
    await c.turn("second question", true);
    await c.turn("third question", true);
    expect(done).toMatchObject({ ok: true });
    expect(c.carried()).toEqual([false, true, true, false]);
  }, 60_000);
});
