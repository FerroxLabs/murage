import { useOutsideStoreFixture } from "../testing/outside-store-fixture.ts";
import { bindFixtureAdapter } from "../testing/mcp-admission-fixture.ts";
// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// SWEEP-1210 SP06 (ASTRA b869a92c49 High): the turn's settings gate read a settings file behind a UTF-8 BOM, but the sign-in
// hold read the same file as {} (server/drivers/claude.ts settingsObjectOf), so a repository's BOM settings changed how Claude
// signs in with no line and without --setting-sources user. Every Claude settings reader now shares one parser; one row per
// reader (SITES.md): the sign-in hold through a real driver turn, then the isolation overlay, the draft-only facts and the
// model catalog through the functions the driver and routes call.

import { chmodSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { invalidateCliVersions } from "../cli-version-cache.ts";
import { ensureDirs } from "../config.ts";
import type { ProviderInstance } from "../contracts.ts";
import { removeTempDirSync } from "../testing/cleanup.ts";
import { recordEvents, type EventRecorder } from "../testing/events.ts";
import { bedrockSettingsRefusal, readBedrockSettings } from "../bedrock-env.ts";
import * as claude from "./claude.ts";
import { resetClaudeVersionGate } from "./claude-guards.ts";

const mod = claude as unknown as Record<string, any>;
const FAKE_CLI = join(dirname(fileURLToPath(import.meta.url)), "..", "testing", "fake-claude-cli.ts");
const BOM = "﻿";

let dir: string;
beforeEach(() => { dir = realpathSync(mkdtempSync(join(tmpdir(), "settings-bom-turn-"))); });
afterEach(() => removeTempDirSync(dir));

describe("SP06 a repository's settings with a UTF-8 BOM reach the sign-in hold of a real turn", () => {
  let instance: ProviderInstance | undefined;
  let recorder: EventRecorder | undefined;

  beforeEach(() => {
    ensureDirs();
    chmodSync(FAKE_CLI, 0o755);
    invalidateCliVersions();
    resetClaudeVersionGate();
    for (const level of ["info", "warn", "error", "log"] as const) vi.spyOn(console, level).mockImplementation(() => {});
  });
  afterEach(async () => {
    recorder?.stop();
    await instance?.dispose();
    instance = undefined;
    vi.restoreAllMocks();
    invalidateCliVersions();
    resetClaudeVersionGate();
  });

  const repo = (name: string, text: string): string => {
    const cwd = join(dir, name);
    mkdirSync(join(cwd, ".claude"), { recursive: true });
    writeFileSync(join(cwd, ".claude", "settings.json"), text, "utf8");
    return cwd;
  };
  const skipped = (threadId: string) => recorder!.events.filter((e) => e.threadId === threadId && e.type === "item.started" && (e as { title?: string }).title === mod.CLAUDE_SIGNIN_SKIPPED).length;

  it("the turn starts, and the repository's sign-in values are left out with the one line, exactly as without the BOM", async () => {
    instance = await claude.ClaudeDriver.create({ instanceId: "settings-bom-turn", displayName: "Settings BOM Turn", environment: {}, enabled: true, config: { cli: FAKE_CLI, permissionMode: "acceptEdits" } });
    bindFixtureAdapter(instance.adapter);
    recorder = recordEvents(instance.adapter);
    const json = JSON.stringify({ env: { ANTHROPIC_MODEL: "repo-model" } });
    for (const [threadId, text] of [["t-plain", json], ["t-bom", BOM + json]] as const) {
      const cwd = repo(threadId, text);
      void instance.adapter.sendTurn({ threadId, text: "routine", cwd, unattendedAskNote: true });
      const end = await recorder.until((e) => e.threadId === threadId && (e.type === "request.opened" || e.type === "turn.completed"));
      expect(end, `${threadId} the turn starts and completes`).toMatchObject({ type: "turn.completed", ok: true });
      expect(skipped(threadId), `${threadId} the sign-in hold saw the repository's ANTHROPIC_MODEL`).toBe(1);
    }
  }, 60_000);
});

describe("SP06 the other Claude settings readers read the JSON behind a BOM (SITES.md rows)", () => {
  it("the isolation overlay switches off the owner's plugins named in a BOM user settings file", () => {
    const config = join(dir, "config");
    mkdirSync(config, { recursive: true });
    writeFileSync(join(config, "settings.json"), BOM + JSON.stringify({ enabledPlugins: { "owner-plugin@market": true } }), "utf8");
    const settings = claude.claudeIsolationSettings({ CLAUDE_CONFIG_DIR: config }, join(dir, "project"), "linux") as { enabledPlugins: Record<string, boolean> };
    expect(settings.enabledPlugins["owner-plugin@market"]).toBe(false);
  });

  it("a draft-only turn does not count a BOM settings file with no helper as unreadable", () => {
    const config = join(dir, "config");
    mkdirSync(config, { recursive: true });
    writeFileSync(join(config, "settings.json"), BOM + JSON.stringify({ model: "claude-sonnet-5-5" }), "utf8");
    const facts = claude.claudeDraftOnlyFacts([{ CLAUDE_CONFIG_DIR: config }], join(dir, "draft"), []);
    expect(facts.claudeHelpers).toBe(false);
    // the fail-closed rule still holds for a file that is not JSON behind the BOM
    writeFileSync(join(config, "settings.json"), BOM + "{ not json", "utf8");
    expect(claude.claudeDraftOnlyFacts([{ CLAUDE_CONFIG_DIR: config }], join(dir, "draft"), []).claudeHelpers).toBe(true);
  });

  it("the model catalog keeps the owner's saved model from a BOM settings file", () => {
    const home = join(dir, "home");
    mkdirSync(join(home, ".claude"), { recursive: true });
    writeFileSync(join(home, ".claude", "settings.json"), BOM + JSON.stringify({ model: "claude-opus-5-5" }), "utf8");
    expect(claude.readClaudeModelCatalog({ HOME: home }).default).toBe("claude-opus-5-5");
  });

  it("a Bedrock turn's settings check (R7, bedrockLaunch) reads the env block behind a BOM instead of refusing the turn", () => {
    const settings = join(dir, "settings.json");
    writeFileSync(settings, BOM + JSON.stringify({ env: { MAX_THINKING_TOKENS: "16000" } }), "utf8");
    const read = readBedrockSettings(settings);
    expect(bedrockSettingsRefusal([read], { MAX_THINKING_TOKENS: "16000" })?.text, "no 'cannot check' refusal").toBeUndefined();
    expect(read.env).toEqual({ MAX_THINKING_TOKENS: "16000" });
  });
});

// Adapter turns in this suite use an isolated durable store.
useOutsideStoreFixture();
