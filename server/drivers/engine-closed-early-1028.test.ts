// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// An engine that dies while it starts never had the message: the line must not say it closed in the middle of a reply. A real process and a
// real driver each time; the program stands in for an engine that starts and gives up.
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ensureDirs } from "../config.ts";
import type { ProviderInstance } from "../contracts.ts";
import { removeTempDir } from "../testing/cleanup.ts";
import { fixtureBotFolder } from "../testing/bot-folder-fixture.ts";
import { bindFixtureAdapter } from "../testing/mcp-admission-fixture.ts";
import { recordEvents } from "../testing/events.ts";
import { neutralRoutineDiagnostics } from "../account-history.ts";
import { engineClosedLine } from "./stop-copy.ts";
import { createAcpDriver, type AcpSupport } from "./acp/core.ts";
import { ClaudeDriver } from "./claude.ts";
import { CodexDriver } from "./codex.ts";

const ACP = fileURLToPath(new URL("../testing/fake-acp-cli.ts", import.meta.url));
const support: AcpSupport = {
  driverKind: "grokAgent", displayName: "Grok", defaultCli: ACP, nativeSource: "early.acp", models: { default: "", options: [] }, loginNote: "fixture",
  spawnArgs: () => [], pickAuthMethod: () => null, authFailure: "continue", isAuthenticated: () => true, fluxReach: () => "elsewhere",
} as AcpSupport;
let root: string, instance: ProviderInstance | undefined;
beforeEach(() => { ensureDirs(); root = mkdtempSync(join(tmpdir(), "closed-early-")); });
afterEach(async () => { await instance?.dispose(); instance = undefined; vi.unstubAllEnvs(); await removeTempDir(root); });

/** Answers its version check, then starts, says nothing and dies. */
const dying = (version: string) => {
  const file = join(root, "engine");
  writeFileSync(file, `#!/bin/sh\ncase "$1" in --version) echo "${version}"; exit 0;; esac\ncat >/dev/null <&0 &\nsleep 0.3\necho "missing runtime" >&2\nexit 3\n`);
  chmodSync(file, 0o755); return file;
};
async function line(name: string, cli: string, driver: { create: (...args: never[]) => unknown }): Promise<string> {
  instance = await (driver.create as (input: unknown) => Promise<ProviderInstance>)({ instanceId: "early", displayName: name, enabled: true, environment: { HOME: root, PATH: process.env.PATH ?? "" }, config: { cli, fullAuto: true, permissionMode: "acceptEdits" } });
  bindFixtureAdapter(instance.adapter);
  const records = recordEvents(instance.adapter);
  const sent = await instance.adapter.sendTurn({ threadId: "early", cwd: fixtureBotFolder(), text: "hello", ...(name === "Claude" ? { model: "claude-sonnet-5" } : {}) });
  expect(await records.until(event => event.type === "turn.completed" && event.turnId === sent.turnId, 25_000)).toMatchObject({ ok: false, stopReason: expect.stringMatching(/^(exit_before_result|stdin_write_failed)$/) });
  return String((records.events.find(event => event.type === "runtime.error") as { message?: string } | undefined)?.message);
}

it.skipIf(process.platform === "win32").each([["Grok", createAcpDriver(support), "1.0.0"], ["Codex", CodexDriver, "codex-cli 0.199.0"], ["Claude", ClaudeDriver, "2.1.295 (Claude Code)"]] as const)(
  "%s: an engine that died while it started says it never got the message", async (name, driver, version) => {
    const said = await line(name, dying(version), driver as never);
    expect(said).toContain(`${name} closed (exit code 3) before it got your message`);
    expect(said).not.toContain("finished its reply");
  }, 40_000);

it("an engine that died after it took the message still says it closed before it finished its reply", async () => {
  chmodSync(ACP, 0o755); vi.stubEnv("FAKE_ACP_MODE", "exit-on-prompt");
  const said = await line("Grok", ACP, createAcpDriver(support));
  expect(said).toContain("before it finished its reply");
}, 40_000);
it("the old name of an engine account is taken out of both closing lines", () => {
  for (const gotMessage of [true, false]) {
    const saved = { error: engineClosedLine("Work account", 3, undefined, undefined, gotMessage), attention: undefined, limitWait: undefined };
    expect(neutralRoutineDiagnostics(saved).error).toBe(engineClosedLine("This engine", 3, undefined, undefined, gotMessage));
  }
});
