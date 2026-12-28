// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// q1026-rulesfresh (MAIN-RULING r235, r237): the owner's text edited in an open chat reaches that chat's next turn. The real CLI records a
// session's first system prompt and sends the record on --resume (measured on 2.1.292, 2.1.323 and 2.1.357); FAKE_CLAUDE_PROMPT_RECORD
// makes the fake CLI do the same, so `systemPrompt` in its dump is the text the model is sent. Real drivers, fake CLIs, invented values.
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ProviderDriver, ProviderInstance } from "../contracts.ts";
import { handleHouseRulesApi, houseRulesPrompt, HOUSE_RULES_MAX_BYTES } from "../house-rules.ts";
import { ensureDirs } from "../config.ts";
import { invalidateCliVersions } from "../cli-version-cache.ts";
import { fixtureBotFolder } from "../testing/bot-folder-fixture.ts";
import { removeTempDir } from "../testing/cleanup.ts";
import { recordEvents, type EventRecorder } from "../testing/events.ts";
import { bindFixtureAdapter } from "../testing/mcp-admission-fixture.ts";
import { ClaudeDriver, resetClaudeMcpReadinessForTests } from "./claude.ts";
import { resetClaudeVersionGate } from "./claude-guards.ts";
import type { AcpConfig } from "./acp/core.ts";
import { FuigoAgentDriver } from "./acp/fuigo.ts";

vi.mock("node:child_process", async original => (await import("../testing/exec-check-spy.ts")).withExecCheckSpy(await original()));

const CLAUDE = fileURLToPath(new URL("../testing/fake-claude-cli.ts", import.meta.url));
const FUIGO = fileURLToPath(new URL("../testing/fake-acp-cli.ts", import.meta.url));
const REMOVED = /an earlier copy no longer counts\..*it was removed: stop following it/;
let scratch: string;
let instance: ProviderInstance | undefined;
let recorder: EventRecorder | undefined;
beforeEach(() => {
  ensureDirs();
  chmodSync(CLAUDE, 0o755);
  scratch = mkdtempSync(join(tmpdir(), "murage-rulesfresh-"));
  resetClaudeMcpReadinessForTests();
});
const stop = async () => { recorder?.stop(); await instance?.dispose(); instance = undefined; };
afterEach(async () => {
  await stop();
  vi.unstubAllEnvs();
  resetClaudeVersionGate();
  resetClaudeMcpReadinessForTests();
  invalidateCliVersions();
  await removeTempDir(scratch);
});

async function claude(threadId: string) {
  const dump = join(scratch, "dump.json");
  vi.stubEnv("CLAUDE_CONFIG_DIR", join(scratch, "claude"));
  vi.stubEnv("FAKE_CLAUDE_DUMP", dump);
  vi.stubEnv("FAKE_CLAUDE_DUMP_EACH_TURN", "1");
  vi.stubEnv("FAKE_CLAUDE_PROMPT_RECORD", join(scratch, "record"));
  const start = async () => {
    instance = await ClaudeDriver.create({ instanceId: "rulesfresh-claude", displayName: "Claude", enabled: true, environment: {}, config: { cli: CLAUDE, permissionMode: "acceptEdits" } });
    bindFixtureAdapter(instance.adapter);
    recorder = recordEvents(instance.adapter);
  };
  await start();
  let cursor: string | undefined;
  return {
    restart: async () => { await stop(); await start(); },
    /** One whole turn: the system text the model is sent, and whether the session was resumed. */
    turn: async (system: string) => {
      const sent = await instance!.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId, text: "hello", system, ...(cursor ? { resumeCursor: cursor } : {}) });
      expect(await recorder!.until(e => e.type === "turn.completed" && e.turnId === sent.turnId)).toMatchObject({ ok: true });
      const started = recorder!.events.findLast(e => e.type === "session.started") as { sessionId?: string } | undefined;
      cursor = started?.sessionId ?? cursor;
      const seen = JSON.parse(readFileSync(dump, "utf8")) as { argv: string[]; systemPrompt: string };
      return { system: seen.systemPrompt, resumed: seen.argv.includes("--resume"), session: cursor };
    },
  };
}

describe("Claude: the owner's text in an open chat", () => {
  it("keeps a full multiline settings edit intact across resume", async () => {
    const chat = await claude("settings-resume");
    const dir = mkdtempSync(join(scratch, "Notes & plans"));
    const prefix = 'Use "C:\\Work files\\notes" & 100% care.\r\n日本語\r\n';
    const fill = "x".repeat(HOUSE_RULES_MAX_BYTES - Buffer.byteLength(prefix) - 1);
    for (const suffix of ["A", "B"]) {
      const text = prefix + fill + suffix;
      const saved = await handleHouseRulesApi({ method: "PUT", path: "/api/house-rules",
        readBody: async () => ({ text, enabled: true }) }, dir);
      expect(saved).toMatchObject({ status: 200, body: { text } });
      const sent = await chat.turn(houseRulesPrompt(dir) + "Context ".repeat(2000));
      expect(sent.resumed).toBe(suffix === "B");
      expect(sent.system).toContain(`<house-rules>\n${text}\n</house-rules>`);
    }
  }, 60_000);

  it("RF-CLAUDE-EDIT an edit reaches the next turn of the same session, and the second edit wins", async () => {
    const c = await claude("t-rf-edit");
    const first = await c.turn("Rule: code AAA.");
    expect(first.system).toContain("Rule: code AAA.");
    const second = await c.turn("Rule: code BBB.");
    expect(second).toMatchObject({ resumed: true, session: first.session });
    expect(second.system).toContain("Rule: code BBB.");
    expect(second.system).not.toContain("AAA");
    const third = await c.turn("Rule: code CCC.");
    expect(third.system).toContain("Rule: code CCC.");
    expect(third.session).toBe(first.session);
  }, 60_000);

  it("RF-CLAUDE-REMOVE a removed rule is gone from the next turn, which says a rule no longer there stops", async () => {
    const c = await claude("t-rf-remove");
    await c.turn("You are Moss. Rule: code AAA.");
    const next = await c.turn("You are Moss.");
    expect(next.resumed).toBe(true);
    expect(next.system).not.toContain("AAA");
    expect(next.system).toMatch(REMOVED);
  }, 60_000);

  it("RF-CLAUDE-RESTART an edit made while Murage was closed reaches the resumed session", async () => {
    const c = await claude("t-rf-restart");
    await c.turn("Rule: code AAA.");
    await c.restart();
    const next = await c.turn("Rule: code BBB.");
    expect(next.resumed).toBe(true);
    expect(next.system).toContain("Rule: code BBB.");
  }, 60_000);
});

describe("Fuigo: the owner's text in an open chat", () => {
  it("RF-FUIGO an edited text goes out once with the next message and says removed rules stop; after Fuigo compacts it goes out again once", async () => {
    const script = join(scratch, "script.json"), promptDump = join(scratch, "prompt.json"), cwd = join(scratch);
    for (const key of Object.keys(process.env)) if (/KEY|TOKEN|SECRET|PASSWORD|AUTH|CREDENTIAL|MODEL_REFRESH/i.test(key)) vi.stubEnv(key, "");
    const driver = FuigoAgentDriver as unknown as ProviderDriver<AcpConfig>;
    instance = await driver.create({ instanceId: "rulesfresh-fuigo", displayName: "Fuigo", enabled: true, config: driver.decodeConfig({ cli: FUIGO, fullAuto: true }),
      environment: { HOME: scratch, USERPROFILE: scratch, FAKE_ACP_MODE: "fuigo-script", FAKE_ACP_SCRIPT_FILE: script, FAKE_ACP_PROMPT_DUMP: promptDump,
        FAKE_ACP_MCP_READY: "1", FAKE_ACP_MODELS: "fixture-model", FUIGO_API_KEY: "sk-flux-fixture-only" } });
    recorder = recordEvents(instance.adapter);
    let cursor: string | undefined;
    const turn = async (system: string, compacts = false) => {
      writeFileSync(script, JSON.stringify([{ at: 20, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Hello. " } } },
        ...(compacts ? [{ at: 30, rail: "_fuigo/session_notification", update: { sessionUpdate: "auto_compact_completed" } }] : []), { at: 60, result: { stopReason: "end_turn" } }]));
      const { turnId } = await instance!.adapter.sendTurn({ threadId: "t-rf-fuigo", text: "hello", system, cwd, ...(cursor ? { resumeCursor: cursor } : {}) });
      expect(await recorder!.until(e => e.type === "turn.completed" && e.turnId === turnId, 15_000)).toMatchObject({ ok: true });
      cursor = (recorder!.events.findLast(e => e.type === "session.started") as { sessionId?: string } | undefined)?.sessionId ?? cursor;
      return (JSON.parse(readFileSync(promptDump, "utf8")) as Array<{ type: string; text?: string }>).find(part => part.type === "text")!.text!;
    };
    expect(await turn("Rule: code AAA.")).toContain("Rule: code AAA.");
    const edited = await turn("You are Moss.");
    expect(edited).toContain("You are Moss.");
    expect(edited).toMatch(REMOVED);
    expect(await turn("You are Moss.", true), "an unchanged text is not repeated").not.toContain("You are Moss.");
    expect(await turn("You are Moss."), "the text went with the compacted messages").toContain("You are Moss.");
    expect(await turn("You are Moss.")).not.toContain("You are Moss.");
    // compacted in the very turn that carried a new text: that text may be gone too
    expect(await turn("You are Wren.", true)).toContain("You are Wren.");
    expect(await turn("You are Wren."), "the new text went with the compacted messages").toContain("You are Wren.");
  }, 60_000);
});

describe("Codex: the owner's text in an open chat", () => {
  it("RF-CODEX an edited text goes with the next message of the same thread, and a removed rule is said to stop", async () => {
    const { CodexDriver } = await import("./codex.ts");
    const cli = fileURLToPath(new URL("../testing/fake-codex-app-server.ts", import.meta.url)), dump = join(scratch, "codex.json");
    chmodSync(cli, 0o755);
    vi.stubEnv("FAKE_CODEX_DUMP", dump);
    instance = await CodexDriver.create({ instanceId: "rulesfresh-codex", displayName: "Codex", enabled: true, environment: {}, config: { cli, fullAuto: false } });
    recorder = recordEvents(instance.adapter);
    let cursor: string | undefined;
    const turn = async (system: string) => {
      const { turnId } = await instance!.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-rf-codex", text: "hello", system, ...(cursor ? { resumeCursor: cursor } : {}) });
      expect(await recorder!.until(e => e.type === "turn.completed" && e.turnId === turnId)).toMatchObject({ ok: true });
      cursor = (recorder!.events.findLast(e => e.type === "session.started") as { sessionId?: string } | undefined)?.sessionId ?? cursor;
      return JSON.stringify((JSON.parse(readFileSync(dump, "utf8")) as { calls: Array<{ method: string }> }).calls.findLast(call => call.method === "turn/start"));
    };
    expect(await turn("You are Moss. Rule: code AAA.")).toContain("Rule: code AAA.");
    const first = cursor;
    const edited = await turn("You are Moss. Rule: code BBB.");
    expect(edited).toContain("Rule: code BBB.");
    expect(edited).not.toContain("AAA");
    const removed = await turn("You are Moss.");
    expect(cursor, "the same Codex thread goes on").toBe(first);
    expect(removed).not.toContain("Rule: code");
    expect(removed).toMatch(REMOVED);
  }, 60_000);
});
