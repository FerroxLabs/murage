import * as pagePolicy from "../flux-page-policy.ts";
// control: legacy cases retain their original assertions unless individually labelled red-at-4df086541 below.
import { useOutsideStoreFixture } from "../testing/outside-store-fixture.ts";
import { fixtureBotFolder } from "../testing/bot-folder-fixture.ts";
// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The header matrix (PROPOSAL-v2 5.4 and 5.8 gate 4): for every engine that can
// route through Flux, an owner turn, a non-owner turn, an owner-looking turn
// nobody proved, and a background turn each carry the exact Flux Memory headers
// in what the engine is spawned with. The fakes are the ones the driver tests
// already use (fake Claude, fake Codex app-server, fake ACP agent) and a stub
// fetch for Murage's own HTTP engines.
//
// A live echo canary (F-ECHO) is still the rollout gate: this proves what Murage
// hands each engine, not what the engine does with it.
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parse as parseYaml } from "yaml";

import { database, closeDatabase } from "../database.ts";
import { dispatch, extension } from "../testing/flux-turn.ts";
import { openLearningGate } from "../testing/open-learning-gate.ts";
import { fixedPrompt } from "../memory/fixed-prompt.ts";
import { createResolveRoute, type RouteHost } from "../memory/pip-reflect-host.ts";
import { captureSource } from "../memory/capture.ts";
import { captureWork } from "../memory/chunks.ts";
import { consolidateMemorySource } from "../memory/consolidate.ts";
import { resolveMemoryExtractor } from "../memory/extractor-connections.ts";
import { claimMemoryJob, publishMemoryWork, resetMemoryClaimCursor } from "../memory/jobs.ts";
import { reconcileMemoryRoster, type MemoryRoster } from "../memory/policy.ts";
import { setMemoryMode } from "../memory/repository.ts";
import { storeAnchorMessage } from "../memory/testing/anchor-message.ts";
import { DATA_DIR, ensureDirs } from "../config.ts";
import type { ProviderInstance, SendTurnInput } from "../contracts.ts";
import { fluxMemoryBreaker, setFluxMemorySettings } from "../flux-memory-headers.ts";
import { fluxThreadIdValue } from "../flux-usage-tags.ts";
import { removeTempDir } from "../testing/cleanup.ts";
import { recordEvents, type EventRecorder } from "../testing/events.ts";
import { fixtureMountTurn } from "../testing/mcp-admission-fixture.ts";
import { ClaudeDriver } from "./claude.ts";
import { CodexDriver } from "./codex.ts";
import { createOpenAIChatRuntime } from "../testing/bound-openai-fixture.ts";
import { FuigoAgentDriver } from "./acp/fuigo.ts";
import { GeminiAgentDriver } from "./acp/gemini.ts";
import { GrokAgentDriver } from "./acp/grok.ts";
import { HermesAgentDriver } from "./acp/hermes.ts";
import { QwenAgentDriver } from "./acp/qwen.ts";
import { OpenCodeGoDriver } from "./acp/opencode-go.ts";

const TESTING = join(dirname(fileURLToPath(import.meta.url)), "..", "testing");
const FAKE_CLAUDE = join(TESTING, "fake-claude-cli.ts");
const FAKE_CODEX = join(TESTING, "fake-codex-app-server.ts");
const FAKE_ACP = join(TESTING, "fake-acp-cli.ts");

/** Shape only, never a live credential. */
const FLUX_KEY = "sk-flux-Mmmmmmmmmmmmmmmmmmmmmmmmmmmmmmmmmmmmmmmmmmm"; // secret-scan: fixture

const APP = { "x-flux-memory-app": "murage" };
const OFF = { ...APP, "x-flux-memory-capture": "off", "x-flux-memory-inject": "off" };
/** An owner memory-on turn: capture is explicit-only (Murage's own POST), so the wire still says capture off; inject stays on. */
const OWNER_H = { ...APP, "x-flux-memory-capture": "off" };

/** The four audiences of the matrix, as the harness stamps them on a turn. */
const CASES: Array<{ name: string; turn: Partial<SendTurnInput>; headers: Record<string, string>; external?: boolean }> = [
  { name: "owner", turn: { warmIdentity: { botId: "b", audience: "owner", decidedOwner: true } }, headers: OWNER_H },
  // "Use Flux memory" off (lane 2.2): no Flux capture and no Flux inject on the owner's own turn either
  { name: "owner with Use Flux memory off", turn: { warmIdentity: { botId: "b", audience: "owner", decidedOwner: true } }, headers: OFF, external: false },
  { name: "non-owner", turn: { warmIdentity: { botId: "b", audience: "non-owner", decidedOwner: false } }, headers: OFF },
  { name: "unproven room turn", turn: { warmIdentity: { botId: "b", audience: "owner", decidedOwner: false } }, headers: OFF },
  { name: "background", turn: { background: true, warmIdentity: { botId: "b", audience: "owner", decidedOwner: true } }, headers: OFF },
];

let scratch: string;
let instance: ProviderInstance | undefined;
let recorder: EventRecorder | undefined;
let seq = 0;
let lastThread = "";
const threadId = (label: string) => (lastThread = `t-hdr-${label}-${++seq}`);
/** The exact set an engine turn carries: the memory headers plus the usage tags (flux-usage-tags.ts) of that turn and thread. */
const tagged = (turn: Partial<SendTurnInput>, memory: Record<string, string>, thread = lastThread): Record<string, string> => ({
  "x-flux-feature": turn.background ? "other" : "chat",
  ...(turn.warmIdentity?.botId ? { "x-flux-bot-id": turn.warmIdentity.botId } : {}),
  "x-flux-thread-id": fluxThreadIdValue(thread)!,
  ...memory,
});

beforeEach(() => {
  vi.spyOn(pagePolicy, "fluxPageHeaderEnabled").mockReturnValue(true);
  ensureDirs();
  for (const file of [FAKE_CLAUDE, FAKE_CODEX, FAKE_ACP]) chmodSync(file, 0o755);
  scratch = mkdtempSync(join(tmpdir(), "murage-flux-hdr-"));
  process.env.FLUX_API_KEY = FLUX_KEY;
  setFluxMemorySettings({ external: true }); // the owner saved "Use Flux memory" on (off until saved on, H06)
  fluxMemoryBreaker.reset();
});

afterEach(async () => {
  delete process.env.FLUX_API_KEY;
  delete process.env.FAKE_CLAUDE_DUMP;
  delete process.env.FAKE_CLAUDE_DUMP_EACH_TURN;
  delete process.env.FAKE_CODEX_DUMP;
  vi.unstubAllEnvs();
  setFluxMemorySettings({});
  recorder?.stop();
  await instance?.dispose();
  instance = undefined;
  recorder = undefined;
  await removeTempDir(scratch);
});

const parseLines = (value: string | undefined): Record<string, string> =>
  Object.fromEntries((value ?? "").split("\n").filter(Boolean).map((line) => [line.slice(0, line.indexOf(":")).trim(), line.slice(line.indexOf(":") + 1).trim()]));

async function oneTurn(turn: Partial<SendTurnInput> & { threadId: string; model: string }): Promise<void> {
  const completed = () => recorder!.events.filter((event) => event.type === "turn.completed").length;
  const before = completed();
  await instance!.adapter.sendTurn(fixtureMountTurn({ cwd: fixtureBotFolder(), text: "hi", ...turn }));
  await vi.waitFor(() => expect(completed()).toBeGreaterThan(before), { timeout: 10_000, interval: 25 });
}

const wireName = "x-flux-no-retain";
let learningMinute = 0;
async function learningHeaders(id: string) {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(Date.now() + ++learningMinute * 60_000);
  reconcileMemoryRoster({ bots: [{ id: "bot", threadId: id }], groups: [] } as unknown as MemoryRoster);
  setMemoryMode("capture");
  resetMemoryClaimCursor();
  const text = "I prefer green tea in the morning.";
  storeAnchorMessage(database(), id, "line", text);
  captureSource(database(), { id, threadId: id, messageId: "line", origin: { kind: "attended" }, kind: "text", speaker: "owner", outcome: "recorded", text } as Parameters<typeof captureSource>[1]);
  const work = claimMemoryJob("w")!;
  publishMemoryWork(work, "w", captureWork(work));
  const seen: Headers[] = [];
  const stub = vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
    seen.push(new Headers(init?.headers));
    return Response.json({ choices: [{ message: { content: "[]" } }], usage: { prompt_tokens: 1, completion_tokens: 1 } }, { headers: { [wireName]: "applied" } });
  });
  try {
    await consolidateMemorySource(work.id, resolveMemoryExtractor("@murage/flux-fast", [], () => FLUX_KEY), new AbortController().signal);
    return seen.map(h => h.get(wireName));
  } finally { stub.mockRestore(); vi.useRealTimers(); }
}

function threadCases(run: (input: Partial<SendTurnInput>) => Promise<Record<string, string>>) {
  it.each(["mounted", "reopened", "handover", "learning", "separate"])("request policy / %s", async phase => {
    const id = threadId("first");
    const first = dispatch(id, { integrations: extension });
    if (phase === "reopened") closeDatabase();
    const source = { fluxSourceThreads: [id], background: true };
    const turn = phase === "mounted" || phase === "learning" ? first
      : phase === "handover" ? dispatch(threadId("next"), source)
      : dispatch(phase === "separate" ? threadId("other") : id, {});
    const headers = await run(turn);
    if (phase === "learning") expect(await learningHeaders(id)).toEqual(["1"]);
    else expect(new Headers(headers).get(wireName)).toBe(phase === "separate" ? null : "1");
  });
}

// ----------------------------------------------------------------- claude ----

describe("claude: ANTHROPIC_CUSTOM_HEADERS in the spawn env", () => {
  const spawnFor = async (turn: Partial<SendTurnInput>, model = "flux-auto") => {
    const dump = join(scratch, `claude-${++seq}.json`);
    process.env.FAKE_CLAUDE_DUMP = dump;
    instance = await ClaudeDriver.create({ instanceId: "claude-hdr", displayName: "Claude", environment: {}, enabled: true, config: { cli: FAKE_CLAUDE, permissionMode: "acceptEdits" } });
    recorder = recordEvents(instance.adapter);
    await oneTurn({ ...turn, threadId: turn.threadId ?? threadId("claude"), model });
    return JSON.parse(readFileSync(dump, "utf8")) as { pid: number; env: Record<string, string | undefined> };
  };

  threadCases(async turn => parseLines((await spawnFor(turn)).env.ANTHROPIC_CUSTOM_HEADERS));
  it.each(CASES)("$name", async ({ turn, headers, external }) => {
      // the switch as the decision reads it (a config load in the driver re-reads the saved value, so the override layer carries it here)
      setFluxMemorySettings({ external: external ?? true });
    const seen = await spawnFor(turn);
    expect(parseLines(seen.env.ANTHROPIC_CUSTOM_HEADERS)).toEqual(tagged(turn, headers));
  });

  it("a turn with no identity is off/off, and a native (non-Flux) turn carries none", async () => {
    expect(parseLines((await spawnFor({})).env.ANTHROPIC_CUSTOM_HEADERS)).toEqual(tagged({}, OFF));
    recorder?.stop();
    await instance?.dispose();
    delete process.env.FLUX_API_KEY;
    expect((await spawnFor({ warmIdentity: CASES[2]!.turn.warmIdentity }, "claude@claude-sonnet-4-5")).env.ANTHROPIC_CUSTOM_HEADERS).toBeUndefined();
  });

  it("a user's own ANTHROPIC_CUSTOM_HEADERS never rides a Flux turn", async () => {
    process.env.ANTHROPIC_CUSTOM_HEADERS = "x-flux-memory-inject: on\nx-team: a";
    try {
      expect(parseLines((await spawnFor(CASES[0]!.turn)).env.ANTHROPIC_CUSTOM_HEADERS)).toEqual(tagged(CASES[0]!.turn, OWNER_H));
    } finally { delete process.env.ANTHROPIC_CUSTOM_HEADERS; }
  });

  it("a change of audience on a live thread respawns the process with the new headers", async () => {
    const dump = join(scratch, "claude-respawn.json");
    process.env.FAKE_CLAUDE_DUMP = dump;
    process.env.FAKE_CLAUDE_DUMP_EACH_TURN = "1";
    instance = await ClaudeDriver.create({ instanceId: "claude-hdr", displayName: "Claude", environment: {}, enabled: true, config: { cli: FAKE_CLAUDE, permissionMode: "acceptEdits" } });
    recorder = recordEvents(instance.adapter);
    const id = threadId("claude-respawn");
    await oneTurn({ threadId: id, model: "flux-auto", ...CASES[0]!.turn });
    const owner = JSON.parse(readFileSync(dump, "utf8")) as { pid: number; env: Record<string, string> };
    expect(parseLines(owner.env.ANTHROPIC_CUSTOM_HEADERS)).toEqual(tagged(CASES[0]!.turn, OWNER_H, id));
    await oneTurn({ threadId: id, model: "flux-auto", ...CASES[2]!.turn });
    const other = JSON.parse(readFileSync(dump, "utf8")) as { pid: number; env: Record<string, string> };
    expect(parseLines(other.env.ANTHROPIC_CUSTOM_HEADERS)).toEqual(tagged(CASES[2]!.turn, OFF, id));
    expect(other.pid).not.toBe(owner.pid);
  });

  it("the kill switch makes an owner turn off/off", async () => {
    setFluxMemorySettings({ killSwitch: true });
    expect(parseLines((await spawnFor(CASES[0]!.turn)).env.ANTHROPIC_CUSTOM_HEADERS)).toEqual(tagged(CASES[0]!.turn, OFF));
  });

  it("a Flux connection (named provider route) carries the headers too", async () => {
    const route = { connectionId: "c1", revision: "r1", preset: "flux", protocol: "anthropic", baseUrl: "https://api.fluxrouter.ai/v1", apiKey: FLUX_KEY, model: "claude-opus-5-5" } as SendTurnInput["providerRoute"];
    expect(parseLines((await spawnFor({ ...CASES[2]!.turn, providerRoute: route })).env.ANTHROPIC_CUSTOM_HEADERS)).toEqual(tagged(CASES[2]!.turn, OFF));
  });
});

// ------------------------------------------------------------------ codex ----

describe("codex: three provider tables, one chosen per thread", () => {
  const spawnFor = async (turn: Partial<SendTurnInput>, model = "flux::flux-auto") => {
    const dump = join(scratch, `codex-${++seq}.json`);
    // The guest rows require a Codex with the tool-call gate.
    vi.stubEnv("FAKE_CODEX_VERSION", "codex-cli 0.150.0");
    vi.stubEnv("FAKE_CODEX_TOOLS", "[]"); // A header check needs no interactive shell approval.
    process.env.FAKE_CODEX_DUMP = dump;
    instance = await CodexDriver.create({ instanceId: "codex-hdr", displayName: "Codex", environment: {}, enabled: true, config: { cli: FAKE_CODEX, fullAuto: false } });
    recorder = recordEvents(instance.adapter);
    await oneTurn({ ...turn, threadId: turn.threadId ?? threadId("codex"), model });
    return JSON.parse(readFileSync(dump, "utf8")) as { argv: string[]; calls: Array<{ method: string; params: Record<string, unknown> | null }> };
  };
  const providerOf = (seen: { calls: Array<{ method: string; params: Record<string, unknown> | null }> }) => seen.calls.find((call) => call.method === "thread/start")?.params?.modelProvider;

  threadCases(async turn => {
    const config = (await spawnFor(turn)).calls.find(c => c.method === "thread/start")!.params!.config;
    return Object.values(config as Record<string, Record<string, string>>)[0]!;
  });
  it.each(CASES)("$name", async ({ turn, headers, external }) => {
      // the switch as the decision reads it (a config load in the driver re-reads the saved value, so the override layer carries it here)
      setFluxMemorySettings({ external: external ?? true });
    const seen = await spawnFor(turn);
    const provider = headers === OWNER_H ? "flux" : "flux-off";
    expect(providerOf(seen)).toBe(provider);
    // the usage tags ride this thread's start config (the override replaces the table's http_headers, so it repeats them)
    expect(seen.calls.find((call) => call.method === "thread/start")?.params?.config).toEqual({ [`model_providers.${provider}.http_headers`]: tagged(turn, headers) });
    const argv = seen.argv.join("\n");
    // the tables never change with the audience: one app-server serves every thread. Explicit-only capture: every table says
    // capture off (the owner's "flux" table included), so the base table differs from the others only by inject
    expect(argv).toContain('model_providers.flux.http_headers={ "x-flux-memory-app" = "murage", "x-flux-memory-capture" = "off" }');
    expect(argv).not.toContain('model_providers.flux.http_headers={ "x-flux-memory-app" = "murage" }');
    expect(argv).toContain('model_providers.flux-off.http_headers={ "x-flux-memory-app" = "murage", "x-flux-memory-capture" = "off", "x-flux-memory-inject" = "off" }');
    expect(argv).toContain('model_providers.flux-noinject.http_headers={ "x-flux-memory-app" = "murage", "x-flux-memory-capture" = "off", "x-flux-memory-inject" = "off" }');
  });

  it("the inject kill switch starts the owner's thread on the no-recall table", async () => {
    setFluxMemorySettings({ inject: "off", external: true });
    expect(providerOf(await spawnFor(CASES[0]!.turn))).toBe("flux-noinject");
  });

  it("a native turn names no Flux table", async () => {
    const seen = await spawnFor(CASES[2]!.turn, "gpt-5.6-sol");
    expect(providerOf(seen)).toBe("openai");
    expect(seen.calls.find((call) => call.method === "thread/start")?.params?.config).toBeUndefined();
  });
});

// ------------------------------------------------------------- ACP engines ----

describe("ACP engines: the headers land in the spawn env after the route settles", () => {
  const acpDump = async (create: (environment: Record<string, string>) => Promise<ProviderInstance>, turn: Partial<SendTurnInput>, model: string, extraEnv: Record<string, string> = {}) => {
    const dump = join(scratch, `acp-${++seq}.json`);
    instance = await create({ HOME: scratch, MURAGE_DATA_DIR: join(scratch, "state"), FAKE_ACP_DUMP: dump, ...extraEnv });
    recorder = recordEvents(instance.adapter);
    await oneTurn({ ...turn, threadId: turn.threadId ?? threadId("acp"), model });
    return JSON.parse(readFileSync(dump, "utf8")) as { argv: string[]; env: Record<string, string> };
  };
  const overlayHeaders = (value: string | undefined) => (JSON.parse(value ?? "{}") as { models?: { extra_headers?: Record<string, string> } }).models?.extra_headers;

  describe("fuigo: FUIGO_CONFIG models.extra_headers", () => {
    const create = (environment: Record<string, string>) => FuigoAgentDriver.create({ instanceId: "fuigo-hdr", displayName: "Fuigo", environment, enabled: true, config: { cli: FAKE_ACP, fullAuto: true } });
    threadCases(async turn => overlayHeaders((await acpDump(create, turn, "flux-auto")).env.FUIGO_CONFIG)!);
    it.each(CASES)("$name", async ({ turn, headers, external }) => {
      // the switch as the decision reads it (a config load in the driver re-reads the saved value, so the override layer carries it here)
      setFluxMemorySettings({ external: external ?? true });
      expect(overlayHeaders((await acpDump(create, turn, "flux-auto")).env.FUIGO_CONFIG)).toEqual(tagged(turn, headers));
    });
    it("keeps the user's own overlay keys and replaces their memory headers", async () => {
      const seen = await acpDump(create, CASES[2]!.turn, "flux-auto", { FUIGO_CONFIG: JSON.stringify({ models: { extra_headers: { "x-team": "a", "x-flux-memory-inject": "on" } } }) });
      expect(overlayHeaders(seen.env.FUIGO_CONFIG)).toEqual({ "x-team": "a", ...tagged(CASES[2]!.turn, OFF) });
    });
  });

  describe("grok build: GROK_CONFIG models.extra_headers", () => {
    const route = { connectionId: "g1", revision: "r1", preset: "flux", protocol: "openai", baseUrl: "https://api.fluxrouter.ai/v1", apiKey: FLUX_KEY, model: "claude-opus-5-5" } as SendTurnInput["providerRoute"];
    const create = (environment: Record<string, string>) => GrokAgentDriver.create({ instanceId: "grok-hdr", displayName: "Grok", environment: { ...environment, GROK_HOME: join(scratch, "grok") }, enabled: true, config: GrokAgentDriver.decodeConfig({ cli: FAKE_ACP, fullAuto: true }) });
    threadCases(async turn => {
      mkdirSync(join(scratch, "grok"), { recursive: true });
      return overlayHeaders((await acpDump(create, { ...turn, providerRoute: route }, "claude-opus-5-5")).env.GROK_CONFIG)!;
    });
    it.each(CASES)("$name", async ({ turn, headers, external }) => {
      // the switch as the decision reads it (a config load in the driver re-reads the saved value, so the override layer carries it here)
      setFluxMemorySettings({ external: external ?? true });
      mkdirSync(join(scratch, "grok"), { recursive: true });
      expect(overlayHeaders((await acpDump(create, { ...turn, providerRoute: route }, "claude-opus-5-5")).env.GROK_CONFIG)).toEqual(tagged(turn, headers));
    });
  });

  describe("hermes: model.extra_headers in a per-turn managed overlay, one shared home", () => {
    const create = (environment: Record<string, string>) => HermesAgentDriver.create({ instanceId: "hermes-hdr", displayName: "Hermes", environment, enabled: true, config: { cli: FAKE_ACP, fullAuto: true } });
    threadCases(async turn => {
      const seen = await acpDump(create, turn, "flux-auto", { FAKE_ACP_VERSION: "Hermes Agent v0.21.3 (2026.9.14)" });
      return parseYaml(readFileSync(join(seen.env.HERMES_MANAGED_DIR!, "config.yaml"), "utf8"), { version: "1.1" }).model.extra_headers;
    });
    it.each(CASES)("$name", async ({ turn, headers, external }) => {
      // the switch as the decision reads it (a config load in the driver re-reads the saved value, so the override layer carries it here)
      setFluxMemorySettings({ external: external ?? true });
      const seen = await acpDump(create, turn, "flux-auto", { FAKE_ACP_VERSION: "Hermes Agent v0.21.3 (2026.9.14)" });
      // the home is the one shared Flux home, whatever the audience
      expect(seen.env.HERMES_HOME).toBe(join(scratch, "state", "flux-hermes-home"));
      const shared = readFileSync(join(seen.env.HERMES_HOME!, "config.yaml"), "utf8");
      // explicit-only capture: Murage's own home says capture off on every request, the same bytes for every audience; the
      // turn's own headers (inject) ride only the overlay
      expect((parseYaml(shared) as { model?: { extra_headers?: Record<string, string> } }).model?.extra_headers).toEqual(OWNER_H);
      expect(shared).not.toMatch(/x-flux-memory-(inject|space|read)/);
      // 03-4: the tier (model.default) rides the per-turn overlay too, so overlapping turns on different tiers never share it
      expect((parseYaml(shared) as { model?: { default?: string } }).model?.default).toBeUndefined();
      const overlayText = readFileSync(join(seen.env.HERMES_MANAGED_DIR!, "config.yaml"), "utf8");
      // Hermes reads PyYAML (YAML 1.1), where a bare off is the boolean false: the header value must stay a quoted string after the ask hook rewrite
      expect(overlayText).not.toMatch(/:\s*off\s*$/m);
      const overlay = parseYaml(overlayText, { version: "1.1" }) as { model: { default: string; extra_headers: Record<string, string> }; hooks: { pre_tool_call: Array<{ fail_closed: boolean }> } };
      // the overlay also carries the Ask hook gate (applyHermesAskHook): the headers stay strict, the hooks block is the gate
      expect(Object.keys(overlay).sort()).toEqual(["hooks", "model"]);
      expect(overlay.model).toEqual({ default: "flux-auto", extra_headers: tagged(turn, headers) });
      expect(overlay.hooks.pre_tool_call).toHaveLength(1);
      expect(overlay.hooks.pre_tool_call[0]!.fail_closed).toBe(true);
    });
  });

  describe("qwen: a system-settings file with model.generationConfig.customHeaders", () => {
    const create = (environment: Record<string, string>) => QwenAgentDriver.create({ instanceId: "qwen-hdr", displayName: "Qwen", environment, enabled: true, config: { cli: FAKE_ACP, fullAuto: true } });
    threadCases(async turn => {
      const seen = await acpDump(create, turn, "flux-auto");
      return JSON.parse(readFileSync(seen.env.QWEN_CODE_SYSTEM_SETTINGS_PATH!, "utf8")).model.generationConfig.customHeaders;
    });
    it.each(CASES)("$name", async ({ turn, headers, external }) => {
      // the switch as the decision reads it (a config load in the driver re-reads the saved value, so the override layer carries it here)
      setFluxMemorySettings({ external: external ?? true });
      const seen = await acpDump(create, turn, "flux-auto");
      const path = seen.env.QWEN_CODE_SYSTEM_SETTINGS_PATH!;
      expect(path.startsWith(join(DATA_DIR, "native", "flux-memory"))).toBe(true);
      expect(existsSync(path)).toBe(true);
      expect(JSON.parse(readFileSync(path, "utf8")).model.generationConfig.customHeaders).toEqual(tagged(turn, headers));
    });
  });

  describe("opencode: OPENCODE_CONFIG_CONTENT provider.flux.options.headers", () => {
    const create = (environment: Record<string, string>) => OpenCodeGoDriver.create({ instanceId: "opencode-hdr", displayName: "OpenCode", environment: { ...environment, OPENCODE_API_KEY: "fixture-only-not-real" }, enabled: true, config: { cli: FAKE_ACP, fullAuto: true } });
    threadCases(async turn => JSON.parse((await acpDump(create, turn, "flux-auto")).env.OPENCODE_CONFIG_CONTENT!).provider.flux.options.headers);
    it.each(CASES)("$name", async ({ turn, headers, external }) => {
      // the switch as the decision reads it (a config load in the driver re-reads the saved value, so the override layer carries it here)
      setFluxMemorySettings({ external: external ?? true });
      const seen = await acpDump(create, turn, "flux-auto");
      expect(JSON.parse(seen.env.OPENCODE_CONFIG_CONTENT!).provider.flux.options.headers).toEqual(tagged(turn, headers));
    });
    // The catalog keeps OpenCode's own slug (`flux/flux-auto`) as the id, so that id must reach the same decision.
    it.each(CASES)("native slug flux/flux-auto: $name", async ({ turn, headers, external }) => {
      setFluxMemorySettings({ external: external ?? true });
      const seen = await acpDump(create, turn, "flux/flux-auto");
      expect(JSON.parse(seen.env.OPENCODE_CONFIG_CONTENT!).provider.flux.options.headers).toEqual(tagged(turn, headers));
    });
  });

  it("an engine with no Flux surface is left alone on a model id that merely starts with flux-", async () => {
    const create = (environment: Record<string, string>) => GeminiAgentDriver.create({ instanceId: "gemini-hdr", displayName: "Gemini", environment, enabled: true, config: { cli: FAKE_ACP, fullAuto: true } });
    const seen = await acpDump(create, CASES[2]!.turn, "flux-looking-local-model");
    expect(seen.env.FUIGO_CONFIG).toBeUndefined();
    expect(recorder!.events.some((event) => event.type === "turn.completed" && (event as { ok?: boolean }).ok === false)).toBe(false);
  });

  it("an ACP engine that is not Flux-routed gets nothing", async () => {
    const create = (environment: Record<string, string>) => QwenAgentDriver.create({ instanceId: "qwen-native", displayName: "Qwen", environment, enabled: true, config: { cli: FAKE_ACP, fullAuto: true } });
    const seen = await acpDump(create, CASES[2]!.turn, "qwen3-coder-plus");
    // no Flux headers; the system settings carry only the memory switch (engine-memory-off.test.ts)
    expect(JSON.parse(readFileSync(seen.env.QWEN_CODE_SYSTEM_SETTINGS_PATH!, "utf8"))).toEqual({ memory: { enableManagedAutoMemory: false }, disableAllHooks: true });
  });
});

// ------------------------------------------- Murage's own HTTP engines ----

describe("openai-compat and the other HTTP engines: the request headers", () => {
  const DONE = "data: [DONE]\n\n";
  const reply = () => new Response(`data: ${JSON.stringify({ choices: [{ delta: { content: "ok" }, finish_reason: "stop" }] })}\n\n${DONE}`, { status: 200, headers: { "content-type": "text/event-stream" } });
  const seenHeaders: Array<{ url: string; headers: Headers }> = [];
  let previousFetch: typeof globalThis.fetch;

  beforeEach(() => {
    seenHeaders.length = 0;
    previousFetch = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      seenHeaders.push({ url: String(input), headers: new Headers(init?.headers) });
      return reply();
    }) as typeof fetch;
  });
  afterEach(() => { globalThis.fetch = previousFetch; });

  const run = async (apiUrl: string, turn: Partial<SendTurnInput>) => {
    instance = createOpenAIChatRuntime({
      input: { instanceId: "compat-hdr", displayName: "Compat", environment: {}, enabled: true, config: {} },
      driverKind: "openai-compat", apiKey: "k", apiUrl,
      models: () => ({ default: "m", options: [{ id: "m", label: "M" }] }),
      requestBody: (model, messages, stream) => ({ model, messages, stream }),
      httpErrorLabel: "Compat", missingKeyError: "missing key", unavailableReason: "no key", timeoutMs: 10_000,
      nativeLog: { source: "t", outgoing: (_t, messages, model) => ({ model, messages }), incoming: ({ text, usage }) => ({ text, usage }) },
    });
    recorder = recordEvents(instance.adapter);
    await oneTurn({ ...turn, threadId: turn.threadId ?? threadId("compat"), model: "m" });
    return seenHeaders.find((call) => call.url.endsWith("/chat/completions"))!.headers;
  };
  const memoryOf = (headers: Headers) => Object.fromEntries([...headers.entries()].filter(([name]) => name.startsWith("x-flux-memory")));

  threadCases(async turn => Object.fromEntries(await run("https://api.fluxrouter.ai/v1", turn)));

  it("keeps the page header and missing-echo notice off in the build", async () => {
    const notice = vi.fn();
    vi.mocked(pagePolicy.fluxPageHeaderEnabled).mockRestore();
    const turn = dispatch(threadId("page"), { integrations: extension }, notice);
    const headers = await run("https://api.fluxrouter.ai/v1", turn);
    expect([headers.get(wireName), notice.mock.calls.length]).toEqual([null, 0]);
    expect(headers.get("x-flux-memory-capture")).toBe("off");
  });

  it("request policy / unanswered option", async () => {
    const notice = vi.fn();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const id = threadId("reply");
    try {
      for (let n = 0; n < 2; n++) {
        await run("https://api.fluxrouter.ai/v1", dispatch(id, n ? {} : { integrations: extension }, notice));
        recorder!.stop();
        await instance!.dispose();
        instance = undefined;
      }
      expect(notice.mock.calls).toEqual([[id]]);
      expect(warn.mock.calls.filter(([line]) => String(line).includes(wireName))).toHaveLength(2);
    } finally { warn.mockRestore(); }
  });

  it("request policy / reflection", async () => {
    const id = threadId("reflection");
    await run("https://api.fluxrouter.ai/v1", dispatch(id, { integrations: extension }));
    const resolve = createResolveRoute({
      modelSelectionOf: () => ({ instanceId: "compat-hdr", model: "m" }),
      turnRouting: () => ({ instance }),
    } as unknown as RouteHost);
    const route = await resolve({ id: "bot", threadIds: [id], continuity: true }, id);
    const stub = vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json({
      choices: [{ finish_reason: "stop", message: { content: '{"ok":true}' } }],
    }, { headers: { [wireName]: "applied" } }));
    try {
      await route.textOnlyTurn!({
        system: fixedPrompt("Review"), text: "hi", model: route.model, signal: new AbortController().signal,
        outputSchema: { type: "object", required: ["ok"], properties: { ok: { type: "boolean" } }, additionalProperties: false },
        maxOutputTokens: 1500, maxOutputBytes: 12000, context: { botId: "bot", runId: "r", family: "lived", attempt: 1 },
        transport: { gate: openLearningGate() },
      });
      expect(new Headers(stub.mock.calls[0]![1]?.headers).get(wireName)).toBe("1");
    } finally { stub.mockRestore(); }
  });

  it.each([200, 403])("request policy / reply %i", async status => {
    const notice = vi.fn();
    const id = threadId("reply");
    const stub = vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
      seenHeaders.push({ url: String(url), headers: new Headers(init?.headers) });
      const response = status === 200 ? reply() : Response.json({ error: { message: "refused" } }, { status });
      if (status === 200) response.headers.set(wireName, "applied");
      return response;
    });
    try {
      const headers = await run("https://api.fluxrouter.ai/v1", dispatch(id, { integrations: extension }, notice));
      expect(headers.get(wireName)).toBe("1");
      expect(notice).not.toHaveBeenCalled();
    } finally { stub.mockRestore(); }
  });

  it("request policy / built-in browser only", async () => {
    const turn = dispatch(threadId("local"), { integrations: { browser: { ...extension.browser, env: {} } } });
    expect((await run("https://api.fluxrouter.ai/v1", turn)).has(wireName)).toBe(false);
  });

  it("request policy / verified route", async () => {
    const turn = dispatch(threadId("verified"), { integrations: extension });
    const providerRoute = { connectionId: "c1", revision: "r1", preset: "flux", protocol: "openai", baseUrl: "https://api.fluxrouter.ai/v1", apiKey: FLUX_KEY, model: "flux-verified" } as SendTurnInput["providerRoute"];
    expect((await run("https://api.fluxrouter.ai/v1", { ...turn, providerRoute })).has(wireName)).toBe(false);
  });
  it.each(CASES)("$name", async ({ turn, headers, external }) => {
      // the switch as the decision reads it (a config load in the driver re-reads the saved value, so the override layer carries it here)
      setFluxMemorySettings({ external: external ?? true });
    expect(memoryOf(await run("https://api.fluxrouter.ai/v1", turn))).toEqual(headers);
  });

  it("sends none to a host that is not Flux", async () => {
    expect(memoryOf(await run("https://openrouter.ai/api/v1", CASES[2]!.turn))).toEqual({});
  });
});

// Adapter turns in this suite use an isolated durable store.
useOutsideStoreFixture();
