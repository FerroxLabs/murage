// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The environment a command or a tool server gets on a turn with a model connection, through the real Codex and Claude drivers with
// stand-in engines and made-up values. The engine keeps what it needs to sign in; what it starts gets the turn's environment without it.
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { ClaudeDriver } from "./drivers/claude.ts";
import { CodexDriver } from "./drivers/codex.ts";
import { resetIsolationCache } from "./drivers/isolation-cache.ts";
import { installMurageExec, writeExecEnvFile } from "./drivers/murage-exec.ts";
import type { ProviderTurnRoute } from "./provider-routing.ts";
import { recordAdmittedEvents as recordEvents } from "./testing/admitted-events.ts";
import { fixtureBotFolder } from "./testing/bot-folder-fixture.ts";
import { removeTempDirSync } from "./testing/cleanup.ts";
import { fixtureCredentialFingerprint } from "./testing/fixture-dump.ts";
import { useOutsideStoreFixture } from "./testing/outside-store-fixture.ts";

const VALUE = "made-up-connection-value";
const route = (over: Partial<ProviderTurnRoute>): ProviderTurnRoute => ({ connectionId: "c", preset: "openai", protocol: "responses", baseUrl: "http://127.0.0.1:49999/v1", apiKey: VALUE, model: "fixture-model", revision: "1", ...over });

/** Who a turn is for, as the server names it on the turn. Every origin reaches the same driver launch. */
const ORIGINS: Array<[string, Record<string, unknown>]> = [
  ["the owner", { warmIdentity: { botId: "b", audience: "owner", decidedOwner: true } }],
  ["a guest", { warmIdentity: { botId: "b", audience: "non-owner", humanPrincipal: "guest-1" }, stopLine: true }],
  ["a webhook or routine", { warmIdentity: { botId: "b", audience: "owner", decidedOwner: false } }],
  ["a teammate", { warmIdentity: { botId: "b", audience: "non-owner" }, roomMember: true }],
];

const saved = { ...process.env };
afterEach(() => {
  for (const name of ["FLUX_API_KEY", "FAKE_CODEX_DUMP", "FAKE_CLAUDE_DUMP"]) {
    if (saved[name] === undefined) delete process.env[name]; else process.env[name] = saved[name];
  }
});

async function turn(kind: "codex" | "claude", input: Record<string, unknown>, environment: Record<string, string> = {}): Promise<any> {
  resetIsolationCache(); // the fixture's version answer is remembered per program file
  const home = mkdtempSync(join(tmpdir(), "murage-command-env-"));
  const dump = join(home, "dump.json");
  mkdirSync(join(home, "codex"));
  const driver: any = kind === "codex" ? CodexDriver : ClaudeDriver;
  const instance = await driver.create({
    instanceId: `fixture-${kind}`, displayName: kind, enabled: true,
    environment: { HOME: home, USERPROFILE: home, CODEX_HOME: join(home, "codex"), FAKE_CODEX_VERSION: "codex-cli 0.167.0", FAKE_CODEX_TOOLS: "[]", [kind === "codex" ? "FAKE_CODEX_DUMP" : "FAKE_CLAUDE_DUMP"]: dump, ...environment },
    config: driver.decodeConfig({ cli: join(import.meta.dirname, "testing", kind === "codex" ? "fake-codex-app-server.ts" : "fake-claude-cli.ts") }),
  });
  const events = recordEvents(instance.adapter);
  try {
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "command-env", text: "fixture only", ...input } as never);
    await events.until((event) => event.type === "turn.completed");
    expect(events.events.filter((event) => event.type === "runtime.error").map((event) => (event as { message?: string }).message)).toEqual([]);
    return JSON.parse(readFileSync(dump, "utf8"));
  } finally { events.stop(); await instance.dispose(); removeTempDirSync(home); }
}

/** What Codex hands a shell command, from its own `shell_environment_policy` settings: everything, minus `exclude`, with `set` written
 *  over it. Later `-c` settings win; a dotted `set.NAME` adds to the table (measured on codex-cli 0.167.0, exec and app-server). */
function codexCommandEnv(dump: { argv: string[]; env: Record<string, string | undefined> }): Record<string, string | undefined> {
  let set: Record<string, string> = {};
  let exclude: string[] = [];
  dump.argv.forEach((arg, at) => {
    if (dump.argv[at - 1] !== "-c") return;
    const table = /^shell_environment_policy\.set=\{(.*)\}$/s.exec(arg);
    if (table) set = Object.fromEntries([...table[1]!.matchAll(/([A-Za-z0-9_-]+)=("(?:[^"\\]|\\.)*")/g)].map((m) => [m[1]!, JSON.parse(m[2]!) as string]));
    const one = /^shell_environment_policy\.set\.([A-Za-z0-9_-]+)=(.*)$/s.exec(arg);
    if (one) set[one[1]!] = JSON.parse(one[2]!) as string;
    if (arg.startsWith("shell_environment_policy.exclude=")) exclude = JSON.parse(arg.slice(arg.indexOf("=") + 1)) as string[];
  });
  return { ...Object.fromEntries(Object.entries(dump.env).filter(([name]) => !exclude.includes(name))), ...set };
}

describe("command environment on Codex", () => {
  it.each(ORIGINS)("a connection turn for %s", async (_who, origin) => {
    const dump = await turn("codex", { model: "fixture-model", providerRoute: route({}), ...origin });
    expect(dump.env.MURAGE_PROVIDER_API_KEY).toBe(fixtureCredentialFingerprint(VALUE));
    expect(codexCommandEnv(dump).MURAGE_PROVIDER_API_KEY || undefined).toBeUndefined();
    expect(codexCommandEnv(dump).CODEX_HOME).toBe(dump.env.CODEX_HOME);
  });

  it("an older Codex, which Murage starts without its own shell settings", async () => {
    const dump = await turn("codex", { model: "fixture-model", providerRoute: route({}) }, { FAKE_CODEX_VERSION: "codex-cli 0.120.0" });
    expect((dump.argv as string[]).join(" ")).not.toContain("shell_environment_policy.inherit");
    expect(codexCommandEnv(dump).MURAGE_PROVIDER_API_KEY || undefined).toBeUndefined();
  });

  it("a Flux model and a model on this computer", async () => {
    process.env.FLUX_API_KEY = "sk-flux-test-key";
    const flux = await turn("codex", { model: "flux::flux-auto", ...ORIGINS[0]![1] });
    expect(flux.env.MURAGE_FLUX_API_KEY).toBe(fixtureCredentialFingerprint("sk-flux-test-key"));
    expect(codexCommandEnv(flux).MURAGE_FLUX_API_KEY || undefined).toBeUndefined();
    const local = await turn("codex", { model: "unsloth::fixture-local" }, { UNSLOTH_STUDIO_AUTH_TOKEN: "made-up-local-value" });
    expect(local.env.MURAGE_LOCAL_UNSLOTH_API_KEY).toBe(fixtureCredentialFingerprint("made-up-local-value"));
    expect(codexCommandEnv(local).MURAGE_LOCAL_UNSLOTH_API_KEY || undefined).toBeUndefined();
  });

  it("a tool server gets its own variables by name and no other", async () => {
    const dump = await turn("codex", { model: "fixture-model", providerRoute: route({}), integrations: { agents: { command: "node", args: [join(import.meta.dirname, "testing/fake-idle-mcp.mjs"), "fixture-tools"], env: {} } } });
    const forwarded = (dump.argv as string[]).filter((arg) => /^mcp_servers\..*\.env_vars=/.test(arg));
    expect(forwarded.length).toBeGreaterThan(0);
    expect(forwarded.join("\n")).not.toMatch(/MURAGE_(PROVIDER|FLUX|LOCAL_\w+)_API_KEY/);
    expect(JSON.stringify(dump.argv)).not.toContain(VALUE);
  });
});

describe.skipIf(process.platform === "win32")("command environment on Claude", () => {
  /** The turn's environment file, given back to the shipped wrapper, which starts every command and tool server of a turn. */
  const started = (dump: { execFile: string | null }) => {
    const pairs = Object.fromEntries((dump.execFile ?? "").split("\0").filter(Boolean).map((pair) => [pair.slice(0, pair.indexOf("=")), pair.slice(pair.indexOf("=") + 1)]));
    expect(pairs.PATH).toBeTruthy();
    const file = writeExecEnvFile("command-env-again", pairs, tmpdir(), "/bin/bash");
    const nonce = "0123456789abcdef0123456789abcdef";
    const run = (extra: Record<string, string>) => {
      const out = spawnSync(installMurageExec(), ["env"], { env: { MURAGE_EXEC_ENV_FILE: file, ...extra }, encoding: "utf8" });
      expect(out.status, out.stderr).toBe(0);
      return out.stdout;
    };
    return {
      command: run({}),
      server: run({ MURAGE_EXEC_NONCE: nonce, MURAGE_EXEC_KEEP: `mcp:${nonce}:` }),
      ownServer: run({ MURAGE_EXEC_NONCE: nonce, MURAGE_EXEC_KEEP: `mcp:${nonce}:ANTHROPIC_API_KEY`, ANTHROPIC_API_KEY: "made-up-tool-value" }),
    };
  };
  const anthropic = route({ preset: "anthropic", protocol: "anthropic" });

  it.each(ORIGINS)("a connection turn for %s", async (_who, origin) => {
    const dump = await turn("claude", { model: "fixture-model", providerRoute: anthropic, ...origin });
    expect(dump.env.ANTHROPIC_API_KEY).toBe(fixtureCredentialFingerprint(VALUE));
    expect(dump.env.ANTHROPIC_AUTH_TOKEN).toBe(fixtureCredentialFingerprint(VALUE));
    const env = started(dump);
    expect(env.command).not.toContain(VALUE);
    expect(env.server).not.toContain(VALUE);
    // without its value the address goes too: a sign-in of the owner's own is never sent to the connection's address
    expect(env.command).not.toMatch(/^ANTHROPIC_/m);
    expect(env.ownServer).toContain("ANTHROPIC_API_KEY=made-up-tool-value\n");
    expect(env.ownServer).not.toContain(VALUE);
  });

  it("a Flux model", async () => {
    process.env.FLUX_API_KEY = "sk-flux-test-key";
    const dump = await turn("claude", { model: "flux-auto" });
    expect(dump.env.ANTHROPIC_API_KEY).toBe(fixtureCredentialFingerprint("sk-flux-test-key"));
    expect(started(dump).command).not.toContain("sk-flux-test-key");
  });

  it("the owner's own Claude sign-in stays as it was", async () => {
    const dump = await turn("claude", { model: "claude-sonnet-5-5" }, { CLAUDE_CODE_OAUTH_TOKEN: "made-up-sign-in-value" });
    expect(started(dump).command).toContain("CLAUDE_CODE_OAUTH_TOKEN=made-up-sign-in-value\n");
  });
});

useOutsideStoreFixture();
