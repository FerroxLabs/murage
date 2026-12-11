import { useOutsideStoreFixture } from "../testing/outside-store-fixture.ts";
import { fixtureBotFolder } from "../testing/bot-folder-fixture.ts";
// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// SR04 (SWEEP-1210 bricking): the Claude Code session file behind a chat is gone (the CLI's own clean-up, a wiped ~/.claude). Every
// --resume exited before init, the driver only logged it, and the turn failed with "Claude closed" with the dead cursor still stored, so
// every later turn failed the same way, across restarts. Fixed: the turn relaunches once on a new session carrying the stored
// transcript (as Codex, ACP and Muse do) and answers; the new session's cursor is the one the harness stores next.
// Real driver, real spawn of the fake CLI, which refuses the gone session exactly as the real CLI does (stderr, exit 1, no init).
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ensureDirs } from "../config.ts";
import type { ProviderInstance, SendTurnInput } from "../contracts.ts";
import { removeTempDir } from "../testing/cleanup.ts";
import { recordEvents, type EventRecorder } from "../testing/events.ts";
import { fixtureMountTurn } from "../testing/mcp-admission-fixture.ts";
import { ClaudeDriver } from "./claude.ts";

const FAKE_CLI = join(dirname(fileURLToPath(import.meta.url)), "..", "testing", "fake-claude-cli.ts");
const GONE = "fixture-gone-session-0001";

describe.skipIf(process.platform === "win32")("SR04: a Claude session that no longer exists is never resumed forever", () => {
  let instance: ProviderInstance;
  let recorder: EventRecorder;
  let scratch: string;
  let dump: string;
  beforeEach(async () => {
    ensureDirs();
    chmodSync(FAKE_CLI, 0o755);
    scratch = mkdtempSync(join(tmpdir(), "murage-sr04-"));
    process.env.CLAUDE_CONFIG_DIR = join(scratch, "claude-config");
    process.env.FAKE_CLAUDE_GONE_SESSION = GONE;
    dump = join(scratch, "launch-dump.json");
    process.env.FAKE_CLAUDE_DUMP = dump;
    process.env.FAKE_CLAUDE_DUMP_EACH_TURN = "1";
    instance = await ClaudeDriver.create({
      instanceId: "claude-sr04", displayName: "Claude SR04", environment: {}, enabled: true,
      config: { cli: FAKE_CLI, permissionMode: "acceptEdits" },
    });
    recorder = recordEvents(instance.adapter);
  });
  afterEach(async () => {
    delete process.env.FAKE_CLAUDE_GONE_SESSION;
    delete process.env.FAKE_CLAUDE_DUMP;
    delete process.env.FAKE_CLAUDE_DUMP_EACH_TURN;
    delete process.env.CLAUDE_CONFIG_DIR;
    recorder.stop();
    await instance.dispose();
    await removeTempDir(scratch);
  });

  const turnOn = (threadId: string, draftOnly: boolean, text: string): SendTurnInput => ({
    cwd: fixtureBotFolder(), threadId, text, resumeCursor: GONE,
    transcript: [{ role: "user", text: "fixture colour pick teal" }, { role: "assistant", text: "fixture noted teal" }],
    warmIdentity: { botId: "b-sr04", audience: "owner" }, ...(draftOnly ? { draftOnly: true as const } : {}),
  });
  /** One turn through the real driver; what the launched CLI was given comes from the fake's own dump (argv + the prompt it read). */
  const runTurn = async (turn: SendTurnInput) => {
    rmSync(dump, { force: true });
    const sent = await instance.adapter.sendTurn(fixtureMountTurn(turn));
    const done = await recorder.until((e) => e.type === "turn.completed" && e.turnId === sent.turnId, 30_000) as { ok?: boolean; stopReason?: string };
    const seen = existsSync(dump) ? JSON.parse(readFileSync(dump, "utf8")) as { argv: string[]; prompt: unknown } : null;
    const started = recorder.events.filter((e) => e.type === "session.started" && e.turnId === sent.turnId) as Array<{ sessionId?: string }>;
    return {
      ok: done.ok, stopReason: done.ok ? undefined : done.stopReason,
      newSession: started.some((e) => typeof e.sessionId === "string" && e.sessionId !== GONE) && seen !== null && !seen.argv.includes(GONE),
      carriesTranscript: seen !== null && JSON.stringify(seen.prompt).includes("fixture colour pick teal") && JSON.stringify(seen.prompt).includes(turn.text),
    };
  };
  const answered = { ok: true, stopReason: undefined, newSession: true, carriesTranscript: true };

  it("a turn that may relaunch (a draft turn): the turn on the gone session starts a new session with the stored transcript and answers", async () => {
    expect(await runTurn(turnOn("t-sr04-draft", true, "which colour did I pick?"))).toEqual(answered);
  }, 40_000);

  it("guard: a different failure before init on a session that still exists (a locked keychain) keeps the session for the next turn", async () => {
    process.env.FAKE_CLAUDE_GONE_STDERR = "Error: the login keychain is locked";
    const launches = join(scratch, "gone-launches.log");
    process.env.FAKE_CLAUDE_GONE_LOG = launches;
    try {
      await runTurn(turnOn("t-sr04-kept", true, "first words while the keychain is locked"));
      rmSync(launches, { force: true });
      await runTurn(turnOn("t-sr04-kept", true, "second words"));
      // the next turn still asks the CLI for the saved session (it was never taken for a lost one)
      expect(existsSync(launches) ? readFileSync(launches, "utf8").split("\n").filter(Boolean).length : 0).toBeGreaterThan(0);
    } finally { delete process.env.FAKE_CLAUDE_GONE_STDERR; delete process.env.FAKE_CLAUDE_GONE_LOG; }
  }, 60_000);

  it("an owner turn with its tools mounted: the next turn on the same stored cursor starts a new session with the stored transcript and answers", async () => {
    // the first turn spent its mount admission on the gone session's launch: it may fail, and says so (never a silent end)
    const first = await runTurn(turnOn("t-sr04-mounted", false, "first words on the gone session"));
    expect(first.ok === true || typeof first.stopReason === "string").toBe(true);
    // the harness still holds the dead cursor (it is only replaced by a new session.started) and sends it again
    expect(await runTurn(turnOn("t-sr04-mounted", false, "which colour did I pick?"))).toEqual(answered);
  }, 60_000);
});

useOutsideStoreFixture();
