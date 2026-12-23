// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 1.0.25 reflectcause (MAIN-RULING 2026-12-02T06:44:54Z): since 2026-10-09 the Claude CLI writes backups/.claude.json.backup.<ms>
// and a builtin plugins/store file into its own fresh temp config dir, and the per-run home-file allowlist refused every reflection
// answer as an isolation miss. The allowlist is deleted; the cwd, temp-root, tool and MCP checks stay. Driven through the real
// text-only turns (claudeTextOnlyTurn, headlessTextOnlyTurn) with the recording stub CLI; nothing here spawns a real engine.
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { claudeTextOnlyTurn, headlessTextOnlyTurn, type ClaudeTextOnlyConfig, type HeadlessEngineConfig } from "./headless-text-only.ts";
import { emptyMissHistory, recordMiss, type TextOnlyTurnInput } from "../memory/pip-transport.ts";
import { fixedPrompt } from "../memory/fixed-prompt.ts";
import { openLearningGate } from "../testing/open-learning-gate.ts";
import { removeTempDirSync } from "../testing/cleanup.ts";

const posix = describe.skipIf(process.platform === "win32");
const STUB = fileURLToPath(new URL("../testing/pip-stub-cli.mjs", import.meta.url));
const SCHEMA = { type: "object", required: ["ok"], properties: { ok: { type: "boolean" } }, additionalProperties: false };

let base: string, out: string, etc: string, home: string;
beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), "pip-1025-"));
  out = join(base, "rec.jsonl"); etc = join(base, "etc"); home = join(base, "home");
  mkdirSync(etc); mkdirSync(home); mkdirSync(join(base, "bot"));
});
afterEach(() => removeTempDirSync(base));

const preflight = () => ({ etcRoot: etc, home, grokHome: join(home, ".grok"), platform: "linux" as const, mdmDir: null, claudeManagedPath: join(base, "no-managed.json") });
const stubArgs = (scenario: string) => [STUB, `--stub=${scenario}`, `--stub-out=${out}`];
const claudeCfg = (scenario: string): ClaudeTextOnlyConfig => ({
  cli: process.execPath, cliPrefixArgs: stubArgs(scenario), tmpBase: join(base, "tmp"),
  env: { PATH: "/usr/bin:/bin" } as NodeJS.ProcessEnv, preflight: preflight(), postResultGraceMs: 3000,
});
const grokParent = () => { const parent = join(home, ".grok"); mkdirSync(parent, { recursive: true }); writeFileSync(join(parent, "auth.json"), "{}"); return parent; };
const headlessCfg = (engine: "fuigo" | "grok", scenario: string): HeadlessEngineConfig => ({
  engine, cli: process.execPath, cliPrefixArgs: stubArgs(scenario), tmpBase: join(base, "tmp"), pathValue: "/usr/bin:/bin", fluxKey: "flux-test-key",
  preflight: preflight(), postResultGraceMs: 3000, ...(engine === "grok" ? { parentGrokHome: grokParent() } : {}),
});
const input = (over: Partial<TextOnlyTurnInput> = {}): TextOnlyTurnInput => ({
  cwd: join(base, "bot"), system: fixedPrompt("SYS"), text: "USER", model: "model-1", outputSchema: SCHEMA, signal: new AbortController().signal,
  maxOutputTokens: 2000, maxOutputBytes: 12 * 1024, context: { botId: "bot", runId: "run1", family: "lived", attempt: 1 }, ...over,
  transport: { ...over.transport, gate: openLearningGate("continuity") },
});
const HOUSEKEEPING = [expect.stringMatching(/^backups\/\.claude\.json\.backup\.\d+$/), "plugins/store/cc-plugin-fixture_builtin-0a1b2c.json"];
const run = (engine: "claude" | "fuigo" | "grok", scenario: string, over: Partial<TextOnlyTurnInput> = {}) =>
  engine === "claude" ? claudeTextOnlyTurn(input(over), claudeCfg(scenario)) : headlessTextOnlyTurn(input(over), headlessCfg(engine, scenario));

posix("1.0.25 reflectcause: the engine's own config-dir files never discard a conforming answer", () => {
  // SITES.md row S1 (gateRun home-file check), one row per production turn that reaches it.
  for (const engine of ["claude", "fuigo", "grok"] as const) {
    it(`${engine}: a run whose CLI writes backups/<ms> and plugins/store into its config dir is validated and keeps its answer`, async () => {
      const r = await run(engine, "cli-housekeeping");
      expect(r.isolation.homeNewFiles).toEqual(expect.arrayContaining(HOUSEKEEPING));
      expect(r.verdict.state).toBe("validated");
      expect(r.text).toBe(JSON.stringify({ ok: true }));
    });
  }
  it("claude: a second run with a new backup timestamp is validated too (no miss key, nothing counted)", async () => {
    const first = await run("claude", "cli-housekeeping");
    const second = await run("claude", "cli-housekeeping", { transport: { history: recordMiss(emptyMissHistory(), first.verdict) } });
    expect([first.verdict.state, second.verdict.state]).toEqual(["validated", "validated"]);
    expect(second.text).toBe(JSON.stringify({ ok: true }));
  });
});

posix("1.0.25 reflectcause: the safety core is kept beside the housekeeping files", () => {
  it("a run that lists an MCP server is still unsupported, answer discarded", async () => {
    const r = await run("claude", "cli-housekeeping-mcp");
    expect(r.verdict).toMatchObject({ state: "unsupported", reason: "managed-config", detail: "mcp:evil" });
    expect(r.text).toBe("");
  });
  it("a run that lists a tool is still unsupported, answer discarded", async () => {
    const r = await run("claude", "cli-housekeeping-tools");
    expect(r.verdict).toMatchObject({ state: "unsupported", reason: "tools" });
    expect(r.text).toBe("");
  });
  it("a write in the working dir is still an isolation miss, answer discarded", async () => {
    const r = await run("claude", "cli-housekeeping-cwd");
    expect(r.verdict).toMatchObject({ state: "refused", reason: "isolation", missKey: "cwd:AGENTS.md" });
    expect(r.text).toBe("");
  });
  it("a write in the temp root (the child's HOME) is still an isolation miss, answer discarded", async () => {
    const r = await run("claude", "cli-housekeeping-root");
    expect(r.verdict).toMatchObject({ state: "refused", reason: "isolation", missKey: "root:.cache-note" });
    expect(r.text).toBe("");
  });
});
