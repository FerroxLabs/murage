import { useOutsideStoreFixture } from "../../testing/outside-store-fixture.ts";
// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Fuigo 1.0.32 driver-facing changes (FUIGO-1032-DRIVER-CHANGES.md), held on a
// driver that must also run 1.0.31:
//   - `--permission-mode acceptEdits` now approves workspace edits by itself. Murage never passes it,
//     at any level: Murage's own approval layer keeps deciding every edit.
//   - Any provider API key in the engine's env now triggers a daily model-list call to that provider,
//     with no switch. Only the credential the turn runs on reaches the engine, from the instance env
//     and from the owner's captured shell map alike, and the subscription refresh is switched off.
// Every value here is fake.
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ensureDirs } from "../../config.ts";
import type { ProviderDriver } from "../../contracts.ts";
import { recordEvents } from "../../testing/events.ts";
import { removeTempDirSync } from "../../testing/cleanup.ts";
import type { AcpConfig } from "./core.ts";
import { FUIGO_AGENT_SPAWNS_OFF, FUIGO_COMPACTION_PINS, FUIGO_ENVRC_OFF, FUIGO_RETRY_PINS, FUIGO_SESSION_SHARING_OFF, FUIGO_TELEMETRY_OFF, FUIGO_TURN_PINS, FUIGO_UNSET_ENV, FUIGO_WITHHELD_PROVIDER_ENV, FuigoAgentDriver, scrubFuigoHandedEnv, withholdFuigoProviderEnv } from "./fuigo.ts";

// Names a provider switcher or a developer exports in the owner's shell; a Finder-launched Murage never had them.
const SHELL_ONLY = {
  GROQ_API_KEY: "fake-shell-groq-0001-not-real",
  OPENROUTER_API_KEY: "fake-shell-openrouter-0002-not-real",
  DEEPSEEK_API_KEY: "fake-shell-deepseek-0003-not-real",
  GROK_API_KEY: "fake-shell-grok-0004-not-real",
  LC_ANTHROPIC_AUTH_TOKEN: "fake-shell-lc-0005-not-real",
  FUIGO_CODE_API_KEY: "fake-shell-not-a-flux-key",
  FUIGO_DISABLE_MODEL_REFRESH: "0",
  FUIGO_SUBAGENTS: "1",
  FUIGO_WORKFLOWS: "1",
  FUIGO_SCHEDULER_BACKGROUND_LOOPS: "1",
  FUIGO_GOAL: "1",
  FUIGO_IDLE_COMPACTION: "1",
  FUIGO_AGENT: "general-purpose",
  FUIGO_WORKSPACE_REWIND_GIT: "1",
  // a direnv user's shell: a non-zero timeout turns Fuigo 1.0.38's .envrc evaluation on
  FUIGO_ENVRC_TIMEOUT_SECS: "5",
  // a shell that turns Fuigo's own telemetry on
  FUIGO_TELEMETRY_ENABLED: "true",
} as const;

vi.mock("../../env-path.ts", async (original) => {
  const real = await original<typeof import("../../env-path.ts")>();
  return {
    ...real,
    captureOwnerEnv: vi.fn(async () => {
      const env: Record<string, string> = {};
      for (const [name, value] of Object.entries(process.env)) if (typeof value === "string") env[name] = value;
      return { env: { ...env, ...SHELL_ONLY, PATH: real.augmentedPath() }, capture: "session" as const };
    }),
  };
});

const cli = fileURLToPath(new URL("../../testing/fake-acp-cli.ts", import.meta.url));
const FLUX = "sk-flux-fixture-only";
const homes: string[] = [];

beforeEach(() => {
  ensureDirs();
  for (const key of Object.keys(process.env)) if (/KEY|TOKEN|SECRET|PASSWORD|AUTH|CREDENTIAL|MODEL_REFRESH/i.test(key)) vi.stubEnv(key, "");
});
afterEach(() => {
  vi.unstubAllEnvs();
  for (const home of homes.splice(0)) removeTempDirSync(home);
});

type Spawned = { argv: string[]; env: Record<string, string> };

async function turn(options: { fullAuto?: boolean; environment?: Record<string, string>; enforced?: { routeAsks?: true; stopLine?: true; askLevel?: true } } = {}): Promise<Spawned> {
  const home = mkdtempSync(join(tmpdir(), "murage-fuigo-1032-"));
  homes.push(home);
  const dump = join(home, "spawn.json");
  const driver = FuigoAgentDriver as unknown as ProviderDriver<AcpConfig>;
  const instance = await driver.create({ instanceId: "fuigo-1032", displayName: "Fuigo", enabled: true,
    config: driver.decodeConfig({ cli, fullAuto: options.fullAuto === true }),
    environment: { HOME: home, USERPROFILE: home, FAKE_ACP_MODE: "happy", FAKE_ACP_DUMP: dump, FAKE_ACP_MCP_READY: "1", FAKE_ACP_MODELS: "fixture-model",
      FUIGO_API_KEY: FLUX, ...options.environment } });
  const recorder = recordEvents(instance.adapter);
  try {
    await instance.adapter.sendTurn({ threadId: "f1032", text: "hello", cwd: home, ...options.enforced });
    await recorder.until((event) => event.threadId === "f1032" && event.type === "turn.completed", 15000);
    return JSON.parse(readFileSync(dump, "utf8")) as Spawned;
  } finally { recorder.stop(); await instance.dispose(); }
}

// H96 (cl-cloudimg1): what Murage sends the engine for plain answers. Each plain answer is exactly one session/prompt on the
// fake engine (the append-only RPC log, which survives a respawn), and the engine carries all three H96 switches at 0,
// so a real Fuigo makes no recap or title-refresh call of its own after the answer (real-engine witness:
// fuigo-turn-summary-1026.test.ts, opt-in).
async function plainAnswers(count: number): Promise<{ prompts: string[]; env: Record<string, string> }> {
  const home = mkdtempSync(join(tmpdir(), "murage-fuigo-h96-"));
  homes.push(home);
  const dump = join(home, "spawn.json"), rpc = join(home, "rpc.jsonl");
  const driver = FuigoAgentDriver as unknown as ProviderDriver<AcpConfig>;
  const instance = await driver.create({ instanceId: "fuigo-h96", displayName: "Fuigo", enabled: true,
    config: driver.decodeConfig({ cli, fullAuto: false }),
    environment: { HOME: home, USERPROFILE: home, FAKE_ACP_MODE: "happy", FAKE_ACP_DUMP: dump, FAKE_ACP_RPC_FULL_LOG: rpc, FAKE_ACP_MCP_READY: "1",
      FAKE_ACP_MODELS: "fixture-model", FUIGO_API_KEY: FLUX } });
  const recorder = recordEvents(instance.adapter);
  try {
    for (let i = 1; i <= count; i++) {
      const started = await instance.adapter.sendTurn({ threadId: "fh96", text: `plain question ${i}`, cwd: home });
      await recorder.until((event) => event.type === "turn.completed" && event.turnId === started.turnId, 15000);
    }
    const calls = readFileSync(rpc, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as { method?: string; params?: { prompt?: { text?: string }[] } });
    const prompts = calls.filter((call) => call.method === "session/prompt").map((call) => (call.params?.prompt ?? []).map((part) => part.text ?? "").join(" "));
    return { prompts, env: (JSON.parse(readFileSync(dump, "utf8")) as Spawned).env };
  } finally { recorder.stop(); await instance.dispose(); }
}

describe("H96: one request per plain answer", () => {
  it("three plain answers send exactly three prompts to the engine, and the engine runs with the three H96 switches at 0", async () => {
    const { prompts, env } = await plainAnswers(3);
    expect(prompts).toHaveLength(3);
    prompts.forEach((text, i) => expect(text).toContain(`plain question ${i + 1}`));
    expect([env.FUIGO_TURN_SUMMARY, env.FUIGO_TITLE_REFRESH, env.FUIGO_ACTIVE_AGENT_MESSAGES]).toEqual(["0", "0", "0"]);
  }, 60000);
});

const modeOf = (argv: string[]) => argv[argv.indexOf("--permission-mode") + 1];

describe("Fuigo 1.0.32: acceptEdits approves workspace edits, so Murage never passes it", () => {
  it.each([
    ["Ask level", { fullAuto: false, enforced: { routeAsks: true as const, askLevel: true as const } }, "default"],
    ["Auto with Murage's stop line", { fullAuto: true, enforced: { stopLine: true as const } }, "default"],
    ["Auto routing asks to Murage", { fullAuto: true, enforced: { routeAsks: true as const } }, "default"],
    ["an asking instance", { fullAuto: false }, "default"],
    ["Full access", { fullAuto: true }, "default"],
  ])("%s spawns --permission-mode %s and never acceptEdits", async (_label, options, expected) => {
    const { argv } = await turn(options);
    expect(argv.filter((arg) => arg === "--permission-mode")).toHaveLength(1);
    expect(modeOf(argv)).toBe(expected);
    expect(argv).not.toContain("acceptEdits");
  }, 30000);

  it("the Cloud launcher accepts only default for Fuigo and Grok", () => {
    const launcher = readFileSync(fileURLToPath(new URL("../../../deploy/cloud-home/murage-turn-launch.py", import.meta.url)), "utf8");
    expect(launcher).toMatch(/^PERMISSION_MODES = one_of\("default"\)$/m);
    expect(launcher).toMatch(/"fuigoAgent": ArgvRule\(\{"--permission-mode": PERMISSION_MODES,/);
    expect(launcher).toMatch(/"grokAgent": ArgvRule\(\{"--permission-mode": PERMISSION_MODES,/);
    expect(launcher).not.toContain("fuigo_full_access");
  });
});

describe("Fuigo subagents are off on every bot turn: a subagent definition cannot run wider than the bot", () => {
  it.each([
    ["Ask level", { fullAuto: false, enforced: { routeAsks: true as const, askLevel: true as const } }],
    ["Auto with Murage's stop line", { fullAuto: true, enforced: { stopLine: true as const } }],
    ["Full access", { fullAuto: true }],
  ])("%s: FUIGO_SUBAGENTS=0 over the instance's 1 and the shell's 1", async (_label, options) => {
    const { env } = await turn({ ...options, environment: { FUIGO_SUBAGENTS: "1" } });
    expect(env.FUIGO_SUBAGENTS).toBe("0");
  }, 30000);

  it.each([
    ["Ask level", { fullAuto: false, enforced: { routeAsks: true as const, askLevel: true as const } }],
    ["Full access", { fullAuto: true }],
  ])("%s: a kept process makes no idle summary call (1.0.53 idle compaction), over the instance's and the shell's 1", async (_label, options) => {
    const { env } = await turn({ ...options, environment: { FUIGO_IDLE_COMPACTION: "1" } });
    expect(env.FUIGO_IDLE_COMPACTION).toBe("0");
  }, 30000);

  it.each([
    ["Ask level", { fullAuto: false, enforced: { routeAsks: true as const, askLevel: true as const } }],
    ["Auto with Murage's stop line", { fullAuto: true, enforced: { stopLine: true as const } }],
    ["Full access", { fullAuto: true }],
  ])("%s: workflows, scheduler loops and goal runs pinned to 0, FUIGO_AGENT and FUIGO_WORKSPACE_REWIND_GIT never reach the engine", async (_label, options) => {
    const { env } = await turn({ ...options, environment: { FUIGO_WORKFLOWS: "1", FUIGO_SCHEDULER_BACKGROUND_LOOPS: "1", FUIGO_GOAL: "1", FUIGO_AGENT: "general-purpose", FUIGO_WORKSPACE_REWIND_GIT: "1" } });
    expect(env.FUIGO_WORKFLOWS).toBe("0");
    expect(env.FUIGO_SCHEDULER_BACKGROUND_LOOPS).toBe("0");
    expect(env.FUIGO_GOAL).toBe("0");
    for (const name of FUIGO_UNSET_ENV) expect([name, env[name]]).toEqual([name, undefined]);
  }, 30000);

  it.each([
    ["Ask level", { fullAuto: false, enforced: { routeAsks: true as const, askLevel: true as const } }],
    ["Full access", { fullAuto: true }],
  ])("%s: H96 ADDITION 2 the engine's final env carries FUIGO_ACTIVE_AGENT_MESSAGES=0 over the instance's 1", async (_label, options) => {
    const { env } = await turn({ ...options, environment: { FUIGO_ACTIVE_AGENT_MESSAGES: "1" } });
    expect(env.FUIGO_ACTIVE_AGENT_MESSAGES).toBe("0");
  }, 30000);

  // H96 (MAIN 22:05Z): Fuigo 1.0.50's own title-refresh switch defaults to 0 next to the recap switch; its call could not be
  // made to fire in a fixture (trigger not reproduced), so the row is the engine's final env. An owner's own value is kept.
  it.each([
    ["Ask level", { fullAuto: false, enforced: { routeAsks: true as const, askLevel: true as const } }],
    ["Full access", { fullAuto: true }],
  ])("%s: H96 the engine's final env carries FUIGO_TITLE_REFRESH=0 and FUIGO_TURN_SUMMARY=0 by default", async (_label, options) => {
    const { env } = await turn(options);
    expect([env.FUIGO_TITLE_REFRESH, env.FUIGO_TURN_SUMMARY]).toEqual(["0", "0"]);
  }, 30000);

  it("H96: an owner's own FUIGO_TITLE_REFRESH=1 on the engine is kept, the recap still defaults to 0", async () => {
    const { env } = await turn({ fullAuto: true, environment: { FUIGO_TITLE_REFRESH: "1" } });
    expect([env.FUIGO_TITLE_REFRESH, env.FUIGO_TURN_SUMMARY]).toEqual(["1", "0"]);
  }, 30000);

  it.each([
    ["Ask level", { fullAuto: false, enforced: { routeAsks: true as const, askLevel: true as const } }],
    ["Full access", { fullAuto: true }],
  ])("%s: H132 the engine's final env carries FUIGO_IMAGE_GEN=0, FUIGO_IMAGE_EDIT=0 and FUIGO_VIDEO_GEN=0 by default", async (_label, options) => {
    const { env } = await turn(options);
    expect([env.FUIGO_IMAGE_GEN, env.FUIGO_IMAGE_EDIT, env.FUIGO_VIDEO_GEN]).toEqual(["0", "0", "0"]);
  }, 30000);

  it("H132: an owner's own FUIGO_IMAGE_GEN=1 on the engine is kept, the other two still default to 0", async () => {
    const { env } = await turn({ fullAuto: true, environment: { FUIGO_IMAGE_GEN: "1" } });
    expect([env.FUIGO_IMAGE_GEN, env.FUIGO_IMAGE_EDIT, env.FUIGO_VIDEO_GEN]).toEqual(["1", "0", "0"]);
  }, 30000);

  it("the three spawn pins are exactly the ones Fuigo's maintainers named, each \"0\"", () => {
    expect(FUIGO_AGENT_SPAWNS_OFF).toEqual({ FUIGO_WORKFLOWS: "0", FUIGO_SCHEDULER_BACKGROUND_LOOPS: "0", FUIGO_GOAL: "0" });
  });

  it("strips FUIGO_AGENT and FUIGO_WORKSPACE_REWIND_GIT in any casing on Windows, from the child env and the handed map", () => {
    const env: Record<string, string | undefined> = { Fuigo_Agent: "general-purpose", fuigo_workspace_rewind_git: "1", FUIGO_AGENT: "", LANG: "C" };
    withholdFuigoProviderEnv(env, "win32");
    expect(env).toEqual({ LANG: "C", FUIGO_ASK_USER_QUESTION_TIMEOUT_ENABLED: "false", FUIGO_DISABLE_MODEL_REFRESH: "1", FUIGO_SUBAGENTS: "0", FUIGO_WORKFLOWS: "0", FUIGO_SCHEDULER_BACKGROUND_LOOPS: "0", FUIGO_GOAL: "0", FUIGO_ACTIVE_AGENT_MESSAGES: "0", FUIGO_IDLE_COMPACTION: "0", FUIGO_ENVRC_TIMEOUT_SECS: "0", ...FUIGO_SESSION_SHARING_OFF, ...FUIGO_RETRY_PINS, ...FUIGO_COMPACTION_PINS, ...FUIGO_TELEMETRY_OFF });
    const map: Record<string, string | undefined> = { FUIGO_AGENT: "general-purpose", FUIGO_WORKSPACE_REWIND_GIT: "1", LANG: "C" };
    scrubFuigoHandedEnv(map, {}, "linux");
    expect(map).toEqual({ LANG: "C", FUIGO_ASK_USER_QUESTION_TIMEOUT_ENABLED: "false", FUIGO_DISABLE_MODEL_REFRESH: "1", FUIGO_SUBAGENTS: "0", FUIGO_WORKFLOWS: "0", FUIGO_SCHEDULER_BACKGROUND_LOOPS: "0", FUIGO_GOAL: "0", FUIGO_ACTIVE_AGENT_MESSAGES: "0", FUIGO_IDLE_COMPACTION: "0", FUIGO_ENVRC_TIMEOUT_SECS: "0", ...FUIGO_SESSION_SHARING_OFF, ...FUIGO_RETRY_PINS, ...FUIGO_COMPACTION_PINS, ...FUIGO_TELEMETRY_OFF });
  });

  it("the handed shell map is pinned too", () => {
    const map: Record<string, string | undefined> = { fuigo_subagents: "1", Fuigo_Workflows: "1", fuigo_goal: "1", LANG: "C" };
    scrubFuigoHandedEnv(map, {}, "win32");
    expect(map).toEqual({ LANG: "C", FUIGO_ASK_USER_QUESTION_TIMEOUT_ENABLED: "false", FUIGO_DISABLE_MODEL_REFRESH: "1", FUIGO_SUBAGENTS: "0", FUIGO_WORKFLOWS: "0", FUIGO_SCHEDULER_BACKGROUND_LOOPS: "0", FUIGO_GOAL: "0", FUIGO_ACTIVE_AGENT_MESSAGES: "0", FUIGO_IDLE_COMPACTION: "0", FUIGO_ENVRC_TIMEOUT_SECS: "0", ...FUIGO_SESSION_SHARING_OFF, ...FUIGO_RETRY_PINS, ...FUIGO_COMPACTION_PINS, ...FUIGO_TELEMETRY_OFF });
  });
});

describe("Fuigo 1.0.32: the bypass is client-side only, and Murage never sends it, Full access included", () => {
  // set_mode resolves any id, "default" included, through the workspace's .fuigo/agents/<id>.md first (session_mode.rs,
  // discovery.rs), so even an advertised mode is never switched to. The other client-side bypasses: --always-approve,
  // --permission-mode bypassPermissions, and _meta.startupHints.permissionMode = alwaysAllow (resolution.rs).
  const MODES = JSON.stringify({ currentModeId: "default", availableModes: [{ id: "default" }, { id: "ask" }, { id: "agent" }, { id: "general-purpose" }, { id: "bypassPermissions" }] });
  it.each([
    ["Ask level", { fullAuto: false, enforced: { routeAsks: true as const, askLevel: true as const } }],
    ["Auto with Murage's stop line", { fullAuto: true, enforced: { stopLine: true as const } }],
    ["Auto routing asks to Murage", { fullAuto: true, enforced: { routeAsks: true as const } }],
    ["an asking instance", { fullAuto: false }],
    ["Full access", { fullAuto: true }],
  ])("%s: no set_mode, no always-approve flag, no bypass mode, no startupHints", async (_label, options) => {
    const logs = mkdtempSync(join(tmpdir(), "murage-fuigo-rpc-"));
    homes.push(logs);
    const log = join(logs, "rpc.jsonl");
    const { argv } = await turn({ ...options, environment: { FAKE_ACP_SESSION_MODES: MODES, FAKE_ACP_RPC_FULL_LOG: log } });
    expect(argv).not.toContain("--always-approve");
    expect(argv).not.toContain("--yolo");
    expect(argv).not.toContain("bypassPermissions");
    const sent = readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line) as { method: string; params: unknown });
    expect(sent.map((message) => message.method)).toContain("session/prompt");
    expect(sent.map((message) => message.method)).not.toContain("session/set_mode");
    const wire = JSON.stringify(sent);
    expect(wire).not.toContain("startupHints");
    expect(wire).not.toContain("alwaysAllow");
    expect(wire).not.toContain("agentProfile");
    expect(wire).not.toMatch(/"fuigo\/git|"_fuigo\/git|hunkTracker/);
  }, 30000);

  it("Full access answers only with a one-time allow: offered only allow_always, Murage cancels", async () => {
    const spawned = await turn({ fullAuto: true, environment: { FAKE_ACP_MODE: "permission-always-only" } }) as Spawned & { decision?: unknown };
    expect(spawned.decision).toEqual({ outcome: { outcome: "cancelled" } });
  }, 30000);

  it("Full access picks allow_once even when Fuigo lists allow_always first", async () => {
    const spawned = await turn({ fullAuto: true, environment: { FAKE_ACP_MODE: "permission-session-first" } }) as Spawned & { decision?: unknown };
    expect(spawned.decision).toEqual({ outcome: { outcome: "selected", optionId: "allow-once" } });
  }, 30000);
});

describe("Fuigo 1.0.32: only the turn's own credential reaches the engine", () => {
  it("withholds every other provider key Fuigo discovers, any casing on Windows, and turns the refresh off", () => {
    const env: Record<string, string | undefined> = { Groq_Api_Key: "x", openrouter_api_key: "y", FUIGO_DISABLE_MODEL_REFRESH: "0", MURAGE_PROVIDER_API_KEY: "route", FUIGO_API_KEY: FLUX };
    for (const name of FUIGO_WITHHELD_PROVIDER_ENV) env[name] = "fake";
    withholdFuigoProviderEnv(env, "win32");
    expect(env).toEqual({ FUIGO_ASK_USER_QUESTION_TIMEOUT_ENABLED: "false", FUIGO_DISABLE_MODEL_REFRESH: "1", FUIGO_SUBAGENTS: "0", FUIGO_WORKFLOWS: "0", FUIGO_SCHEDULER_BACKGROUND_LOOPS: "0", FUIGO_GOAL: "0", FUIGO_ACTIVE_AGENT_MESSAGES: "0", FUIGO_IDLE_COMPACTION: "0", FUIGO_ENVRC_TIMEOUT_SECS: "0", ...FUIGO_SESSION_SHARING_OFF, ...FUIGO_RETRY_PINS, ...FUIGO_COMPACTION_PINS, ...FUIGO_TELEMETRY_OFF, MURAGE_PROVIDER_API_KEY: "route", FUIGO_API_KEY: FLUX });
  });

  it("hands the engine exactly the Fuigo key the child env kept, never the shell's", () => {
    const map: Record<string, string | undefined> = { FUIGO_API_KEY: "shell-value", FUIGO_CODE_API_KEY: "shell-other", GROQ_API_KEY: "g", LANG: "C" };
    scrubFuigoHandedEnv(map, { FUIGO_API_KEY: FLUX }, "linux");
    expect(map).toEqual({ LANG: "C", FUIGO_ASK_USER_QUESTION_TIMEOUT_ENABLED: "false", FUIGO_DISABLE_MODEL_REFRESH: "1", FUIGO_SUBAGENTS: "0", FUIGO_WORKFLOWS: "0", FUIGO_SCHEDULER_BACKGROUND_LOOPS: "0", FUIGO_GOAL: "0", FUIGO_ACTIVE_AGENT_MESSAGES: "0", FUIGO_IDLE_COMPACTION: "0", FUIGO_ENVRC_TIMEOUT_SECS: "0", ...FUIGO_SESSION_SHARING_OFF, ...FUIGO_RETRY_PINS, ...FUIGO_COMPACTION_PINS, ...FUIGO_TELEMETRY_OFF, FUIGO_API_KEY: FLUX, FUIGO_UNCHARGED_401_PARK: "0" });
    const same: Record<string, string | undefined> = { FUIGO_API_KEY: FLUX };
    scrubFuigoHandedEnv(same, { FUIGO_API_KEY: FLUX }, "linux");
    expect(same.FUIGO_API_KEY).toBe(FLUX);
  });

  it("a real turn: no instance or shell provider key, the Flux key intact, refresh off", async () => {
    const { env } = await turn({ environment: { GROQ_API_KEY: "fake-instance-groq-not-real", GEMINI_API_KEY: "fake-instance-gemini-not-real", MISTRAL_API_KEY: "fake-instance-mistral-not-real" } });
    for (const name of [...FUIGO_WITHHELD_PROVIDER_ENV, "FUIGO_CODE_API_KEY"]) expect([name, env[name]]).toEqual([name, undefined]);
    expect(env.FUIGO_API_KEY).toBeDefined();
    expect(env.FUIGO_DISABLE_MODEL_REFRESH).toBe("1");
  }, 30000);
});

describe("Fuigo 1.0.38 never evaluates a folder's .envrc on a bot turn", () => {
  // A trusted folder's <cwd>/.envrc runs in the engine at session start, before any tool call reaches Murage's approvals,
  // and a bot at Auto, Full access or No limits can write it with a command that does not name the file. 0 means
  // "not evaluated" in fuigo-workspace envrc.rs (timeout_from, load_envrc_with_timeout), so every turn pins it.
  it("the pin is exactly FUIGO_ENVRC_TIMEOUT_SECS=0, and it is one of the turn pins", () => {
    expect(FUIGO_ENVRC_OFF).toEqual({ FUIGO_ENVRC_TIMEOUT_SECS: "0" });
    expect(FUIGO_TURN_PINS).toMatchObject(FUIGO_ENVRC_OFF);
  });

  it.each([
    ["Ask level", { fullAuto: false, enforced: { routeAsks: true as const, askLevel: true as const } }],
    ["Auto with Murage's stop line", { fullAuto: true, enforced: { stopLine: true as const } }],
    ["Auto routing asks to Murage", { fullAuto: true, enforced: { routeAsks: true as const } }],
    ["Full access", { fullAuto: true }],
  ])("%s: the engine gets 0 over the instance's 30 and the owner's shell 5", async (_label, options) => {
    const { env } = await turn({ ...options, environment: { FUIGO_ENVRC_TIMEOUT_SECS: "30" } });
    expect(env.FUIGO_ENVRC_TIMEOUT_SECS).toBe("0");
  }, 30000);

  it("an empty value is not left in place: empty means Fuigo's 10 second default, so it is pinned to 0 too", async () => {
    const { env } = await turn({ environment: { FUIGO_ENVRC_TIMEOUT_SECS: "" } });
    expect(env.FUIGO_ENVRC_TIMEOUT_SECS).toBe("0");
  }, 30000);

  it("the child env and the handed owner map both carry 0, any casing on Windows, never the shell's value", () => {
    const env: Record<string, string | undefined> = { Fuigo_Envrc_Timeout_Secs: "5", fuigo_envrc_timeout_secs: "3600", LANG: "C" };
    withholdFuigoProviderEnv(env, "win32");
    expect(Object.entries(env).filter(([name]) => name.toUpperCase() === "FUIGO_ENVRC_TIMEOUT_SECS")).toEqual([["FUIGO_ENVRC_TIMEOUT_SECS", "0"]]);
    const map: Record<string, string | undefined> = { FUIGO_ENVRC_TIMEOUT_SECS: "5", LANG: "C" };
    scrubFuigoHandedEnv(map, { FUIGO_ENVRC_TIMEOUT_SECS: "0" }, "linux");
    expect(map.FUIGO_ENVRC_TIMEOUT_SECS).toBe("0");
    const windows: Record<string, string | undefined> = { fuigo_ENVRC_timeout_secs: "10", LANG: "C" };
    scrubFuigoHandedEnv(windows, {}, "win32");
    expect(Object.entries(windows).filter(([name]) => name.toUpperCase() === "FUIGO_ENVRC_TIMEOUT_SECS")).toEqual([["FUIGO_ENVRC_TIMEOUT_SECS", "0"]]);
  });
});

// Adapter turns in this suite use an isolated durable store.
useOutsideStoreFixture();

describe("Fuigo 1.0.50: the engine's own telemetry and error reporting stay off on every bot turn", () => {
  // No telemetry. 1.0.50 turns both off for any non-empty DISABLE_TELEMETRY / DISABLE_ERROR_REPORTING and leaves them on
  // for an empty one; the owner's shell above also exports FUIGO_TELEMETRY_ENABLED=true.
  it.each([
    ["Ask level", { fullAuto: false, enforced: { routeAsks: true as const, askLevel: true as const } }],
    ["Full access", { fullAuto: true }],
  ])("%s: the engine gets the off values over the shell's true and the instance's empty ones", async (_label, options) => {
    const { env } = await turn({ ...options, environment: { DISABLE_TELEMETRY: "", DISABLE_ERROR_REPORTING: "", FUIGO_TELEMETRY_ENABLED: "1" } });
    expect([env.FUIGO_TELEMETRY_ENABLED, env.DISABLE_TELEMETRY, env.DISABLE_ERROR_REPORTING]).toEqual(["false", "1", "1"]);
  }, 30000);
});
