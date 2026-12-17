import { withClaudeFixtureCwd } from "../testing/claude-s2-wire-receipt.ts";
import { useOutsideStoreFixture } from "../testing/outside-store-fixture.ts";
import { fixtureBotFolder } from "../testing/bot-folder-fixture.ts";
// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 1.0.24 RC9 Windows canary: a mounted Claude turn closed its single-use process (`claude close reason=mounted-single-use`)
// 171 ms after the first token, and the turn ended unfinished. A single-use mounted process is closed when the turn's
// `result` arrives, never before: here the scripted CLI streams a first chunk, pauses, streams the rest and only then
// sends its result, with LF and with CRLF line endings.
import { chmodSync, mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ensureDirs } from "../config.ts";
import type { ProviderInstance } from "../contracts.ts";
import { removeTempDir } from "../testing/cleanup.ts";
import { recordEvents, type EventRecorder } from "../testing/events.ts";
import { invalidateCliVersions } from "../cli-version-cache.ts";
import { resetClaudeVersionGate } from "./claude-guards.ts";
import { ClaudeDriver, resetClaudeMcpReadinessForTests } from "./claude.ts";
import { setWarmS2rSource } from "./warm-s2r-flag.ts";
import { fixtureMountTurn, bindFixtureAdapter } from "../testing/mcp-admission-fixture.ts";

vi.mock("node:child_process", async (original) => (await import("../testing/exec-check-spy.ts")).withExecCheckSpy(await original()));
// The single-use path the canary took: warm.s2r is set false here (since q1026-warmon it defaults ON off Windows; Windows, where the
// canary ran, still defaults OFF), so the mounted turn is single use.

useOutsideStoreFixture();

const FAKE_CLI = join(dirname(fileURLToPath(import.meta.url)), "..", "testing", "fake-claude-cli.ts");
const IDLE_MCP = fileURLToPath(new URL("../testing/fake-idle-mcp.mjs", import.meta.url));
const PAUSE_MS = 1_500;
// first chunk, a pause, the rest of the reply, then (fake-claude-cli.ts) the turn's result
const SCRIPT = JSON.stringify([[["delta", "Hel"], ["wait", "", PAUSE_MS], ["delta", "lo there"], ["text", "Hello there"]]]);

let instance: ProviderInstance | undefined;
let recorder: EventRecorder;
let scratch: string;
let lines: string[];

beforeEach(() => {
  setWarmS2rSource(() => ({ warmS2r: false }));
  resetClaudeMcpReadinessForTests();
  ensureDirs();
  chmodSync(FAKE_CLI, 0o755);
  scratch = mkdtempSync(join(tmpdir(), "murage-claude-close-"));
  mkdirSync(join(scratch, "claude-config"), { recursive: true });
  lines = [];
  vi.spyOn(console, "info").mockImplementation((line: unknown) => { lines.push(String(line)); });
});
afterEach(async () => {
  setWarmS2rSource(() => undefined);
  recorder?.stop();
  await instance?.dispose();
  instance = undefined;
  vi.restoreAllMocks();
  resetClaudeVersionGate();
  resetClaudeMcpReadinessForTests();
  invalidateCliVersions();
  await removeTempDir(scratch);
});

/** One mounted owner turn on the scripted CLI, single-use (no S2 receipt). */
const sendMounted = async (threadId: string, script: string, crlf: string) => {
  instance = await ClaudeDriver.create({
    instanceId: "claude-close", displayName: "Claude", enabled: true,
    environment: { CLAUDE_CONFIG_DIR: join(scratch, "claude-config"), FAKE_CLAUDE_SCRIPT: script, FAKE_CLAUDE_CRLF: crlf },
    config: { cli: FAKE_CLI, permissionMode: "default" },
  });
  withClaudeFixtureCwd(instance.adapter);
  bindFixtureAdapter(instance.adapter);
  recorder = recordEvents(instance.adapter);
  const integrations = { agents: { command: process.execPath, args: [IDLE_MCP], env: { MURAGE_BOT_ID: "b1", MURAGE_COMMS_TOKEN: "tok-close" } } };
  return instance.adapter.sendTurn(fixtureMountTurn({ cwd: fixtureBotFolder(), threadId, text: "say hello", integrations, warmIdentity: { botId: "b1", audience: "owner" } } as never));
};
/** The driver's own lines for this thread, in order: first-token, result, close. */
const timeline = (threadId: string) => lines.filter((l) => /^claude (first-token|result|close) /.test(l) && l.includes(`thread=${threadId} `)).map((l) => l.split(" ").slice(0, 2).join(" "));
const waitFor = async (check: () => boolean) => { for (let waited = 0; !check() && waited < 8_000; waited += 25) await new Promise((r) => setTimeout(r, 25)); };

describe("a single-use mounted Claude turn is closed at its result, not at its first token", () => {
  it.each([["LF", "0"], ["CRLF", "1"]])("%s stream: a delayed second chunk still belongs to the turn", async (_name, crlf) => {
    const threadId = `t-close-${_name}`;
    const sent = await sendMounted(threadId, SCRIPT, crlf);
    const closed = () => lines.filter((l) => l.startsWith(`claude close thread=${threadId}`));
    const completed = () => recorder.events.find((e) => e.type === "turn.completed" && e.turnId === sent.turnId) as { ok?: boolean; stopReason?: string | null } | undefined;

    // the first chunk reached the chat
    await recorder.until((e) => e.type === "content.delta" && e.turnId === sent.turnId);
    expect(lines.some((l) => l.startsWith(`claude first-token thread=${threadId}`))).toBe(true);
    // well inside the pause: the turn is still open and its process is not closed
    await new Promise((r) => setTimeout(r, PAUSE_MS / 2));
    expect(closed()).toEqual([]);
    expect(completed()).toBeUndefined();

    // the rest arrives, then the result: the turn finishes as a whole reply and only then is the process closed
    await recorder.until((e) => e.type === "turn.completed" && e.turnId === sent.turnId);
    expect(completed()).toMatchObject({ ok: true, stopReason: "end_turn" });
    const text = recorder.events.filter((e) => e.type === "content.delta" && e.turnId === sent.turnId).map((e) => (e as { delta?: string }).delta).join("");
    expect(text).toBe("Hello there");
    await waitFor(() => closed().length > 0);
    expect(closed(), lines.filter((l) => l.startsWith("claude")).join("\n")).toEqual([`claude close thread=${threadId} reason=mounted-single-use`]);
    // the close follows the result that ended the turn, and the log names that result
    expect(lines).toContain(`claude result thread=${threadId} ok=true isError=false subtype=none stop=end_turn`);
    expect(timeline(threadId)).toEqual(["claude first-token", "claude result", "claude close"]);
  }, 30_000);

  // The canary's shape (thread aeb58232: first-token, then close 171 ms later, the turn unfinished, no exit, auth or update
  // line): the CLI writes text of its own and then ends the turn with an error result. That result, not Murage, ends the
  // turn, and the log now says which result it was before the close it causes.
  it("an error result right after the first text: the log names it before the single-use close", async () => {
    const threadId = "t-close-error";
    const sent = await sendMounted(threadId, JSON.stringify([[["delta", "Hel"], ["fail", "error_during_execution"]]]), "1");
    const done = await recorder.until((e) => e.type === "turn.completed" && e.turnId === sent.turnId);
    expect(done).toMatchObject({ ok: false });
    await waitFor(() => lines.some((l) => l.startsWith(`claude close thread=${threadId} `)));
    expect(lines).toContain(`claude result thread=${threadId} ok=false isError=true subtype=error_during_execution stop=none`);
    expect(timeline(threadId)).toEqual(["claude first-token", "claude result", "claude close"]);
  }, 30_000);
  // MAIN 2026-11-28: the canary's real ending was the box account's usage limit (result is_error with api_error_status 429,
  // rate_limit_info rejected, resetsAt in epoch seconds). The owner is told that and when it resets, on their own clock.
  it("a rejected 429 result shows the usage limit and the local reset time, not a generic failure", async () => {
    const threadId = "t-close-429";
    const resetsAtSec = Date.UTC(2026, 10, 29, 5, 0, 0) / 1000;
    const previousTz = process.env.TZ;
    process.env.TZ = "Asia/Kolkata";
    try {
      const sent = await sendMounted(threadId, JSON.stringify([[["limit429", String(resetsAtSec)]]]), "0");
      const done = await recorder.until((e) => e.type === "turn.completed" && e.turnId === sent.turnId);
      expect(done).toMatchObject({ ok: false });
      const errors = recorder.events.filter((e) => e.type === "runtime.error" && e.turnId === sent.turnId) as Array<{ message: string; errorKind?: string; limitResetsAt?: number }>;
      expect(errors).toHaveLength(1);
      expect(errors[0].message).toBe("Claude has hit its usage limit; it resets at Sun, Nov 29, 10:30 AM GMT+5:30.");
      expect(errors[0]).toMatchObject({ errorKind: "usage_limit", limitResetsAt: resetsAtSec * 1000 });
      expect(errors[0].message).not.toMatch(/did not finish/);
      await waitFor(() => lines.some((l) => l.startsWith(`claude close thread=${threadId} `)));
      expect(lines).toContain(`claude result thread=${threadId} ok=false isError=true subtype=success stop=stop_sequence`);
    } finally {
      if (previousTz === undefined) delete process.env.TZ; else process.env.TZ = previousTz;
    }
  }, 30_000);

  it("a 429 result with no reset time says so", async () => {
    const threadId = "t-close-429-bare";
    const sent = await sendMounted(threadId, JSON.stringify([[["limit429", "0"]]]), "0");
    await recorder.until((e) => e.type === "turn.completed" && e.turnId === sent.turnId);
    const errors = recorder.events.filter((e) => e.type === "runtime.error" && e.turnId === sent.turnId) as Array<{ message: string }>;
    expect(errors.map((e) => e.message)).toEqual(["Claude has hit its usage limit; it has not said when it resets."]);
  }, 30_000);
});
