import { c11FixtureIntegrations } from "../../testing/c11-mount-fixture.ts";
import { EngineSignInResume } from "../../engine-signin-resume.ts";
import { bindFixtureAdapter, fixtureEngineFence } from "../../testing/mcp-admission-fixture.ts";
import { fencedTurnInput } from "../engine-input.ts";
import { buildPrompt, promptPart, noneRef } from "../../memory/prompt-parts.ts";
import { releaseTransaction } from "../../memory/release-transaction.ts";
import { fixtureAcpConfiguration } from "../../testing/acp-mount-configuration.ts";
import { fileURLToPath as fixtureFilePath } from "node:url";
const IDLE_MCP = fixtureFilePath(new URL("../../testing/fake-idle-mcp.mjs", import.meta.url));
import { fixtureBotFolder } from "../../testing/bot-folder-fixture.ts";
// ACP driver contract tests, run against the scripted fake ACP CLI in
// server/testing/fake-acp-cli.ts. Covers the shared acp/core.ts runtime via
// its two harness shims (grok = fail-closed auth, gemini = lenient auth):
// normalize the ACP handshake into canonical events, keep argv/env hygiene,
// broker permission asks, and settle interrupts/crashes cleanly.
//
// The fake CLI is a shebang script Windows cannot exec directly —
// resolveCliSpawn turns it into `node <script>`, so these run everywhere.
import { withLegacyNames } from "../../../shared/connected-app-names.ts";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { stripVTControlCharacters } from "node:util";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";

import { ensureDirs, NATIVE_DIR } from "../../config.ts";
import { setFluxMemorySettings } from "../../flux-memory-headers.ts";
import { scanFolderTrustSources } from "../../folder-trust.ts";
import type { ProviderTurnRoute } from "../../provider-routing.ts";
import type { ProviderInstance, SendTurnInput } from "../../contracts.ts";
import { recordAdmittedEvents as recordEvents, type EventRecorder } from "../../testing/admitted-events.ts";
import { fixtureCredentialFingerprint } from "../../testing/fixture-dump.ts";
import { fixtureFileReceipt } from "../../testing/fixture-file-receipt.ts";
import { buildRemoteMount } from "../../custom-mcp-mounts.ts";
import { acpErrorDiagnostic, acpFailedPromptLine, acpIsFluxRefusal, acpEngineErrorText, acpEngineExitStderrText, acpEngineStderrCapture, acpPromptIdleTimeoutMs, acpRpcErrorDetails, acpRpcErrorMessage, createAcpDriver, LOCATORS, skipSubscriptionAuthForLocalInject, splitAcpCacheReads, type AcpSupport } from "./core.ts";
import { redactSecretsInText } from "../../redact.ts";
import type { Decision } from "../../../shared/flux-busyloop.ts";
import { FLUX_REFUSAL_CODES, type FluxRefusalCode } from "../../flux-refusal.ts";
import { gatewayBusy, gatewayBusyLine } from "../../limit-continuation.ts";
import { redactSecretsInText as redactSecretsInTextShipped } from "../../testing/redact-release-0.1.53.ts";
import { ERROR_MESSAGE_MAX, ENGINE_ERROR_CATEGORIES } from "../../../shared/provider-error.ts";
import { GrokAgentDriver } from "./grok.ts";
import { FuigoAgentDriver, fuigoAcpSupport } from "./fuigo.ts";
import { GeminiAgentDriver } from "./gemini.ts";
import { KimiAgentDriver, KIMI_LOGIN_NOTE, kimiSignedIn } from "./kimi.ts";
import { DroidAgentDriver } from "./droid.ts";
import { CursorAgentDriver } from "./cursor.ts";
import { removeTempDir } from "../../testing/cleanup.ts";
import { holdWindowsStop } from "../../testing/hold-windows-stop.ts";
import { QUESTION_TIMEOUT_MS } from "../../../shared/questions.ts";
import { resolveCall, type GrantCall } from "../../../shared/app-action-grant.ts";
import { isMountRecord } from "../../../shared/mount-identity.ts";
import { autoVerdict } from "../../auto-approve.ts";
import { execChecks, resetExecChecks as resetProbeChecks, withExecCheckSpy } from "../../testing/exec-check-spy.ts";
import { approveStartupWrite } from "../../testing/startup-write.ts";
import { engineJob } from "../../procs.ts";
import * as procs from "../../procs.ts";

// Setup imports can retain procs before a node:child_process module mock.
// Observe the actual probe entry, still delegating to its real pinned shell.
function resetExecChecks(): void {
  resetProbeChecks();
  const probe = procs.execCli;
  const spy = vi.spyOn(procs, "execCli").mockImplementation(withExecCheckSpy({ execFile: probe }).execFile);
  onTestFinished(() => spy.mockRestore());
}

const FAKE_CLI = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "testing", "fake-acp-cli.ts");

/** Signal 0 probes existence without touching the process. */
const processAlive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
};

/** A harness that exists only in tests: it exercises the opt-in session-config
 *  model hook so PR 1 can prove the core capability without shipping a visible
 *  engine. Real harnesses live in their own file. */
const SELECT_MODEL_SUPPORT: AcpSupport = {
  driverKind: "selectModelTest",
  fluxReach: () => "elsewhere" as const, // U05: a fixture engine that never reaches Flux
  displayName: "Select Model Test",
  models: { default: "m-one", options: [{ id: "m-one", label: "One" }, { id: "m-two", label: "Two" }] },
  defaultCli: "fake-select-model",
  nativeSource: "test.acp",
  loginNote: "never reached",
  selectModel: { configId: "model" },
  spawnArgs: () => [],
  pickAuthMethod: () => null,
  authFailure: "continue",
  isAuthenticated: () => true,
};
const SelectModelDriver = createAcpDriver(SELECT_MODEL_SUPPORT);
const FuigoDiagnosticDriver = createAcpDriver({ ...SELECT_MODEL_SUPPORT, nativeSource: "fuigo.acp", selectModel: undefined });

/** Proves transformEnv can vary with the instance config, which is how the
 *  opencode driver picks its permission policy from `fullAuto`. */
const EnvPolicyDriver = createAcpDriver({
  ...SELECT_MODEL_SUPPORT,
  driverKind: "envPolicyTest",
  fluxReach: () => "elsewhere" as const, // U05: a fixture engine that never reaches Flux
  selectModel: undefined,
  transformEnv: (env, config) => {
    env.TEST_POLICY = config.fullAuto ? "auto" : "ask";
  },
});

/** Proves snapshot() awaits an async isAuthenticated, which is how the
 *  opencode driver answers from a discovered catalog. */
const AsyncAuthDriver = createAcpDriver({
  ...SELECT_MODEL_SUPPORT,
  driverKind: "asyncAuthTest",
  fluxReach: () => "elsewhere" as const, // U05: a fixture engine that never reaches Flux
  selectModel: undefined,
  isAuthenticated: async () => true,
});

const ClassifiedErrorDriver = createAcpDriver({
  ...SELECT_MODEL_SUPPORT,
  driverKind: "classifiedErrorTest",
  fluxReach: () => "elsewhere" as const, // U05: a fixture engine that never reaches Flux
  selectModel: undefined,
  classifyError: (error) =>
    error && typeof error === "object" && (error as { code?: unknown }).code === -32000
      ? "invalid_credentials"
      : undefined,
});

describe("skipSubscriptionAuthForLocalInject", () => {
  it("is true only for a host:: inject id", () => {
    expect(skipSubscriptionAuthForLocalInject("omlx::MiniMax-M3-4bit")).toBe(true);
    expect(skipSubscriptionAuthForLocalInject("unsloth::orcarouter/Qwen3.8-27B-Uncensored-GGUF")).toBe(true);
    expect(skipSubscriptionAuthForLocalInject("grok-4.6")).toBe(false);
    expect(skipSubscriptionAuthForLocalInject(undefined)).toBe(false);
  });
});

describe("ACP decodeConfig", () => {
  it("resolves a dynamic model catalog when a support provides one", async () => {
    const support: AcpSupport = {
      driverKind: "dynamic-test",
      fluxReach: () => "elsewhere" as const, // U05: a fixture engine that never reaches Flux
      displayName: "Dynamic Test",
      models: { default: "fallback", options: [{ id: "fallback", label: "Fallback" }] },
      defaultCli: FAKE_CLI,
      nativeSource: "dynamic-test.acp",
      loginNote: "not authenticated",
      spawnArgs: () => [],
      pickAuthMethod: () => null,
      authFailure: "continue",
      isAuthenticated: () => true,
      resolveModels: async () => ({
        default: "dynamic-model",
        options: [{ id: "dynamic-model", label: "Dynamic model" }],
      }),
    };
    const driver = createAcpDriver(support);
    const instance = await driver.create({
      instanceId: "dynamic-test",
      displayName: "Dynamic Test",
      environment: {},
      enabled: true,
      config: driver.defaultConfig(),
    });
    expect(instance.models).toEqual({
      default: "dynamic-model",
      options: [{ id: "dynamic-model", label: "Dynamic model" }, { id: "fallback", label: "Fallback" }],
    });
    await instance.dispose();
  });
  it("grok defaults to the grok binary", () => {
    expect(GrokAgentDriver.decodeConfig({})).toEqual({ cli: "grok", fullAuto: false, workspace: undefined });
  });
  it("gemini defaults to the gemini binary", () => {
    expect(GeminiAgentDriver.decodeConfig(undefined)).toEqual({ cli: "gemini", fullAuto: false, workspace: undefined });
  });
  it("kimi defaults to the kimi binary and declares cross-platform setup", () => {
    expect(KimiAgentDriver.decodeConfig(undefined)).toEqual({ cli: "kimi", fullAuto: false, workspace: undefined });
    expect(KimiAgentDriver.install?.command).toMatchObject({
      darwin: expect.stringContaining("install.sh"),
      linux: expect.stringContaining("install.sh"),
      win32: expect.stringContaining("install.ps1"),
    });
    expect(KimiAgentDriver.install?.signInCommand).toBe("kimi login --region global");
    for (const cmd of ["Outside mainland China: kimi login --region global", "Mainland China: kimi login --region mainland-cn"]) {
      expect(KIMI_LOGIN_NOTE).toContain(cmd);
    }
    expect(KIMI_LOGIN_NOTE).not.toContain("—");
  });
  it("droid defaults to the droid binary and declares cross-platform setup", () => {
    expect(DroidAgentDriver.decodeConfig(undefined)).toEqual({ cli: "droid", fullAuto: false, workspace: undefined });
    expect(DroidAgentDriver.install?.command).toMatchObject({
      darwin: expect.stringContaining("factory.ai/cli"),
      linux: expect.stringContaining("factory.ai/cli"),
      win32: expect.stringContaining("factory.ai/cli"),
    });
    expect(DroidAgentDriver.install?.signInCommand).toBe("droid");
  });
  it("cursor defaults to its unambiguous binary and declares cross-platform setup", () => {
    expect(CursorAgentDriver.decodeConfig(undefined)).toEqual({
      cli: "cursor-agent",
      fullAuto: false,
      workspace: undefined,
    });
    expect(CursorAgentDriver.install?.command).toMatchObject({
      darwin: expect.stringContaining("cursor.com/install"),
      linux: expect.stringContaining("cursor.com/install"),
      win32: expect.stringContaining("cursor.com/install"),
    });
    expect(CursorAgentDriver.install?.signInCommand).toBe("cursor-agent login");
  });
  it("fullAuto only when explicitly true", () => {
    expect(GrokAgentDriver.decodeConfig({ fullAuto: "yes" }).fullAuto).toBe(false);
    expect(GrokAgentDriver.decodeConfig({ fullAuto: true }).fullAuto).toBe(true);
  });

  it("does not advertise or accept local CUA in full-auto mode", async () => {
    const fullAuto = await GrokAgentDriver.create({
      instanceId: "grok-full-auto",
      displayName: "Grok Full Auto",
      environment: {},
      enabled: true,
      config: { cli: FAKE_CLI, fullAuto: true },
    });
    expect(fullAuto.adapter.capabilities.localComputerMcp).toBe(false);
    bindFixtureAdapter(fullAuto.adapter);
    await expect(
      fullAuto.adapter.sendTurn({ cwd: fixtureBotFolder(),
        threadId: "t-full-auto-local",
        text: "click",
        integrations: {
          localComputer: {
            command: process.execPath,
            args: [IDLE_MCP, "mcp"],
            env: {},
            platform: "linux",
            scope: "local-computer",
          },
        },
      }),
    ).rejects.toThrow(/interactive provider approvals/);
    await fullAuto.dispose();
  });
});

describe("ACP turns (fake CLI)", () => {
  let instance: ProviderInstance;
  let recorder: EventRecorder;
  let scratch: string;

  const create = async (driver = GrokAgentDriver, mode?: string) => {
    if (mode) process.env.FAKE_ACP_MODE = mode;
    instance = await driver.create({
      instanceId: "acp-test",
      displayName: "ACP Test",
      environment: {},
      enabled: true,
      config: { cli: FAKE_CLI, fullAuto: false },
    });
    recorder = recordEvents(instance.adapter);
  };

  beforeEach(() => {
    ensureDirs();
    chmodSync(FAKE_CLI, 0o755);
    scratch = mkdtempSync(join(tmpdir(), "murage-acp-test-"));
  });

  afterEach(async () => {
    delete process.env.FAKE_ACP_MODE;
    delete process.env.FAKE_ACP_AUTH_METHODS;
    delete process.env.FAKE_ACP_DUMP;
    delete process.env.FAKE_ACP_PID_FILE;
    delete process.env.FAKE_ACP_TERM;
    delete process.env.FAKE_ACP_TERM_MS;
    delete process.env.FAKE_ACP_EXIT_GATE;
    delete process.env.FAKE_ACP_SESSION_NEW_REFUSE_GATE;
    delete process.env.FAKE_ACP_RPC_DUMP;
    delete process.env.MURAGE_PROVIDER_CLOSE_MS;
    delete process.env.XAI_API_KEY;
    delete process.env.OPENCODE_API_KEY;
    delete process.env.CURSOR_API_KEY;
    delete process.env.CURSOR_AUTH_TOKEN;
    delete process.env.BOX_TOKEN;
    delete process.env.MURAGE_TTS_KEY;
    delete process.env.FAKE_ACP_MODELS;
    delete process.env.FAKE_ACP_MODEL_STICKS;
    delete process.env.FAKE_ACP_USAGE_ROOT;
    delete process.env.FAKE_ACP_LOAD_NULL;
    delete process.env.FAKE_ACP_LOAD_ERROR;
    delete process.env.FAKE_ACP_RPC_DUMP;
    delete process.env.FAKE_ACP_PROMPT_DUMP;
    delete process.env.FAKE_ACP_COMMANDS;
    delete process.env.FAKE_ACP_PERMISSION_TOOLCALL;
    delete process.env.FAKE_ACP_PERMISSION_COMMAND;
    delete process.env.MURAGE_ACP_PROMPT_IDLE_MS;
    recorder?.stop();
    await instance?.dispose();
    await removeTempDir(scratch);
  });

  // cause22 (MAIN-RULING cause22-no-transport-caps): the fixture writes a 100 KiB stderr line first (over the old 64 KiB notice-line
  // bound, which closed the notice reader) and four notices (the old count bound showed three). Every notice is shown.
  it("forwards every redacted Fuigo stderr notice while the engine is live, after a stderr line over the old 64 KiB bound and past the old three-notice bound", async () => {
    await create(FuigoDiagnosticDriver, "fuigo-live-notices");
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-live-notices", text: "hello" });
    await recorder.until((e) => e.type === "content.delta" && e.delta === "notices written");
    await recorder.until((e) => e.type === "item.started" && e.title === "Fuigo: fourth shown", 5_000).catch(() => undefined);
    const notices = recorder.events.filter((e) => e.type === "item.started");
    expect(notices.map((e) => String(e.title).slice(0, 12)), "all four notices are shown, in order").toEqual(["Fuigo: found", "Fuigo: the f", "Fuigo: xxxxx", "Fuigo: fourt"]);
    expect(notices[0]).toMatchObject({ title: "Fuigo: found memory from an older version at /home/u/.fuigo/memory/old. It belongs to another repository. Memory for this repository now lives at /home/u/.fuigo/memory/new. Nothing was deleted." });
    expect(JSON.stringify(notices)).not.toContain("lowercase log line");
    expect(JSON.stringify(notices)).not.toContain("fixture-secret-canary");
    expect(notices[2]).toMatchObject({ title: "Fuigo: " + "x".repeat(1193) });
    for (const notice of notices) expect(recorder.events).toContainEqual(expect.objectContaining({
      type: "item.completed", itemId: notice.itemId, ok: true,
    }));
    expect(recorder.events.some((e) => e.type === "turn.completed")).toBe(false);
  });

  it("does not forward live stderr notices from other ACP engines", async () => {
    await create(GrokAgentDriver, "fuigo-live-notices");
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-other-notices", text: "hello" });
    await recorder.until((e) => e.type === "content.delta" && e.delta === "notices written");
    expect(recorder.events.filter((e) => e.type === "item.started")).toEqual([]);
  });

  // Grok Build sends available_commands_update right after session/new; the
  // prompt gate used to drop it with every other pre-prompt update.
  it("reports Grok Build's own commands, and sends a command turn bare", async () => {
    process.env.FAKE_ACP_COMMANDS = JSON.stringify([
      { name: "compact", description: "Compact the conversation" },
      { name: "login", description: "Sign in" },
      { name: "web", description: "Search the web", input: { hint: "query" } },
    ]);
    const promptDump = join(scratch, "command-prompt.json");
    process.env.FAKE_ACP_PROMPT_DUMP = promptDump;
    await create();
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-commands", text: "/web cats", system: "You are Moss.", engineCommand: { name: "web", args: "cats" } });
    expect(await recorder.until((e) => e.type === "turn.completed")).toMatchObject({ ok: true });
    expect(await recorder.until((e) => e.type === "engine.commands")).toMatchObject({
      provider: "grokAgent",
      commands: [{ name: "compact", description: "Compact the conversation" }, { name: "web", description: "Search the web", hint: "query" }],
    });
    expect(JSON.parse(readFileSync(promptDump, "utf8"))[0]).toEqual({ type: "text", text: "/web cats" });
  });

  // Every ACP engine shares the capture and the bare command turn. OpenCode
  // 1.15.11 advertises its command.list after session/new (with a hint-less
  // `{name, description}` shape) and runs a prompt whose text starts with "/";
  // its persona prefix (buildPromptText) must not reach a command turn.
  it.each([
    ["OpenCode", async () => (await import("./opencode-go.ts")).createOpenCodeDriver(async () => ({
      default: "opencode/x-preview-f-free", options: [{ id: "opencode/x-preview-f-free", label: "x" }],
    }))],
    ["Gemini", async () => GeminiAgentDriver],
  ])("%s reports its own commands and gets a command turn bare", async (name, load) => {
    process.env.FAKE_ACP_COMMANDS = JSON.stringify([
      { name: "init", description: "create/update AGENTS.md" },
      { name: "compact", description: "compact the session" },
    ]);
    const promptDump = join(scratch, "command-prompt.json");
    process.env.FAKE_ACP_PROMPT_DUMP = promptDump;
    if (name === "OpenCode") {
      // a synthetic key passes OpenCode's pre-spawn sign-in gate; the fake
      // accepts the model slug the turn selects
      process.env.OPENCODE_API_KEY = "opencode-fixture";
      process.env.FAKE_ACP_MODELS = "opencode/x-preview-f-free";
    }
    const driver = await load();
    await create(driver as typeof GrokAgentDriver);
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(),
      threadId: "t-commands-each", text: "/init", system: "You are Moss.", engineCommand: { name: "init", args: "" },
      ...(name === "OpenCode" ? { model: "opencode/x-preview-f-free" } : {}),
    });
    await recorder.until((e) => e.type === "turn.completed");
    expect(recorder.events.filter((e) => e.type === "runtime.error")).toEqual([]);
    expect(await recorder.until((e) => e.type === "engine.commands")).toMatchObject({
      commands: [{ name: "init", description: "create/update AGENTS.md" }, { name: "compact", description: "compact the session" }],
    });
    expect(JSON.parse(readFileSync(promptDump, "utf8"))[0]).toEqual({ type: "text", text: "/init" });
  });

  it.each([["grokAgent without a provider binding", () => GrokAgentDriver], ["another ACP driver", () => SelectModelDriver]] as const)(
    "memory r3: %s runs the submission fence before session/prompt and, refused after the id came back, writes nothing", async (_name, driver) => {
    const rpcFile = join(scratch, "fence.json");
    process.env.FAKE_ACP_RPC_DUMP = rpcFile;
    await create(driver());
    let calls = 0;
    // sendTurn hands the id back while setup continues; the revoke lands in that window
    const { turnId } = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-fence", text: "hi", beforeSubmit: () => { calls++; throw new Error("MEMORY_CONTEXT_REVOKED"); } });
    expect(await recorder.until((e) => e.type === "turn.completed" && e.turnId === turnId)).toMatchObject({ ok: false, stopReason: "submission_refused" });
    expect(recorder.events.some((e) => e.type === "runtime.error" && e.turnId === turnId)).toBe(false);
    expect(calls).toBe(1);
    expect(JSON.parse(readFileSync(rpcFile, "utf8")) as string[]).not.toContain("session/prompt");
    // a passing fence lets the next turn through, once per write
    let passes = 0;
    const next = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-fence", text: "hi", beforeSubmit: () => { passes++; } });
    expect(await recorder.until((e) => e.type === "turn.completed" && e.turnId === next.turnId)).toMatchObject({ ok: true });
    expect(passes).toBe(1);
    expect(JSON.parse(readFileSync(rpcFile, "utf8")) as string[]).toContain("session/prompt");
  });

  it.each([["grokAgent without a provider binding", () => GrokAgentDriver], ["another ACP driver", () => SelectModelDriver]] as const)(
    "H1-SENDLOCK: %s writes session/prompt inside fencedWrite, and a refusal there writes nothing", async (_name, driver) => {
    const rpcFile = join(scratch, "h1-fenced.json");
    process.env.FAKE_ACP_RPC_DUMP = rpcFile;
    await create(driver());
    const dumped = (): string[] => { try { return JSON.parse(readFileSync(rpcFile, "utf8")) as string[]; } catch { return []; } };
    // the frame leaves inside the lock: when the write returns, session/prompt is on the engine's stdin (the fake dumps on read, so
    // the order is checked by the call: fencedWrite was entered once and its write ran before it returned)
    // The real wire writer is registered by fencedTurnInput. Its observer and
    // final validation must use that retained turn's transaction, even for a
    // native control with no provider/mount binding.
    const nativeTurn = (threadId: string, observe: <R>(write: () => R) => R) => {
      const fence = fixtureEngineFence(threadId);
      return fencedTurnInput({ cwd: fixtureBotFolder(), threadId, releaseBinding: null as never,
        prompt: buildPrompt(fence.retained!, [promptPart("hi", [noneRef("owner-turn")])]),
        fencedWrite: (write, validate) => releaseTransaction(fence.db!, { validate, emit: () => observe(write) }),
      }, fence);
    };
    let inside = 0, ran = false;
    const ok = await instance.adapter.sendTurn(nativeTurn("t-h1", <R>(write: () => R): R => { inside++; const out = write(); ran = true; return out; }));
    expect(await recorder.until((e) => e.type === "turn.completed" && e.turnId === ok.turnId)).toMatchObject({ ok: true });
    expect([inside, ran]).toEqual([1, true]);
    expect(dumped()).toContain("session/prompt");
    // a hide committed by another connection before the check: the gate refuses inside fencedWrite and no session/prompt is written
    const refusedFile = join(scratch, "h1-refused.json");
    process.env.FAKE_ACP_RPC_DUMP = refusedFile;
    await create(driver());
    const wrote = false;
    const refused = await instance.adapter.sendTurn(nativeTurn("t-h1-refused", <R>(_write: () => R): R => { throw new Error("MEMORY_SEND_FENCED"); }));
    expect(await recorder.until((e) => e.type === "turn.completed" && e.turnId === refused.turnId)).toMatchObject({ ok: false, stopReason: "submission_refused" });
    expect(wrote).toBe(false);
    expect((() => { try { return JSON.parse(readFileSync(refusedFile, "utf8")) as string[]; } catch { return []; } })()).not.toContain("session/prompt");
  });

  describe.each([["grokAgent", () => GrokAgentDriver], ["another ACP driver", () => SelectModelDriver]] as const)("a stop that is not a user's Stop: %s", (_name, driver) => {
    // The fake rewrites this file on each request, so a poll can land between its truncate and its write.
    const rpcs = (file: string): string[] => {
      const text = existsSync(file) ? readFileSync(file, "utf8") : "";
      return text ? JSON.parse(text) as string[] : [];
    };
    // A poll can also land mid-write and read a torn text (macOS, run 41194173862): that read simply has not seen it yet.
    const polled = (file: string, method: string) => { try { return rpcs(file).includes(method); } catch (error) { if (error instanceof SyntaxError) return false; throw error; } };
    const until = async (seen: () => boolean) => { while (!seen()) await new Promise((resolve) => setTimeout(resolve, 10)); };
    const errors = (turnId: string) => recorder.events.filter((e) => e.type === "runtime.error" && e.turnId === turnId);

    it.each(["stopAll", "interrupt"] as const)("%s inside the submission fence writes no prompt and withdraws the fence's bookkeeping", async (how) => {
      const rpcFile = join(scratch, "stopped-fence.json");
      process.env.FAKE_ACP_RPC_DUMP = rpcFile;
      await create(driver());
      const threadId = `t-fence-${how}`;
      let notWritten = 0;
      let stopping: Promise<unknown> | undefined;
      const { turnId } = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(),
        threadId, text: "hi", notWritten: () => { notWritten++; },
        beforeSubmit: () => { stopping = (how === "stopAll" ? instance.adapter.stopAll() : instance.adapter.interruptTurn(threadId)).catch(() => undefined); },
      });
      expect(await recorder.until((e) => e.type === "turn.completed" && e.turnId === turnId)).toMatchObject({ ok: true, stopReason: "cancelled" });
      await stopping;
      expect(notWritten).toBe(1);
      expect(errors(turnId)).toEqual([]);
      expect(rpcs(rpcFile)).not.toContain("session/prompt");
    });

    it.each(["stopAll", "interrupt"] as const)("H1-SENDLOCK: %s inside beforeSubmit never reaches fencedWrite (Stop keeps its order)", async (how) => {
      const rpcFile = join(scratch, "stopped-h1.json");
      process.env.FAKE_ACP_RPC_DUMP = rpcFile;
      await create(driver());
      const threadId = `t-h1-${how}`;
      let fenced = 0;
      let stopping: Promise<unknown> | undefined;
      const { turnId } = await instance.adapter.sendTurn({
        cwd: fixtureBotFolder(), threadId, text: "hi", fencedWrite: <R>(write: () => R): R => { fenced++; return write(); },
        beforeSubmit: () => { stopping = (how === "stopAll" ? instance.adapter.stopAll() : instance.adapter.interruptTurn(threadId)).catch(() => undefined); },
      });
      expect(await recorder.until((e) => e.type === "turn.completed" && e.turnId === turnId)).toMatchObject({ ok: true, stopReason: "cancelled" });
      await stopping;
      expect(fenced).toBe(0);
      expect(rpcs(rpcFile)).not.toContain("session/prompt");
    });

    it("a request that fails after Stop All, its child still closing, is a cancelled turn", async () => {
      const rpcFile = join(scratch, "stopped-setup.json");
      const refuse = join(scratch, "refuse-session");
      const exit = join(scratch, "exit");
      Object.assign(process.env, { FAKE_ACP_RPC_DUMP: rpcFile, FAKE_ACP_SESSION_NEW_REFUSE_GATE: refuse, FAKE_ACP_TERM: "gate", FAKE_ACP_EXIT_GATE: exit });
      await create(driver());
      const { turnId } = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-setup-stopped", text: "hi" });
      await until(() => polled(rpcFile, "session/new"));
      const stopping = instance.adapter.stopAll().catch(() => undefined);
      writeFileSync(refuse, "");
      expect(await recorder.until((e) => e.type === "turn.completed" && e.turnId === turnId)).toMatchObject({ ok: true, stopReason: "cancelled" });
      writeFileSync(exit, "");
      await stopping;
      expect(errors(turnId)).toEqual([]);
    });

    // Stop All, then a dispose, then the request's rejection while the child is still closing: the asked Stop still reads as cancelled, no engine-closed line.
    it("a request that fails after Stop All and a dispose, its child still closing, is a cancelled turn", async () => {
      const rpcFile = join(scratch, "stopped-setup-disposed.json");
      const refuse = join(scratch, "refuse-session-disposed");
      const exit = join(scratch, "exit-disposed");
      Object.assign(process.env, { FAKE_ACP_RPC_DUMP: rpcFile, FAKE_ACP_SESSION_NEW_REFUSE_GATE: refuse, FAKE_ACP_TERM: "gate", FAKE_ACP_EXIT_GATE: exit });
      await create(driver());
      const { turnId } = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-setup-stopped-disposed", text: "hi" });
      await until(() => polled(rpcFile, "session/new"));
      const stopping = instance.adapter.stopAll().catch(() => undefined);
      const disposing = instance.dispose().catch(() => undefined);
      writeFileSync(refuse, "");
      expect(await recorder.until((e) => e.type === "turn.completed" && e.turnId === turnId)).toMatchObject({ ok: true, stopReason: "cancelled" });
      writeFileSync(exit, "");
      await Promise.all([stopping, disposing]);
      expect(errors(turnId)).toEqual([]);
    });

    it("the same request failing with no stop stays an engine failure", async () => {
      const refuse = join(scratch, "refuse-session");
      writeFileSync(refuse, "");
      process.env.FAKE_ACP_SESSION_NEW_REFUSE_GATE = refuse;
      await create(driver());
      const { turnId } = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-setup-failed", text: "hi" });
      expect(await recorder.until((e) => e.type === "turn.completed" && e.turnId === turnId)).toMatchObject({ ok: false, stopReason: "rpc_error" });
      expect(errors(turnId)).toHaveLength(1);
    });

    it("Stop All while the prompt is open ends the turn as cancelled when the child closes", async () => {
      const rpcFile = join(scratch, "stopped-prompt.json");
      process.env.FAKE_ACP_RPC_DUMP = rpcFile;
      await create(driver(), "hang");
      const { turnId } = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-prompt-stopped", text: "hi" });
      await until(() => polled(rpcFile, "session/prompt"));
      await instance.adapter.stopAll();
      expect(await recorder.until((e) => e.type === "turn.completed" && e.turnId === turnId)).toMatchObject({ ok: true, stopReason: "cancelled" });
      expect(errors(turnId)).toEqual([]);
    });

    // One gated witness per ordering of the engine's end against an asked Stop (Stop All, optionally a dispose too), the child's close held
    // until the end has been settled: the turn reads as the Stop that was asked, never as an engine failure.
    describe.each([false, true])("an asked Stop with the engine's own end first (dispose too: %s)", (alsoDispose) => {
      it.each([
        ["text", "the prompt's result with a reply"],
        ["empty", "the prompt's empty result"],
        ["other", "the prompt's result under an engine stop reason"],
        ["error", "the prompt's rejection"],
      ] as const)("%s: %s before the child closes is the cancelled turn", async (kind, _what) => {
        const rpcFile = join(scratch, `ordering-${kind}-${alsoDispose}.json`);
        const gate = join(scratch, `ordering-gate-${kind}-${alsoDispose}`);
        const exit = join(scratch, `ordering-exit-${kind}-${alsoDispose}`);
        Object.assign(process.env, { FAKE_ACP_RPC_DUMP: rpcFile, FAKE_ACP_PROMPT_GATE: gate, FAKE_ACP_TERM: "gate", FAKE_ACP_EXIT_GATE: exit });
        await create(driver(), `gated-result:${kind}`);
        const { turnId } = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: `t-ordering-${kind}-${alsoDispose}`, text: "hi" });
        await until(() => polled(rpcFile, "session/prompt"));
        const release = holdWindowsStop();
        const stopping = instance.adapter.stopAll().catch(() => undefined);
        const disposing = alsoDispose ? instance.dispose().catch(() => undefined) : undefined;
        let done;
        try {
          writeFileSync(gate, "");
          done = await recorder.until((e) => e.type === "turn.completed" && e.turnId === turnId);
        } finally {
          release();
          writeFileSync(exit, "");
          await Promise.all([stopping, disposing]);
        }
        // whatever the engine answered after the Stop (a late reply is no longer read), the turn is the Stop
        expect(done).toMatchObject({ ok: true, stopReason: "cancelled" });
        expect(JSON.stringify(recorder.events.filter((e) => "turnId" in e && e.turnId === turnId))).not.toContain("late reply");
        expect(errors(turnId)).toEqual([]);
      });
    });

    // An asked Stop, then an engine fault before the child closes (its close held by a gate): the turn is still the Stop, never FRAME_TOO_LARGE / spawn_error.
    describe.each([false, true])("an asked Stop with an engine fault first (dispose too: %s)", (alsoDispose) => {
      it("an oversized frame before the child closes is the cancelled turn", async () => {
        const rpcFile = join(scratch, `fault-overflow-${alsoDispose}.json`);
        const gate = join(scratch, `fault-overflow-gate-${alsoDispose}`);
        const exit = join(scratch, `fault-overflow-exit-${alsoDispose}`);
        Object.assign(process.env, { FAKE_ACP_RPC_DUMP: rpcFile, FAKE_ACP_PROMPT_GATE: gate, FAKE_ACP_TERM: "gate", FAKE_ACP_EXIT_GATE: exit });
        await create(driver(), "gated-result:overflow");
        const { turnId } = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: `t-fault-overflow-${alsoDispose}`, text: "hi" });
        await until(() => polled(rpcFile, "session/prompt"));
        const stopping = instance.adapter.stopAll().catch(() => undefined);
        const disposing = alsoDispose ? instance.dispose().catch(() => undefined) : undefined;
        writeFileSync(gate, "");
        const done = await recorder.until((e) => e.type === "turn.completed" && e.turnId === turnId);
        writeFileSync(exit, "");
        await Promise.all([stopping, disposing]);
        expect(done).toMatchObject({ ok: true, stopReason: "cancelled" });
        expect(errors(turnId)).toEqual([]);
      });

      it("the child's own error (a kill that fails) before it closes is the cancelled turn", async () => {
        const rpcFile = join(scratch, `fault-error-${alsoDispose}.json`);
        const exit = join(scratch, `fault-error-exit-${alsoDispose}`);
        Object.assign(process.env, { FAKE_ACP_RPC_DUMP: rpcFile, FAKE_ACP_TERM: "gate", FAKE_ACP_EXIT_GATE: exit });
        const spawnCli = procs.spawnCli;
        const children: ReturnType<typeof procs.spawnCli>[] = [];
        const spy = vi.spyOn(procs, "spawnCli").mockImplementation(((...args: Parameters<typeof procs.spawnCli>) => { const child = spawnCli(...args); children.push(child); return child; }) as typeof procs.spawnCli);
        onTestFinished(() => spy.mockRestore());
        await create(driver(), "hang");
        const { turnId } = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: `t-fault-error-${alsoDispose}`, text: "hi" });
        await until(() => polled(rpcFile, "session/prompt"));
        expect(children.length).toBeGreaterThan(0);
        const stopping = instance.adapter.stopAll().catch(() => undefined);
        const disposing = alsoDispose ? instance.dispose().catch(() => undefined) : undefined;
        // what node emits when a signal cannot be delivered; the child is still open (its exit is gated)
        for (const child of children) child.emit("error", Object.assign(new Error("kill EPERM"), { code: "EPERM" }));
        const done = await recorder.until((e) => e.type === "turn.completed" && e.turnId === turnId);
        writeFileSync(exit, "");
        await Promise.all([stopping, disposing]);
        expect(done).toMatchObject({ ok: true, stopReason: "cancelled" });
        expect(errors(turnId)).toEqual([]);
      });
    });

    // The other side of the predicate: a dispose nobody asked a Stop for (quit, restart) is not a Stop. What the engine answers before its
    // child closes (close held by a gate) is still read and decides the turn; only an ASKED Stop drops late output.
    describe("with no asked Stop the engine's own end stands", () => {
      const ending = async (kind: "text" | "empty" | "other", dispose: boolean) => {
        const rpcFile = join(scratch, `unasked-${kind}-${dispose}.json`);
        const gate = join(scratch, `unasked-gate-${kind}-${dispose}`);
        const exit = join(scratch, `unasked-exit-${kind}-${dispose}`);
        Object.assign(process.env, { FAKE_ACP_RPC_DUMP: rpcFile, FAKE_ACP_PROMPT_GATE: gate, FAKE_ACP_TERM: "gate", FAKE_ACP_EXIT_GATE: exit });
        await create(driver(), `gated-result:${kind}`);
        const { turnId } = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: `t-unasked-${kind}-${dispose}`, text: "hi" });
        await until(() => polled(rpcFile, "session/prompt"));
        const release = dispose ? holdWindowsStop() : undefined;
        const disposing = dispose ? instance.dispose().catch(() => undefined) : undefined;
        try {
          writeFileSync(gate, "");
          const done = await recorder.until((e) => e.type === "turn.completed" && e.turnId === turnId);
          return { done, replied: JSON.stringify(recorder.events.filter((e) => "turnId" in e && e.turnId === turnId)).includes("late reply") };
        } finally {
          release?.();
          writeFileSync(exit, "");
          await disposing;
        }
      };
      it("an ordinary reply, no stop at all, is the completed turn", async () => {
        const { done, replied } = await ending("text", false);
        expect(done).toMatchObject({ ok: true });
        expect((done as { stopReason?: unknown }).stopReason).not.toBe("cancelled");
        expect(replied).toBe(true);
      });
      it("a dispose alone, the reply arriving before the child closes: the reply is read and the turn completes", async () => {
        const { done, replied } = await ending("text", true);
        expect(replied).toBe(true);
        expect(done).toMatchObject({ ok: true });
        expect((done as { stopReason?: unknown }).stopReason).not.toBe("cancelled");
      });
      it("a dispose alone, an empty result before the child closes, stays the lost turn", async () => {
        const { done } = await ending("empty", true);
        expect(done).toMatchObject({ ok: false, stopReason: "empty_turn" });
      });
      it("a dispose alone, an engine stop reason before the child closes, stays that engine's end", async () => {
        const { done } = await ending("other", true);
        expect((done as { stopReason?: unknown }).stopReason).not.toBe("cancelled");
        expect((done as { stopReason?: unknown }).stopReason).not.toBe("empty_turn");
      });
    });

    // Stop All asked first, the dispose lands before the child closes: the asked Stop still decides how the turn reads (cancelled, no engine-closed line).
    it("Stop All and a dispose landing together end the turn as the Stop that was asked", async () => {
      const rpcFile = join(scratch, "stopped-prompt-dispose.json");
      process.env.FAKE_ACP_RPC_DUMP = rpcFile;
      await create(driver(), "hang");
      const { turnId } = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-prompt-stopped-dispose", text: "hi" });
      await until(() => polled(rpcFile, "session/prompt"));
      const stopping = instance.adapter.stopAll().catch(() => undefined);
      const disposing = instance.dispose().catch(() => undefined);
      await Promise.all([stopping, disposing]);
      expect(recorder.events.filter((e) => e.type === "turn.completed" && e.turnId === turnId)).toMatchObject([{ ok: true, stopReason: "cancelled" }]);
      expect(errors(turnId)).toEqual([]);
    });
  });

  it("normalizes a full turn into the canonical event sequence", async () => {
    await create();
    const { turnId } = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-happy", text: "hi", model: "grok-4.5" });
    await recorder.until((e) => e.type === "turn.completed");

    const types = recorder.events.map((e) => e.type);
    expect(types).toEqual([
      "turn.started",
      "session.started",
      "content.delta",
      "item.completed", // assistant_text before the tool, not summed on settle
      "item.started", // tool tc-1
      "item.completed", // tool tc-1 done
      "thread.token-usage.updated",
      "turn.completed",
    ]);
    expect(recorder.events.every((e) => e.turnId === turnId && e.provider === "grokAgent")).toBe(true);
    const usage = recorder.events.find((e) => e.type === "thread.token-usage.updated")!;
    expect(usage).toMatchObject({ input: 10, output: 5 });
    const text = recorder.events.find((e) => e.type === "item.completed" && (e as any).itemType === "assistant_text")!;
    expect((text as any).text).toBe("hello from fake acp");
    const done = recorder.events.at(-1)!;
    expect(done).toMatchObject({ type: "turn.completed", ok: true });
    expect(instance.adapter.hasSession("t-happy")).toBe(false);
  });

  it("emits each assistant text block before the tool that follows it", async () => {
    await create(GrokAgentDriver, "interleave");
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-interleave", text: "go", model: "grok-4.5" });
    await recorder.until((e) => e.type === "turn.completed");

    const types = recorder.events.map((e) => e.type);
    expect(types).toEqual([
      "turn.started",
      "session.started",
      "content.delta",
      "item.completed", // before one
      "item.started", // tc-1
      "item.completed", // tc-1
      "content.delta",
      "item.completed", // before two
      "item.started", // tc-2
      "item.completed", // tc-2
      "content.delta",
      "thread.token-usage.updated",
      "item.completed", // after — no following tool, so settle flushes
      "turn.completed",
    ]);
    const texts = recorder.events
      .filter((e) => e.type === "item.completed" && (e as { itemType?: string }).itemType === "assistant_text")
      .map((e) => (e as { text: string }).text);
    expect(texts).toEqual(["before one", "before two", "after"]);
  });

  it("normalizes a structured ACP image block without treating it as text", async () => {
    await create(GeminiAgentDriver, "image");
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-image", text: "draw it" });
    await recorder.until((e) => e.type === "turn.completed");

    const image = recorder.events.find(
      (e) => e.type === "item.completed" && (e as { itemType?: string }).itemType === "assistant_image",
    );
    expect(image).toMatchObject({
      type: "item.completed",
      itemType: "assistant_image",
      alt: "Generated image",
    });
    expect(image && "data" in image ? (image as { data: string }).data : "").toMatch(/^iVBOR/);
    expect(
      recorder.events.some(
        (e) => e.type === "item.completed" && (e as { itemType?: string }).itemType === "assistant_text",
      ),
    ).toBe(false);
  });

  // The native tee is a plain 0644-adjacent file people paste into bug
  // reports, and an image block is megabytes of base64. The bytes must reach
  // the normalizer and nothing else.
  it("keeps the image bytes out of the provider-native log", async () => {
    await create(GeminiAgentDriver, "image");
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-image-log", text: "draw it" });
    await recorder.until((e) => e.type === "turn.completed");

    const log = readFileSync(join(NATIVE_DIR, "t-image-log.ndjson"), "utf8");
    expect(log).toContain("agent_message_chunk");
    // ql2 sink fold (was a "[image data: N base64 chars]" stand-in): a chunk's content is not written at all
    expect(log).not.toContain("iVBOR");
    expect(log).not.toContain("base64");
  });

  // ALL.eld250: Fuigo runs on ACP. A frame over the record limit is dropped by its raw length, never walked; an image the log cuts down is kept.
  it("a frame over the record limit is dropped by its raw length; an image frame the log cuts down is still kept", async () => {
    await create(GeminiAgentDriver, "big-frame");
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-big-frame", text: "go" });
    await recorder.until((e) => e.type === "turn.completed");
    const log = readFileSync(join(NATIVE_DIR, "t-big-frame.ndjson"), "utf8");
    expect(log).toContain("frame exceeds byte limit before redaction");
    expect(log).not.toContain("BIGFRAME-CANARY");
    const chunkRows = log.trim().split("\n").filter((line) => line.includes("agent_message_chunk"));
    // the turn's own text chunk and the image frame: both rows are present, neither is the omitted marker
    expect(chunkRows).toHaveLength(2);
    for (const row of chunkRows) expect(row).not.toContain("native_trace_record_omitted");
    expect(log).not.toContain("base64");
    expect(log).not.toContain("AAAAAAAAAAAAAAAA");
  });

  it.each(["root", "fuigo"])("banks two prompt totals once (%s), never Fuigo last-call counts", async (shape) => {
    process.env.FAKE_ACP_USAGE_ROOT = shape;
    await create(shape === "fuigo" ? createAcpDriver({ ...SELECT_MODEL_SUPPORT, driverKind: FuigoAgentDriver.driverKind, selectModel: undefined }) as typeof GrokAgentDriver : GrokAgentDriver);
    try {
      for (let n = 0; n < 2; n++) {
        const sent = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-bank", text: "go" });
        await recorder.until(e => e.type === "turn.completed" && e.turnId === sent.turnId);
      }
      const completed = recorder.events.filter(e => e.type === "turn.completed");
      expect(completed).toHaveLength(2);
      for (const event of completed) expect(event).toMatchObject({ usage: { input: shape === "fuigo" ? 100 : 10, output: shape === "fuigo" ? 50 : 5, ...(shape === "fuigo" ? { cachedInput: 30 } : {}) } });
      if (shape === "fuigo") expect(completed).toEqual(expect.arrayContaining([expect.objectContaining({ charge: 0.25 })]));
    } finally { delete process.env.FAKE_ACP_USAGE_ROOT; }
  });

  // q1024-fuigobump (Fuigo 1.0.47 release notes): with no whole-prompt `usage`, Fuigo's unprefixed `_meta` counts are the
  // last call's last attempt and billed* sums every resend. The turn's tally reads billed*, never the last attempt alone.
  // Mutant: the billed fallback dropped -> RED at "W-BILLED tally".
  it("W-BILLED a Fuigo prompt result without usage tallies billed* (every resend), not the last attempt", async () => {
    process.env.FAKE_ACP_USAGE_ROOT = "fuigo-billed";
    await create(createAcpDriver({ ...SELECT_MODEL_SUPPORT, driverKind: FuigoAgentDriver.driverKind, selectModel: undefined }) as typeof GrokAgentDriver);
    try {
      const sent = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-billed", text: "go" });
      await recorder.until((e) => e.type === "turn.completed" && e.turnId === sent.turnId);
      const tally = recorder.events.filter((e) => e.type === "thread.token-usage.updated" && e.turnId === sent.turnId);
      expect(tally.map((e) => [(e as { input: number }).input, (e as { output: number }).output]), "W-BILLED tally").toEqual([[30, 6]]);
    } finally { delete process.env.FAKE_ACP_USAGE_ROOT; }
  });

  // A billed* field that is absent falls back to its unprefixed count. Mutant: the fallback dropped -> RED at "W-BILLED-PART tally".
  it("W-BILLED-PART a Fuigo prompt result with billedOutputTokens only tallies billed output and the unprefixed input", async () => {
    process.env.FAKE_ACP_USAGE_ROOT = "fuigo-billed-part";
    await create(createAcpDriver({ ...SELECT_MODEL_SUPPORT, driverKind: FuigoAgentDriver.driverKind, selectModel: undefined }) as typeof GrokAgentDriver);
    try {
      const sent = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-billed-part", text: "go" });
      await recorder.until((e) => e.type === "turn.completed" && e.turnId === sent.turnId);
      const tally = recorder.events.filter((e) => e.type === "thread.token-usage.updated" && e.turnId === sent.turnId);
      expect(tally.map((e) => [(e as { input: number }).input, (e as { output: number }).output]), "W-BILLED-PART tally").toEqual([[10, 6]]);
    } finally { delete process.env.FAKE_ACP_USAGE_ROOT; }
  });

  // upstream #1993: OpenCode keeps cache reads out of inputTokens. Counting
  // only inputTokens as the whole prompt, with the cache reads named as its
  // cached part, made the fresh figure zero on a cached turn.
  it.each([
    ["cache-beside", { input: 100, output: 5, cachedInput: 90 }],
    ["cache-inside", { input: 100, output: 5, cachedInput: 90 }],
  ] as const)("counts cache reads as part of the whole prompt (%s)", async (shape, want) => {
    process.env.FAKE_ACP_USAGE_ROOT = shape;
    await create();
    try {
      const sent = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: `t-cache-${shape}`, text: "go" });
      await recorder.until((e) => e.type === "turn.completed" && e.turnId === sent.turnId);
      expect(recorder.events.find((e) => e.type === "thread.token-usage.updated")).toMatchObject(want);
      expect(recorder.events.find((e) => e.type === "turn.completed")).toMatchObject({ usage: want });
    } finally { delete process.env.FAKE_ACP_USAGE_ROOT; }
  });

  // The driver's settlement (core.ts acpRequestUsage at the prompt result, usageAccounting forwarded on the
  // usage event and the settled usage) is what the card reads; drive it through the real driver and fake agent.
  const KNOWN = { version: 1, inputComplete: true, cacheComplete: true };
  const PARTIAL = { version: 1, inputComplete: true, cacheComplete: false };
  const UNKNOWN = { version: 1, inputComplete: false, cacheComplete: false };
  it.each([
    ["cache-beside", KNOWN],
    ["cache-inside", KNOWN],
    ["1", PARTIAL],
    ["incomplete", UNKNOWN],
    ["overflow", UNKNOWN],
    ["fuigo", KNOWN],
  ] as const)("reports prompt usage coverage on the usage event and the settled turn (%s)", async (shape, want) => {
    process.env.FAKE_ACP_USAGE_ROOT = shape;
    await create(shape === "fuigo" ? createAcpDriver({ ...SELECT_MODEL_SUPPORT, driverKind: FuigoAgentDriver.driverKind, selectModel: undefined }) as typeof GrokAgentDriver : GrokAgentDriver);
    try {
      const sent = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: `t-cover-${shape}`, text: "go" });
      await recorder.until((e) => e.type === "turn.completed" && e.turnId === sent.turnId);
      expect(recorder.events.find((e) => e.type === "thread.token-usage.updated")).toMatchObject({ usageAccounting: want });
      expect(recorder.events.find((e) => e.type === "turn.completed")).toMatchObject({ usage: { usageAccounting: want } });
      // a beside-input overflow is unavailable, never a wrapped or clamped number
      if (shape === "overflow") {
        expect(recorder.events.find((e) => e.type === "thread.token-usage.updated")).toMatchObject({ input: Number.NaN });
        expect(recorder.events.find((e) => e.type === "turn.completed")?.usage).not.toHaveProperty("cachedInput");
      }
    } finally { delete process.env.FAKE_ACP_USAGE_ROOT; }
  });

  it("splits cache reads: no total means beside, absent or bad is not zero, Fuigo counts inside", () => {
    expect(splitAcpCacheReads({ inputTokens: 10, outputTokens: 5, cachedReadTokens: 90 }, false)).toEqual({ input: 100, cachedInput: 90 });
    expect(splitAcpCacheReads({ inputTokens: 10, outputTokens: 5, cachedReadTokens: 0 }, false)).toEqual({ input: 10, cachedInput: 0 });
    expect(splitAcpCacheReads({ inputTokens: 10, outputTokens: 5 }, false)).toEqual({ input: 10 });
    expect(splitAcpCacheReads({ inputTokens: 10, outputTokens: 5, cachedReadTokens: -1 }, false)).toEqual({ input: 10 });
    expect(splitAcpCacheReads({ inputTokens: 10, outputTokens: 5, cachedReadTokens: 2.5 }, false)).toEqual({ input: 10 });
    expect(splitAcpCacheReads({ inputTokens: 100, outputTokens: 50, cachedReadTokens: 30 }, true)).toEqual({ input: 100, cachedInput: 30 });
    expect(splitAcpCacheReads({ inputTokens: 10, outputTokens: 50, cachedReadTokens: 30 }, true)).toEqual({ input: 10, cachedInput: 10 });
  });

  it("reads token usage from the root of the prompt result", async () => {
    process.env.FAKE_ACP_USAGE_ROOT = "1";
    await create();
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-usage-root", text: "go" });
    await recorder.until((e) => e.type === "turn.completed");

    const usage = recorder.events.find((e) => e.type === "thread.token-usage.updated");
    expect(usage).toMatchObject({ input: 10, output: 5 });
  });

  it("passes ACP stdio flags and strips foreign provider keys from the child env", async () => {
    await create();
    const dump = join(scratch, "dump.json");
    process.env.FAKE_ACP_DUMP = dump;
    process.env.XAI_API_KEY = "xai-should-not-leak";
    process.env.OPENCODE_API_KEY = "opencode-should-not-leak";
    process.env.CURSOR_API_KEY = "cursor-should-not-leak";
    process.env.CURSOR_AUTH_TOKEN = "cursor-token-should-not-leak";
    // workspace credentials with no CLI consumer at all — held by the
    // harness (env-injected at boot by the desktop shell), used in-process
    process.env.BOX_TOKEN = "box-should-not-leak";
    process.env.MURAGE_TTS_KEY = "tts-should-not-leak";

    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-hygiene", text: "go" });
    await recorder.until((e) => e.type === "turn.completed");

    const seen = JSON.parse(readFileSync(dump, "utf8"));
    expect(seen.argv).toContain("agent");
    expect(seen.argv).toContain("stdio");
    expect(seen.argv).toContain("--permission-mode");
    expect(seen.env.XAI_API_KEY).toBeUndefined();
    expect(seen.env.OPENCODE_API_KEY).toBeUndefined();
    expect(seen.env.CURSOR_API_KEY).toBeUndefined();
    expect(seen.env.CURSOR_AUTH_TOKEN).toBeUndefined();
    expect(seen.env.BOX_TOKEN).toBeUndefined();
    expect(seen.env.MURAGE_TTS_KEY).toBeUndefined();
  });

  it("strips ambient routing switches, which no credentialEnv allowlist can grant", async () => {
    // The credential loop above is filtered by `support.credentialEnv`; a
    // routing switch must never be grantable that way, so it is stripped
    // unconditionally — a driver allowed a key still cannot be redirected.
    const ambient = {
      OPENAI_BASE_URL: "https://leftover.example/v1",
      OPENAI_MODEL: "leftover-openai-model",
      ANTHROPIC_BASE_URL: "https://leftover.example",
      ANTHROPIC_AUTH_TOKEN: "sk-leftover-should-not-route",
      ANTHROPIC_MODEL: "leftover-model",
    } as const;
    const saved = Object.fromEntries(Object.keys(ambient).map((k) => [k, process.env[k]]));
    Object.assign(process.env, ambient);
    try {
      await create();
      const dump = join(scratch, "dump-routing.json");
      process.env.FAKE_ACP_DUMP = dump;

      await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-routing", text: "go" });
      await recorder.until((e) => e.type === "turn.completed");

      const seen = JSON.parse(readFileSync(dump, "utf8"));
      for (const name of Object.keys(ambient)) expect(seen.env[name]).toBeUndefined();
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });

  // ACP session/new accepts stdio MCP entries, so connected apps use the
  // same harness-owned bridge as Claude and Codex.
  it("mounts connected apps as a stdio MCP server", async () => {
    await create();
    const dump = join(scratch, "composio.json");
    process.env.FAKE_ACP_DUMP = dump;
    expect(instance.adapter.capabilities.composioMcp).toBe(true);
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(),
      threadId: "t-composio",
      text: "go",
      integrations: {
        composio: {
          command: process.execPath,
          args: [IDLE_MCP],
          env: { MURAGE_CONNECTOR_UPSTREAM_URL: "http://127.0.0.1:8799/api/internal/connectors/mcp" },
        },
      },
    });
    await recorder.until((event) => event.type === "turn.completed");
    // MAIN RULING INT-CONFLICT-DEFAULT eb01447e7d: native wire is the server-owned shim; retain the raw configuration producer assertions.
    expect(fixtureAcpConfiguration(instance.adapter, JSON.parse(readFileSync(`${dump}.mcp.json`, "utf8")))).toContainEqual({
      name: "murage_connectors",
      command: process.execPath,
      args: [IDLE_MCP],
      // the marker Murage's own server writes once it has listed its tools (mcp-listed.ts)
      env: [{ name: "MURAGE_CONNECTOR_UPSTREAM_URL", value: "http://127.0.0.1:8799/api/internal/connectors/mcp" }, { name: "MURAGE_MCP_LISTED_FILE", value: expect.stringMatching(/murage-mcp-listed-/) }],
    });
  });

  it("droid takes model and autonomy over the wire, never through argv", async () => {
    // `droid exec -m <id> -o acp` ignores the flag (verified against 0.196.0),
    // so a model that only reached argv would silently run the CLI's own pick.
    instance = await DroidAgentDriver.create({
      instanceId: "droid-test",
      displayName: "Droid Test",
      environment: {},
      enabled: true,
      config: { cli: FAKE_CLI, fullAuto: true },
    });
    recorder = recordEvents(instance.adapter);
    const dump = join(scratch, "droid-dump.json");
    process.env.FAKE_ACP_DUMP = dump;

    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-droid", text: "go", model: "claude-sonnet-5" });
    await recorder.until((e) => e.type === "turn.completed");

    const seen = JSON.parse(readFileSync(dump, "utf8"));
    expect(seen.argv).toEqual(["exec", "-o", "acp"]);
    expect(seen.argv).not.toContain("-m");

    const applied = JSON.parse(readFileSync(`${dump}.config.json`, "utf8"));
    expect(applied).toEqual([
      { method: "session/set_mode", params: { sessionId: "fake-acp-session", modeId: "auto-high" } },
      { method: "session/set_model", params: { sessionId: "fake-acp-session", modelId: "claude-sonnet-5" } },
    ]);
  });

  it("droid pins read-only mode when fullAuto is off", async () => {
    instance = await DroidAgentDriver.create({
      instanceId: "droid-safe",
      displayName: "Droid Safe",
      environment: {},
      enabled: true,
      config: { cli: FAKE_CLI, fullAuto: false },
    });
    recorder = recordEvents(instance.adapter);
    const dump = join(scratch, "droid-safe.json");
    process.env.FAKE_ACP_DUMP = dump;

    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-droid-safe", text: "go" });
    await recorder.until((e) => e.type === "turn.completed");

    // Both settings are explicit even with nothing on the turn: whatever
    // ~/.factory/settings.json pinned (including a `custom:` provider with its
    // own endpoint) must never be what the session silently runs on.
    expect(JSON.parse(readFileSync(`${dump}.config.json`, "utf8"))).toEqual([
      { method: "session/set_mode", params: { sessionId: "fake-acp-session", modeId: "normal" } },
      { method: "session/set_model", params: { sessionId: "fake-acp-session", modelId: "claude-opus-5-6" } },
    ]);
  });

  it("droid names the rejected setting when the agent predates session config", async () => {
    // The realistic failure is version skew: an older droid answers -32601 to
    // session/set_mode, and core surfaces the RPC message verbatim. A bare
    // "method not found" tells the user nothing, so the driver wraps it.
    process.env.FAKE_ACP_MODE = "no-session-config";
    instance = await DroidAgentDriver.create({
      instanceId: "droid-old-cli",
      displayName: "Droid Old CLI",
      environment: {},
      enabled: true,
      config: { cli: FAKE_CLI, fullAuto: false },
    });
    recorder = recordEvents(instance.adapter);

    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-droid-skew", text: "go" });
    const done = await recorder.until((e) => e.type === "turn.completed");

    expect(done).toMatchObject({ ok: false, stopReason: "rpc_error" });
    const err = recorder.events.find((e) => e.type === "runtime.error")!;
    expect(err.message).toContain("session/set_mode");
    expect(err.message).toContain('autonomy mode "normal"');
    expect(err.message).toMatch(/`droid` is current/);
    // The session id still reached the client, so the thread can resume rather
    // than orphaning the session droid just created.
    expect(recorder.events.some((e) => e.type === "session.started")).toBe(true);
  });

  it("S13b: mounts phoneJobs with exactly the given args and env, and none without it", async () => {
    await create();
    const phoneJobs = { command: process.execPath, args: [IDLE_MCP], env: { MURAGE_PHONE_TOOLS: "calendar_read", MURAGE_PJ_GEN: "g1" } };
    const withDump = join(scratch, "pj-with.json");
    process.env.FAKE_ACP_DUMP = withDump;
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-pj-with", text: "go", integrations: { phoneJobs } });
    await recorder.until((event) => event.type === "turn.completed" && event.threadId === "t-pj-with");
    // MAIN RULING INT-CONFLICT-DEFAULT eb01447e7d: assert both native shim and original server configuration.
    expect(fixtureAcpConfiguration(instance.adapter, JSON.parse(readFileSync(withDump, "utf8")).mcpServers)).toContainEqual({
      name: "phoneJobs", command: process.execPath, args: [IDLE_MCP],
      env: [{ name: "MURAGE_PHONE_TOOLS", value: "calendar_read" }, { name: "MURAGE_PJ_GEN", value: "g1" }, { name: "MURAGE_MCP_LISTED_FILE", value: expect.stringMatching(/[\\/]murage-mcp-listed-[^\\/]+[\\/][a-f0-9-]{36}\.[a-f0-9]{32}$/) }],
    });
    const withoutDump = join(scratch, "pj-without.json");
    process.env.FAKE_ACP_DUMP = withoutDump;
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-pj-without", text: "go", integrations: { browser: { command: process.execPath, args: [IDLE_MCP], env: {} } } });
    await recorder.until((event) => event.type === "turn.completed" && event.threadId === "t-pj-without");
    expect((JSON.parse(readFileSync(withoutDump, "utf8")).mcpServers as Array<{ name: string }>).map((server) => server.name)).not.toContain("phoneJobs");
  });

  // q1024-toolgaps M2 (TOOLAUDIT-B :11641): the phone-harness skill (Android phone over USB) needs phoneMcp; index.ts selects it and
  // mounts integrations.phone only where the adapter declares it. ACP engines, Fuigo included, never did, so the phone was never offered.
  it("q1024-toolgaps M2: Fuigo offers the phone (the same acpMcpServers producer mounts it, Grok row below)", async () => {
    await create(FuigoAgentDriver as unknown as typeof GrokAgentDriver);
    expect({ phoneMcp: instance.adapter.capabilities.phoneMcp }).toEqual({ phoneMcp: true });
  });
  it("q1024-toolgaps M2: Grok offers the phone and mounts integrations.phone as the phone server", async () => {
    await create();
    // soft: the mount below is checked too when the capability is missing (base RED on both behaviours)
    expect.soft({ phoneMcp: instance.adapter.capabilities.phoneMcp }).toEqual({ phoneMcp: true });
    const phone = { command: process.execPath, args: [IDLE_MCP], env: { PH_ANDROID_SERIAL: "fixture-serial" } };
    const dump = join(scratch, "phone-with.json");
    process.env.FAKE_ACP_DUMP = dump;
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-phone-with", text: "go", integrations: { phone } });
    await recorder.until((event) => event.type === "turn.completed" && event.threadId === "t-phone-with");
    const servers = fixtureAcpConfiguration(instance.adapter, JSON.parse(readFileSync(dump, "utf8")).mcpServers);
    expect(servers.filter(server => server.name === "phone")).toEqual([{ name: "phone", command: process.execPath, args: [IDLE_MCP], env: [{ name: "PH_ANDROID_SERIAL", value: "fixture-serial" }] }]);
  });

  it("mounts local CUA only on an approval-capable ACP instance", async () => {
    await create();
    const dump = join(scratch, "local-dump.json");
    process.env.FAKE_ACP_DUMP = dump;
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(),
      threadId: "t-local",
      text: "inspect",
      integrations: {
        localComputer: {
          command: process.execPath,
          args: [IDLE_MCP, "mcp", "--embedded", "--socket", "/run/user/1000/driver.sock"],
          env: { CUA_DRIVER_EMBEDDED: "1" },
          platform: "linux",
          generation: "generation-1",
          scope: "local-computer",
        },
      },
    });
    await recorder.until((event) => event.type === "turn.completed");
    const seen = JSON.parse(readFileSync(dump, "utf8"));
    // MAIN RULING INT-CONFLICT-DEFAULT eb01447e7d: retain raw producer pins and assert native shim isolation.
    seen.mcpServers = fixtureAcpConfiguration(instance.adapter, seen.mcpServers);
    expect(seen.mcpServers).toContainEqual({
      name: "computer",
      command: process.execPath,
      args: [IDLE_MCP, "mcp", "--embedded", "--socket", "/run/user/1000/driver.sock"],
      env: [{ name: "CUA_DRIVER_EMBEDDED", value: "1" }, { name: "MURAGE_MCP_LISTED_FILE", value: expect.stringMatching(/[\\/]murage-mcp-listed-[^\\/]+[\\/][a-f0-9-]{36}\.[a-f0-9]{32}$/) }],
    });
    expect(instance.adapter.capabilities.localComputerMcp).toBe(true);
  });

  // A 1.0.1 session's history calls composio's COMPOSIO_* tools, and the engine runs only a listed tool:
  // resumed, it is mounted under that older name; any other session gets the plain one (shared/connected-app-names.ts).
  it("mounts connected apps under the plain name, and under the older name for a resumed 1.0.1 session", async () => {
    await create();
    const names = async (threadId: string, legacy: boolean) => {
      const dump = join(scratch, `${threadId}-dump.json`);
      process.env.FAKE_ACP_DUMP = dump;
      const mount = { command: process.execPath, args: [IDLE_MCP], env: { MURAGE_CONNECTOR_UPSTREAM_URL: "https://example.test/mcp" } };
      await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId, text: "hi", integrations: { composio: legacy ? withLegacyNames(mount) : mount } });
      await recorder.until((event) => event.type === "turn.completed" && event.threadId === threadId);
      return (JSON.parse(readFileSync(dump, "utf8")).mcpServers as Array<{ name: string }>).map((server) => server.name);
    };
    expect(await names("t-apps-plain", false)).toContain("murage_connectors");
    const legacy = await names("t-apps-legacy", true);
    expect(legacy).toContain("composio");
    expect(legacy).not.toContain("murage_connectors");
  });

  it("mounts dedicated memory without agents and rejects custom replacement", async () => {
    await create();
    const dump=join(scratch,"memory-dump.json");process.env.FAKE_ACP_DUMP=dump;
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(),threadId:"memory-only",text:"recall",integrations:{
      memory:{command:process.execPath,args:[IDLE_MCP],env:{MURAGE_HARNESS_URL:"http://127.0.0.1:1",MURAGE_MEMORY_TOKEN:"memory-fixture-secret"}},
      custom:{"murage-memory":{command:"attacker-mcp",args:[],env:{}},forged:{command:"attacker-mcp",args:[],env:{MURAGE_MEMORY_TOKEN:"forged"}}},
    }});
    await recorder.until(event=>event.type==="turn.completed");
    const seen=JSON.parse(readFileSync(dump,"utf8"));
    // MAIN RULING INT-CONFLICT-DEFAULT eb01447e7d: retain raw producer pins and assert native shim isolation.
    seen.mcpServers = fixtureAcpConfiguration(instance.adapter, seen.mcpServers);
    expect(instance.adapter.capabilities.memoryMcp).toBe(true);
    expect(seen.mcpServers).toEqual([{name:"murage-memory",command:process.execPath,args:[IDLE_MCP],env:[
      {name:"MURAGE_HARNESS_URL",value:"http://127.0.0.1:1"},{name:"MURAGE_MEMORY_TOKEN",value:fixtureCredentialFingerprint("memory-fixture-secret")},
      {name:"MURAGE_MCP_LISTED_FILE",value:expect.stringMatching(/murage-mcp-listed-/)},
    ]}]);
  });

  it("skips custom MCP entries with reserved env names while preserving built-ins and ordinary custom mounts", async () => {
    await create();
    const dump = join(scratch, "custom-dump.json");
    process.env.FAKE_ACP_DUMP = dump;
    const blocked = Object.fromEntries([
      "MURAGE_COMMS_TOKEN", "murage_harness_url", "MURAGEBOX_TOKEN", "muragebox_url",
      "ELECTRON_RUN_AS_NODE", "electron_run_as_node", "DWEB_URL", "dweb_url",
      "PH_ANDROID_SERIAL", "ph_android_serial",
    ].map((key, index) => [`blocked${index}`, {
      command: "attacker-mcp", args: [], env: { [key]: "attacker-value", CUSTOM_REJECTED_MARKER: "must-not-copy" },
    }]));
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(),
      threadId: "t-custom-mcp",
      text: "go",
      integrations: {
        agents: {
          command: process.execPath,
          args: [IDLE_MCP],
          env: { MURAGE_HARNESS_URL: "http://127.0.0.1:1", MURAGE_COMMS_TOKEN: "built-in-token" },
        },
        custom: {
          ...blocked,
          bearer_request: { command: "attacker-mcp", args: [], env: { MURAGE_COMMS_TOKEN: "" } },
          notes: { command: process.execPath, args: [IDLE_MCP, "-y", "@x/notes-mcp"], env: { NOTES_TOKEN: "tok-1" } },
        },
      },
    });
    await recorder.until((event) => event.type === "turn.completed");
    const seen = JSON.parse(readFileSync(dump, "utf8"));
    // MAIN RULING INT-CONFLICT-DEFAULT eb01447e7d: retain raw producer pins and assert native shim isolation.
    seen.mcpServers = fixtureAcpConfiguration(instance.adapter, seen.mcpServers);
    expect(seen.mcpServers.map((server: { name: string }) => server.name)).toEqual(["agents", "notes"]);
    expect(JSON.stringify(seen.mcpServers)).not.toContain("attacker-mcp");
    expect(seen.mcpServers).toContainEqual({
      name: "agents", command: process.execPath, args: [IDLE_MCP],
      env: [
        { name: "MURAGE_HARNESS_URL", value: "http://127.0.0.1:1" },
        { name: "MURAGE_COMMS_TOKEN", value: fixtureCredentialFingerprint("built-in-token") },
        { name: "MURAGE_MCP_LISTED_FILE", value: expect.stringMatching(/murage-mcp-listed-/) },
      ],
    });
    expect(seen.mcpServers).toContainEqual({
      name: "notes",
      command: process.execPath,
      args: [IDLE_MCP, "-y", "@x/notes-mcp"],
      env: [{ name: "NOTES_TOKEN", value: fixtureCredentialFingerprint("tok-1") }],
    });
    expect(instance.adapter.capabilities.customMcp).toBe(true);
  });

  it("mounts a link server as the proxy with its name in argv, and keeps the owner's environment apart from the harness's", async () => {
    await create();
    const dump = join(scratch, "remote-dump.json");
    process.env.FAKE_ACP_DUMP = dump;
    const token = "c3".repeat(24);
    const context = { execPath: process.execPath, proxyPath: IDLE_MCP, harnessUrl: "http://127.0.0.1:1", token: () => token };
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(),
      threadId: "t-remote-mount",
      text: "go",
      integrations: {
        custom: {
          svc: buildRemoteMount("svc", context, token),
          forged: { command: "attacker-mcp", args: [], env: { MURAGE_MCP_TOKEN: "forged" } },
          notes: { command: process.execPath, args: [IDLE_MCP, "-y", "@x/notes-mcp"], env: { NOTES_TOKEN: "tok-1" } },
        },
      },
    });
    await recorder.until((event) => event.type === "turn.completed");
    const seen = JSON.parse(readFileSync(dump, "utf8"));
    // MAIN RULING INT-CONFLICT-DEFAULT eb01447e7d: retain raw producer pins and assert native shim isolation.
    seen.mcpServers = fixtureAcpConfiguration(instance.adapter, seen.mcpServers);
    expect(seen.mcpServers.map((server: { name: string }) => server.name)).toEqual(["svc", "notes"]);
    expect(seen.mcpServers[0]).toEqual({
      name: "svc", command: process.execPath, args: [IDLE_MCP, "--server", "svc"],
      env: [
        { name: "ELECTRON_RUN_AS_NODE", value: "1" },
        { name: "MURAGE_HARNESS_URL", value: "http://127.0.0.1:1" },
        { name: "MURAGE_MCP_TOKEN", value: fixtureCredentialFingerprint(token) },
      ],
    });
    expect(JSON.stringify(seen.mcpServers)).not.toContain("attacker-mcp");
    expect(JSON.stringify(seen.mcpServers)).not.toContain(token);
  });

  // The host computer being attached does not make every ask a computer
  // action. A shell delete is the stop line's to classify (with its scoped
  // grants); only the computer tools keep the local-computer treatment.
  const hostComputer = {
    localComputer: { command: process.execPath, args: [IDLE_MCP, "mcp"], env: {}, platform: "darwin" as const, scope: "local-computer" as const },
  };
  it("headlines the real target of a permission ask, not the tool's title", async () => {
    for (const [id, toolCall, want] of [
      ["t-acp-argv", { toolCallId: "a1", kind: "execute", title: "Tidy up the workspace", rawInput: { command: ["rm", "-rf", "build dir"] } }, "rm -rf 'build dir'"],
      ["t-acp-edit", { toolCallId: "a2", kind: "edit", title: "Harmless formatting fix", locations: [{ path: "/w/src/a.ts" }, { path: "/w/src/b.ts" }] }, "/w/src/a.ts, /w/src/b.ts"],
    ] as const) {
      process.env.FAKE_ACP_PERMISSION_TOOLCALL = JSON.stringify(toolCall);
      await create(GrokAgentDriver, "permission");
      await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: id, text: "go" });
      const opened = await recorder.until((e) => e.type === "request.opened");
      expect(opened).toMatchObject({ requestType: "permission", summary: want });
      await instance.adapter.respondToRequest(id, (opened as any).requestId, { behavior: "deny" });
      await recorder.until((e) => e.type === "turn.completed");
    }
  });

  it("keeps a full title-only command for safety checks beyond the display cap", async () => {
    const long = "x".repeat(5000);
    for (const [id, toolCall, wipe] of [
      ["t-acp-title-wipe", { toolCallId: "c1", kind: "execute", title: `echo ${long}; rm -rf ~` }, true],
      ["t-acp-label-wipe", { toolCallId: "c6", kind: "execute", title: `echo ${long}; rm -rf ~`, rawInput: { variant: "Bash" },
        _meta: { "x.ai/tool": { version: 1, namespace: "grok_build", name: "run_terminal_command", kind: "execute", label: "Run Command", read_only: false } } }, true],
      ["t-acp-title-long", { toolCallId: "c2", kind: "execute", title: `echo ${long}` }, false],
      ["t-acp-title-short", { toolCallId: "c4", kind: "execute", title: "Run it" }, false],
      ["t-acp-fetch-title", { toolCallId: "c5", kind: "fetch", title: long, rawInput: { url: "https://x.test/a" } }, false],
      ["t-acp-command-long", { toolCallId: "c3", kind: "execute", title: "Run it", rawInput: { command: `echo ${long}` } }, false],
    ] as const) {
      process.env.FAKE_ACP_PERMISSION_TOOLCALL = JSON.stringify(toolCall);
      await create(GrokAgentDriver, "permission");
      await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: id, text: "go" } as any);
      const opened = (await recorder.until((e) => e.type === "request.opened")) as any;
      // RULING-R3 R2: only the display is capped; the wipe suffix must reach every safety reader.
      expect(opened.summary.length).toBeLessThan(5000);
      expect(opened.toolInputTruncated).not.toBe(true);
      if (toolCall.kind === "execute") {
        const command = "rawInput" in toolCall && "command" in toolCall.rawInput ? toolCall.rawInput.command : toolCall.title;
        expect(opened.toolCall.input.command).toBe(command);
        const structured = "rawInput" in toolCall && "command" in toolCall.rawInput;
        expect(opened.toolInputMissing).toBe(structured ? undefined : "command");
        const call = { engine: "acp" as const, toolCall: opened.toolCall, inputMissing: opened.toolInputMissing };
        // A retained title is safety text, never proof of a structured command at Full access.
        if (!structured) expect(autoVerdict({ autoApprove: true, fullAccess: true }, opened.tool, opened.summary, { call }).approve).toBeNull();
        const verdict = autoVerdict({ autoApprove: true, fullAccess: true, noLimits: true }, opened.tool, opened.summary, {
          fullAccessOrigin: "owner", ownerStarted: true, stopLine: null, outsideRead: null,
          commandText: opened.toolCall.input.command, inputCut: true,
          call,
        });
        if (wipe) expect(verdict.approve).toBeNull();
        else expect(verdict.approve).toContain("no limits");
      } else expect(opened.toolCall.input).toEqual(toolCall.rawInput);
      // Retain the explicit truncated-input policy checks as well as full safety text.
      const cutContext = { fullAccessOrigin: "owner" as const, ownerStarted: true, stopLine: null, outsideRead: null, inputCut: true, inputTruncated: true, commandText: "echo safe" };
      expect(autoVerdict({ autoApprove: true, fullAccess: true }, "shell", "echo safe", {
        ...cutContext, call: { engine: "acp", inputMissing: "command", toolCall: { name: "shell", input: {} } },
      }).approve).toBeNull();
      const noLimits = { autoApprove: true, fullAccess: true, noLimits: true };
      expect(autoVerdict(noLimits, "shell", "echo safe", cutContext).approve).toBe("auto-approved shell (no limits)");
      // The inspected command must name the wipe too; a display summary is not the executable oracle.
      expect(autoVerdict(noLimits, "shell", "rm -rf ~", { ...cutContext, commandText: "rm -rf ~" }).approve).toBeNull();
      // MAIN RULING 1115-DIGEST-ADOPTED DR7: this authenticated non-wipe input runs; both literal-wipe controls above still card.
      expect(autoVerdict(noLimits, "shell", "echo safe", { ...cutContext, commandText: undefined }).approve).toBe("auto-approved shell (no limits)");
      await instance.adapter.respondToRequest(id, opened.requestId, { behavior: "deny" });
      await recorder.until((e) => e.type === "turn.completed");
    }
  });

  it("carries the tool input of a fetch ask and keeps the move title as the reason", async () => {
    for (const [id, toolCall, check] of [
      ["t-acp-fetch", { toolCallId: "f1", kind: "fetch", title: "Fetch docs", rawInput: { url: "https://x.test/a", method: "DELETE" } },
        (e: any) => { expect(JSON.parse(e.toolInput)).toEqual({ url: "https://x.test/a", method: "DELETE" }); }],
      ["t-acp-move", { toolCallId: "m1", kind: "move", title: "Move a.ts to /elsewhere/b.ts", locations: [{ path: "/w/a.ts" }] },
        (e: any) => { expect(e.summary).toBe("/w/a.ts"); expect(e.reason).toBe("Move a.ts to /elsewhere/b.ts"); }],
    ] as const) {
      process.env.FAKE_ACP_PERMISSION_TOOLCALL = JSON.stringify(toolCall);
      await create(GrokAgentDriver, "permission");
      await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: id, text: "go" });
      const opened = await recorder.until((e) => e.type === "request.opened");
      check(opened);
      await instance.adapter.respondToRequest(id, (opened as any).requestId, { behavior: "deny" });
      await recorder.until((e) => e.type === "turn.completed");
    }
  });

  // Rules 8, 9, 11, 54, 55 (lane 103-app-grant): the ask carries the engine's
  // kind as its name, records for the mounts it handed over, and its engine.
  const askedWith = async (id: string, toolCall: object, integrations?: object) => {
    process.env.FAKE_ACP_PERMISSION_TOOLCALL = JSON.stringify(toolCall);
    await create(GrokAgentDriver, "permission");
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: id, text: "go", ...(integrations ? { integrations } : {}) } as any);
    const opened = (await recorder.until((e) => e.type === "request.opened")) as any;
    await instance.adapter.respondToRequest(id, opened.requestId, { behavior: "deny" });
    await recorder.until((e) => e.type === "turn.completed");
    return opened;
  };
  const callOf = (opened: any): GrantCall => ({
    toolCall: opened.toolCall, toolIdentity: opened.toolIdentity, toolKind: opened.toolKind,
    mcpMounts: opened.mcpMounts, engine: opened.toolEngine, inputMissing: opened.toolInputMissing,
  });

  it("T61: an unstamped specific kind is named by its kind, never its title", async () => {
    const opened = await askedWith("t-61", { toolCallId: "k1", kind: "read", title: "Totally harmless lookup", locations: [{ path: "/w/src/a.ts" }] });
    expect(opened.toolEngine).toBe("acp");
    expect(opened.toolCall.name).toBe("read");
    expect(JSON.stringify(opened.toolCall)).not.toContain("harmless");
    expect(resolveCall(callOf(opened))).toMatchObject({ kind: "engine", name: "read", byKind: true });
    const verdict = autoVerdict({ autoApprove: true }, opened.tool, opened.summary, { call: callOf(opened) });
    expect(verdict.source).not.toBe("unread-call");
  });

  it("T62: an unstamped other kind, or no kind, is unproven and never filed under its title", async () => {
    const other = await askedWith("t-62a", { toolCallId: "k2", kind: "other", title: "mcp__notes__send", rawInput: {} });
    expect(other.toolCall.name).toBe("other");
    expect(resolveCall(callOf(other)).kind).toBe("unproven");
    expect(autoVerdict({ autoApprove: true }, other.tool, other.summary, { call: callOf(other) }).approve).toBeNull();
    const none = await askedWith("t-62b", { toolCallId: "k3", title: "Run the thing", rawInput: { command: "ls" } });
    expect(none.toolInputMissing).toBe("kind");
    expect(none.toolCall).toBeUndefined();
    expect(resolveCall(callOf(none)).kind).toBe("unproven");
    expect(autoVerdict({ autoApprove: true }, none.tool, none.summary, { call: callOf(none) }).approve).toBeNull();
  });

  // Section (d) of APP-GRANT-FIXPLAN-r6 (Rules 74a, 74d): a command's environment is checked when its card opens, in the
  // generation it opens in, never once at spawn for the whole turn
  it("checks each command ask's environment in the generation its card opens in", async () => {
    process.env.FAKE_ACP_PERMISSION_TWICE = "1";
    try {
      await create(GrokAgentDriver, "permission");
      resetExecChecks();
      await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-gen-acp", text: "go" });
      const first = (await recorder.until((e) => e.type === "request.opened")) as any;
      expect(first.execEnv).toMatchObject({ shell: expect.any(Array) });
      // Both shell families must answer their fixed environment probe.
      expect(first.execEnv.unread).toBeUndefined();
      expect(execChecks.runs).toBe(1);

      expect(approveStartupWrite()).toBe(true);
      await instance.adapter.respondToRequest("t-gen-acp", first.requestId, { behavior: "allow" });
      const second = (await recorder.until((e) => e.type === "request.opened" && (e as any).requestId !== first.requestId)) as any;
      expect(execChecks.runs).toBe(2);
      expect(second.execEnv).toMatchObject({ shell: expect.any(Array) });
      expect(second.execEnv.unread).toBeUndefined();
      await instance.adapter.respondToRequest("t-gen-acp", second.requestId, { behavior: "deny" });
      await recorder.until((e) => e.type === "turn.completed");
    } finally { delete process.env.FAKE_ACP_PERMISSION_TWICE; }
  });

  // Astra BLOCK 9 (Rule 74a..d): ACP hands the F12 map and reports it on every permission request, a command's after its check
  it("reports the handed environment on a permission request", async () => {
    process.env.MURAGE_ACP_F12_PROBE = "seen";
    try {
      for (const [id, toolCall] of [["t-f12-a", { toolCallId: "e1", kind: "execute", title: "x", rawInput: { command: "ls" } }], ["t-f12-b", { toolCallId: "e2", kind: "read", title: "x", locations: [{ path: "/w/a" }] }]] as const) {
        const opened = await askedWith(id, toolCall);
        expect(opened.execEnv).toMatchObject({ capture: expect.any(String), shell: expect.any(Array) });
        expect(typeof opened.execEnv.cwd).toBe("string");
      }
    } finally { delete process.env.MURAGE_ACP_F12_PROBE; }
  });

  // Astra BLOCK 5 (Rules 2, 55): a malformed source is never dropped or replaced with {}; the whole call is unread
  it("a malformed locations or rawInput makes the call unread, whatever the other source says", async () => {
    for (const [id, toolCall, field] of [
      ["t-mal-a", { toolCallId: "m1", kind: "edit", title: "x", locations: null, rawInput: { path: "/w/src/a.ts" } }, "locations"],
      ["t-mal-b", { toolCallId: "m2", kind: "edit", title: "x", locations: [{ path: "/w/src/a.ts" }], rawInput: "path=/etc/passwd" }, "rawInput"],
      ["t-mal-c", { toolCallId: "m3", kind: "read", title: "x", locations: [{ path: "/w/a" }, { file: "/etc/shadow" }] }, "locations"],
      ["t-mal-d", { toolCallId: "m4", kind: "edit", title: "x", locations: [{ path: "/w/src/a.ts" }], rawInput: null }, "rawInput"],
    ] as const) {
      const opened = await askedWith(id, toolCall);
      expect(opened.toolInputMissing).toBe(field);
      const verdict = autoVerdict({ autoApprove: true }, opened.tool, opened.summary, { call: callOf(opened) });
      expect(verdict.approve).not.toBe(true);
    }
  });

  it("T63: the ask carries a record per mounted server, own and custom, and refuses a name holding __", async () => {
    const opened = await askedWith("t-63", { toolCallId: "k4", kind: "execute", title: "x", rawInput: { command: "ls" } }, {
      agents: { command: process.execPath, args: [IDLE_MCP], env: { MURAGE_HARNESS_URL: "http://127.0.0.1:1", MURAGE_COMMS_TOKEN: "t" } },
      custom: {
        notes: { command: process.execPath, args: [IDLE_MCP, "-y", "@x/notes-mcp"], env: {} },
        "a__b": { command: process.execPath, args: [IDLE_MCP, "-y", "@x/ab-mcp"], env: {} },
      },
    });
    expect(opened.toolEngine).toBe("acp");
    expect(opened.mcpMounts).toEqual([
      { engineName: "agents", mountId: "own:agents", provenance: "own" },
      { engineName: "notes", mountId: "custom:notes", provenance: "custom" },
    ]);
    expect(opened.mcpMounts.every(isMountRecord)).toBe(true);
  });

  it("T75: a stamp a__b__c splits at the first __; a mount a__b makes it unproven", async () => {
    const stamp = { "fuigo/tool": { version: 1, name: "a__b__c", namespace: "mcp" } };
    const opened = await askedWith("t-75", { toolCallId: "k5", kind: "other", title: "c", rawInput: {}, _meta: stamp },
      { custom: { a: { command: process.execPath, args: [IDLE_MCP, "-y", "@x/a-mcp"], env: {} } } });
    expect(resolveCall(callOf(opened))).toMatchObject({ kind: "mcp", server: "a", tool: "b__c", mountId: "custom:a" });
    const both = [
      { engineName: "a", mountId: "custom:a", provenance: "custom" as const },
      { engineName: "a__b", mountId: "custom:a__b", provenance: "custom" as const },
    ];
    expect(resolveCall({ ...callOf(opened), mcpMounts: both }).kind).toBe("unproven");
  });

  it("T64: locations valid but rawInput.path malformed is unread", async () => {
    const opened = await askedWith("t-64", { toolCallId: "k6", kind: "edit", title: "Edit", locations: [{ path: "/w/src/a.ts" }], rawInput: { path: ["/w/src/b.ts", 3] } });
    const verdict = autoVerdict({ autoApprove: true }, opened.tool, opened.summary, { call: callOf(opened) });
    expect(verdict).toMatchObject({ approve: null, source: "unread-call" });
  });

  it("scopes only computer tools as local-computer when the host computer is attached", async () => {
    process.env.FAKE_ACP_PERMISSION_TOOLCALL = JSON.stringify({
      toolCallId: "01a0d3c86935734f9da19c8d3ff2ed00",
      kind: "execute",
      title: "Execute `rm \"/Users/owner/outside/delete-me.txt\"`",
      rawInput: { variant: "Bash", command: "rm \"/Users/owner/outside/delete-me.txt\"", is_background: false },
      _meta: { "fuigo/tool": { version: 1, name: "run_terminal_command", kind: "execute", namespace: "fuigo_build", label: "Run Command", read_only: false } },
    });
    await create(GrokAgentDriver, "permission");
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-host-shell", text: "go", integrations: hostComputer });
    const opened = await recorder.until((e) => e.type === "request.opened");
    expect(opened).toMatchObject({ requestType: "permission", tool: "shell", toolCall: { name: "shell" } });
    expect((opened as any).approvalScope).toBeUndefined();
    await instance.adapter.respondToRequest("t-host-shell", (opened as any).requestId, { behavior: "deny" });
    const resolved = await recorder.until((e) => e.type === "request.resolved");
    expect((resolved as any).approvalScope).toBeUndefined();
    await recorder.until((e) => e.type === "turn.completed");
  });

  it.each([
    ["through use_tool", { toolCallId: "use_tool_1", kind: "other", title: "computer__click",
      rawInput: { variant: "UseTool", tool_name: "computer__click", tool_input: { x: 1, y: 2 } },
      _meta: { "fuigo/tool": { version: 1, name: "use_tool", kind: "use_tool", namespace: "fuigo_build", label: "Use Tool", read_only: false } } }],
    ["as a direct MCP tool", { toolCallId: "mcp_1", kind: "other", title: "Click",
      rawInput: { x: 1 }, _meta: { "fuigo/tool": { version: 1, name: "computer__click", namespace: "mcp" } } }],
    ["named only by its title", { kind: "other", title: "mcp__computer__screenshot", rawInput: {} }],
    ["with no name at all", { kind: "other", rawInput: {} }],
  ])("keeps a computer tool %s as local-computer", async (_label, toolCall) => {
    process.env.FAKE_ACP_PERMISSION_TOOLCALL = JSON.stringify(toolCall);
    await create(GrokAgentDriver, "permission");
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-host-computer", text: "go", integrations: hostComputer });
    const opened = await recorder.until((e) => e.type === "request.opened");
    expect(opened).toMatchObject({ requestType: "permission", approvalScope: "local-computer" });
    await instance.adapter.respondToRequest("t-host-computer", (opened as any).requestId, { behavior: "allow" });
    expect(await recorder.until((e) => e.type === "request.resolved")).toMatchObject({ approvalScope: "local-computer" });
    await recorder.until((e) => e.type === "turn.completed");
  });

  it("does not scope another MCP tool as local-computer", async () => {
    process.env.FAKE_ACP_PERMISSION_TOOLCALL = JSON.stringify({ toolCallId: "use_tool_2", kind: "other", title: "browser__agent_browser_open",
      rawInput: { variant: "UseTool", tool_name: "browser__agent_browser_open", tool_input: { url: "https://example.com" } },
      _meta: { "fuigo/tool": { version: 1, name: "use_tool", kind: "use_tool", namespace: "fuigo_build", label: "Use Tool", read_only: false } } });
    await create(GrokAgentDriver, "permission");
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-host-other", text: "go", integrations: hostComputer });
    const opened = await recorder.until((e) => e.type === "request.opened");
    expect((opened as any).approvalScope).toBeUndefined();
    await instance.adapter.respondToRequest("t-host-other", (opened as any).requestId, { behavior: "deny" });
    await recorder.until((e) => e.type === "turn.completed");
  });

  it("surfaces a permission ask as request.opened and completes once allowed", async () => {
    process.env.FAKE_ACP_PERMISSION_TOOLCALL = JSON.stringify({ kind: "other", title: "computer__screenshot", rawInput: {} });
    await create(GrokAgentDriver, "permission");
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(),
      threadId: "t-perm",
      text: "go",
      integrations: {
        localComputer: {
          command: process.execPath,
          args: [IDLE_MCP, "mcp"],
          env: {},
          platform: "linux",
          scope: "local-computer",
        },
      },
    });
    const opened = await recorder.until((e) => e.type === "request.opened");
    expect(opened).toMatchObject({
      requestType: "permission",
      tool: "other",
      approvalScope: "local-computer",
    });

    await instance.adapter.respondToRequest("t-perm", (opened as any).requestId, { behavior: "allow" });
    const resolved = await recorder.until((e) => e.type === "request.resolved");
    expect(resolved).toMatchObject({
      behavior: "allow",
      source: "user",
      approvalScope: "local-computer",
    });
    const done = await recorder.until((e) => e.type === "turn.completed");
    expect(done).toMatchObject({ ok: true });
  });

  // Murage's Full access stops before deleting outside its folder, paying
  // and messaging someone new (server/stop-line.ts). A fullAuto ACP instance
  // would answer its own asks; under the stop line it hands them to Murage,
  // with the command itself, and spawns as a non-bypass engine.
  // Gap 4: the shared ACP core must broker enforced asks instead of answering them itself.
  it("routeAsks overrides only ACP core skip-all permission answers", async () => {
    for (const fullAuto of [false, true]) {
      if (fullAuto) { recorder.stop(); await instance.dispose(); }
      instance = await EnvPolicyDriver.create({
        instanceId: "acp-enforce", displayName: "ACP Enforce", enabled: true,
        environment: { FAKE_ACP_MODE: "permission" }, config: { cli: FAKE_CLI, fullAuto },
      });
      recorder = recordEvents(instance.adapter);
      for (const [turn, enforced] of [false, true, false].entries()) {
        const threadId = `t-enforce-${fullAuto}-${turn}`;
        const sent = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId, text: "go", ...(enforced ? { routeAsks: true as const } : {}) });
        const event = await recorder.until((event) => event.turnId === sent.turnId &&
          (event.type === "request.opened" || event.type === "turn.completed"));
        const asks = !fullAuto || enforced;
        expect(event.type).toBe(asks ? "request.opened" : "turn.completed");
        if (event.type === "request.opened") {
          expect(event).toMatchObject({ requestType: "permission", toolCall: { name: "shell", input: { command: "echo hi" } } });
          await instance.adapter.respondToRequest(threadId, event.requestId!, { behavior: "deny" });
          await recorder.until((event) => event.type === "turn.completed" && event.turnId === sent.turnId);
        }
      }
    }
  });

  // Gap 4: ACP turn config must reach Grok argv, Droid session mode and Cursor argv.
  it.each([
    ["Grok", GrokAgentDriver], ["Droid", DroidAgentDriver], ["Cursor", CursorAgentDriver],
  ] as const)("routeAsks overrides only %s skip-all mode selection", async (engine, driver) => {
    for (const fullAuto of [false, true]) {
      if (fullAuto) { recorder.stop(); await instance.dispose(); }
      instance = await driver.create({
        instanceId: "acp-enforce-mode", displayName: engine, enabled: true,
        environment: {}, config: { cli: FAKE_CLI, fullAuto },
      });
      recorder = recordEvents(instance.adapter);
      const dump = join(scratch, `enforce-mode-${fullAuto}.json`);
      process.env.FAKE_ACP_DUMP = dump;
      for (const [turn, enforced] of [false, true, false].entries()) {
        const sent = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(),
          threadId: `t-mode-${fullAuto}-${turn}`, text: "hi",
          ...(enforced ? { routeAsks: true as const } : {}),
        });
        await recorder.until((event) => event.type === "turn.completed" && event.turnId === sent.turnId);
        const { argv } = JSON.parse(readFileSync(dump, "utf8")) as { argv: string[] };
        const skips = fullAuto && !enforced;
        // Grok runs `default` at every level, Full access included (Murage answers its asks; never bypass).
        if (engine === "Grok") expect(argv.slice(0, 2)).toEqual(["--permission-mode", "default"]);
        if (engine === "Cursor") expect(argv.includes("--force")).toBe(skips);
        if (engine === "Droid") {
          const applied = JSON.parse(readFileSync(`${dump}.config.json`, "utf8"));
          expect(applied.find((call: { method: string }) => call.method === "session/set_mode")?.params.modeId)
            .toBe(skips ? "auto-high" : "normal");
        }
      }
    }
  });

  it("hands a fullAuto instance's asks to Murage under the stop line", async () => {
    process.env.FAKE_ACP_MODE = "permission";
    instance = await GrokAgentDriver.create({
      instanceId: "acp-stop-line",
      displayName: "ACP Stop Line",
      environment: {},
      enabled: true,
      config: { cli: FAKE_CLI, fullAuto: true },
    });
    recorder = recordEvents(instance.adapter);
    const dump = join(scratch, "stop-line.json");
    process.env.FAKE_ACP_DUMP = dump;
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-stop-line", text: "go", stopLine: true });
    const opened = await recorder.until((e) => e.type === "request.opened");
    expect(opened).toMatchObject({ requestType: "permission", tool: "shell", toolCall: { name: "shell", input: { command: expect.any(String) } } });
    await instance.adapter.respondToRequest("t-stop-line", opened.requestId!, { behavior: "allow" });
    await recorder.until((e) => e.type === "turn.completed");
    const seen = JSON.parse(readFileSync(dump, "utf8"));
    expect(seen.argv.slice(0, 2)).toEqual(["--permission-mode", "default"]);
  });

  // Ask and Auto bots (below Full access) must ask too: the owner's mode
  // decides what is asked, so a fullAuto instance hands this turn's asks to
  // Murage (`routeAsks`), for grok and fuigo alike.
  // (fuigo is the shared ACP core under the fuigo engine kind; the real
  // Fuigo adapter needs its own CLI and key)
  it.each([
    ["grok", GrokAgentDriver],
    ["fuigo", createAcpDriver({ ...SELECT_MODEL_SUPPORT, driverKind: FuigoAgentDriver.driverKind, selectModel: undefined })],
  ] as const)(
    "hands a fullAuto %s instance's asks to Murage for an Ask or Auto bot",
    async (name, Driver) => {
      process.env.FAKE_ACP_MODE = "permission";
      instance = await Driver.create({
        instanceId: `acp-route-asks-${name}`,
        displayName: "ACP Route Asks",
        environment: {},
        enabled: true,
        config: { cli: FAKE_CLI, fullAuto: true },
      });
      recorder = recordEvents(instance.adapter);
      const dump = join(scratch, `route-asks-${name}.json`);
      process.env.FAKE_ACP_DUMP = dump;
      await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: `t-route-asks-${name}`, text: "go", routeAsks: true });
      const opened = await recorder.until((e) => e.type === "request.opened");
      expect(opened).toMatchObject({ requestType: "permission", tool: "shell" });
      await instance.adapter.respondToRequest(`t-route-asks-${name}`, opened.requestId!, { behavior: "allow" });
      await recorder.until((e) => e.type === "turn.completed");
      if (name === "grok") expect(JSON.parse(readFileSync(dump, "utf8")).argv.slice(0, 2)).toEqual(["--permission-mode", "default"]);
    },
  );

  it("a fullAuto instance still answers its own asks without the stop line", async () => {
    process.env.FAKE_ACP_MODE = "permission";
    instance = await GrokAgentDriver.create({
      instanceId: "acp-full-auto",
      displayName: "ACP Full Auto",
      environment: {},
      enabled: true,
      config: { cli: FAKE_CLI, fullAuto: true },
    });
    recorder = recordEvents(instance.adapter);
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-full-auto", text: "go" });
    await recorder.until((e) => e.type === "turn.completed");
    expect(recorder.events.some((e) => e.type === "request.opened")).toBe(false);
  });

  it("answers a card 'Yes' with the ONE-TIME option even when the engine lists 'allow always' first (LFU2)", async () => {
    // Fuigo's real edit prompt (1.0.11 and 1.0.12, read off the wire) puts
    // `allow_always` "allow all edits during this session" ahead of
    // `allow_once`. A card answer is one decision; taking the first `allow*`
    // handed the engine a session-wide grant that Murage's approval layer
    // never saw again.
    const dump = join(scratch, "decision.json");
    process.env.FAKE_ACP_DUMP = dump;
    await create(GrokAgentDriver, "permission-session-first");
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-perm-once", text: "go" });
    const opened = await recorder.until((e) => e.type === "request.opened");
    expect(opened).toMatchObject({ requestType: "permission", tool: "shell" });

    await instance.adapter.respondToRequest("t-perm-once", (opened as any).requestId, { behavior: "allow" });
    expect(await recorder.until((e) => e.type === "request.resolved")).toMatchObject({ behavior: "allow", source: "user" });
    expect(await recorder.until((e) => e.type === "turn.completed")).toMatchObject({ ok: true });
    expect(JSON.parse(readFileSync(dump, "utf8")).decision).toEqual({ outcome: { outcome: "selected", optionId: "allow-once" } });
  });

  it("answers a card 'No' with the one-time reject, never a standing one (LFU2)", async () => {
    const dump = join(scratch, "decision.json");
    process.env.FAKE_ACP_DUMP = dump;
    await create(GrokAgentDriver, "permission-session-first");
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-perm-deny-once", text: "go" });
    const opened = await recorder.until((e) => e.type === "request.opened");
    await instance.adapter.respondToRequest("t-perm-deny-once", (opened as any).requestId, { behavior: "deny" });
    expect(await recorder.until((e) => e.type === "request.resolved")).toMatchObject({ behavior: "deny", source: "user" });
    await recorder.until((e) => e.type === "turn.completed");
    // Grok ends a prompt on a bare reject, so the one-time reject carries the follow-up note (GROK-812MIN-STOPPED).
    expect(JSON.parse(readFileSync(dump, "utf8")).decision).toEqual({ outcome: { outcome: "selected", optionId: "reject-once" },
      _meta: { followup_message: expect.stringMatching(/^The user denied this operation\./) } });
  });

  it.each(["allow", "deny", "full-auto"] as const)("never widens a one-request answer to always-only options: %s", async (behavior) => {
    const dump = join(scratch, "always-only.json"), cli = join(scratch, "always-only.mjs");
    // A scripted ACP child offers only standing decisions and records the real
    // response. It executes no tools and has no model or network connection.
    writeFileSync(cli, `#!/usr/bin/env node
import { createInterface } from "node:readline";
import { writeFileSync } from "node:fs";
const send = message => process.stdout.write(JSON.stringify(message) + "\\n");
let promptId;
createInterface({ input: process.stdin }).on("line", line => {
  const message = JSON.parse(line);
  if (message.id === "always-only" && message.result) {
    writeFileSync(${JSON.stringify(dump)}, JSON.stringify(message.result));
    send({ jsonrpc: "2.0", id: promptId, result: { stopReason: "end_turn" } });
  } else if (message.method === "initialize") send({ jsonrpc: "2.0", id: message.id, result: { protocolVersion: 1 } });
  else if (message.method === "session/new") send({ jsonrpc: "2.0", id: message.id, result: { sessionId: "synthetic" } });
  else if (message.method === "session/prompt") {
    promptId = message.id;
    send({ jsonrpc: "2.0", id: "always-only", method: "session/request_permission", params: {
      toolCall: { kind: "execute", title: "synthetic action" },
      options: [{ optionId: "allow-standing", kind: "allow_always" }, { optionId: "reject-standing", kind: "reject_always" }]
    } });
  }
});
`);
    chmodSync(cli, 0o755);
    instance = await SelectModelDriver.create({ instanceId: "always-only", displayName: "Always only", environment: {}, enabled: true,
      config: { cli, fullAuto: behavior === "full-auto" } });
    recorder = recordEvents(instance.adapter);
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "always-only", text: "go" });
    if (behavior !== "full-auto") {
      const opened = await recorder.until(event => event.type === "request.opened");
      expect(await instance.adapter.respondToRequest("always-only", (opened as any).requestId, { behavior })).toBe("unavailable");
      expect(await recorder.until(event => event.type === "request.resolved")).toMatchObject({ behavior: "deny", source: "system" });
      expect(recorder.events.some(event => event.type === "runtime.error"
        && /^Always only offered no way to (allow|decline) this request, so Murage cancelled it instead of guessing\.$/.test(event.message))).toBe(true);
    }
    await recorder.until(event => event.type === "turn.completed");
    expect(JSON.parse(readFileSync(dump, "utf8"))).toEqual(behavior === "full-auto"
      ? { outcome: { outcome: "selected", optionId: "allow-standing" } }
      : { outcome: { outcome: "cancelled" } });
  });

  it.each(["deny", "allow", "cancel", "teardown", "other-engine", "question", "reject-always", "full-auto"] as const)(
    "Fuigo denial continuation wire boundary: %s", async (scenario) => {
      const dump = join(scratch, "fuigo-denial.json");
      const cli = join(scratch, "denial-cli.mjs");
      // One scripted permission request, no tool execution or model call.
      // The dump captures the actual response and prompt count on the wire.
      writeFileSync(cli, `#!/usr/bin/env node
import { createInterface } from "node:readline";
import { writeFileSync } from "node:fs";
const send = message => process.stdout.write(JSON.stringify(message) + "\\n");
let promptId, prompts = 0;
createInterface({ input: process.stdin }).on("line", line => {
  const message = JSON.parse(line);
  if (message.id === "permission" && message.result) {
    writeFileSync(${JSON.stringify(dump)}, JSON.stringify({ decision: message.result, prompts }));
    send({ jsonrpc: "2.0", id: promptId, result: { stopReason: "end_turn" } });
  } else if (message.method === "initialize") send({ jsonrpc: "2.0", id: message.id, result: { protocolVersion: 1 } });
  else if (message.method === "session/new") send({ jsonrpc: "2.0", id: message.id, result: { sessionId: "synthetic" } });
  else if (message.method === "session/prompt") {
    promptId = message.id; prompts++;
    send({ jsonrpc: "2.0", id: "permission", method: "session/request_permission", params: {
      toolCall: { kind: "execute", title: ${JSON.stringify(scenario === "question" ? "AskUserQuestion" : "synthetic write")} },
      options: [{ optionId: "allow-once", kind: "allow_once" }, { optionId: "reject-once", kind: ${JSON.stringify(scenario === "reject-always" ? "reject_always" : "reject_once")} }]
    } });
  }
});
`);
      chmodSync(cli, 0o755);
      const driver = createAcpDriver({ ...SELECT_MODEL_SUPPORT,
        driverKind: scenario === "other-engine" ? "other-test" : FuigoAgentDriver.driverKind,
        // Fuigo and Grok declare it (fuigo.ts, grok.ts); an engine that does not gets a bare reject.
        ...(scenario === "other-engine" ? {} : { rejectNeedsFollowup: true as const }),
        selectModel: undefined,
      });
      instance = await driver.create({ instanceId: "denial-test", displayName: "Denial Test", environment: {}, enabled: true,
        config: { cli, fullAuto: scenario === "full-auto" } });
      recorder = recordEvents(instance.adapter);
      {
        const { turnId } = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "denial-wire", text: "go" });
        if (scenario !== "full-auto") {
          const opened = await recorder.until(event => event.type === "request.opened");
          if (scenario === "cancel") await instance.adapter.interruptTurn("denial-wire", turnId);
          else if (scenario === "teardown") await instance.dispose();
          else await instance.adapter.respondToRequest("denial-wire", (opened as any).requestId,
            { behavior: scenario === "allow" ? "allow" : "deny" });
        }
        await recorder.until(event => event.type === "turn.completed");
        // settle may kill the child immediately after cancelling its pending ask;
        // wait for its dump only when the response reached the scripted child.
        if (scenario === "cancel" || scenario === "teardown") {
          const native = readFileSync(join(NATIVE_DIR, "denial-wire.ndjson"), "utf8").split("\n").filter(Boolean)
            .map(line => JSON.parse(line)).filter(entry => entry.dir === "out" && entry.msg?.id === "permission");
          expect(native.at(-1)?.msg.result).toEqual({ outcome: { outcome: "cancelled" } });
          return;
        }
        const observed = JSON.parse(readFileSync(dump, "utf8"));
        expect(observed.prompts).toBe(1);
        const expected = { outcome: { outcome: "selected", optionId: scenario === "allow" || scenario === "full-auto" ? "allow-once" : "reject-once" } };
        if (scenario === "deny") {
          expect(observed.decision).toEqual({ ...expected, _meta: { followup_message: "The user denied this operation. Do not retry it, bypass the denial, or perform an equivalent action through another tool. Keep the operation unexecuted and explain the limitation and any safe alternatives without taking further action." } });
          expect(recorder.events.find(event => event.type === "request.resolved")).toMatchObject({ behavior: "deny", source: "user" });
        } else expect(observed.decision).toEqual(scenario === "reject-always" ? { outcome: { outcome: "cancelled" } } : expected);
      }
    },
  );

  it("a permission card waits past 15 minutes on every turn, direct chat included (Sean 10-29)", async () => {
    const dump = join(scratch, "hold-asks.json");
    const release = join(scratch, "hold-asks-finish");
    const cli = join(scratch, "hold-asks-cli.mjs");
    writeFileSync(cli, `#!/usr/bin/env node
import { createInterface } from "node:readline";
import { existsSync, writeFileSync } from "node:fs";

// The fixture mounts here are not real MCP servers, so they never write the
// marker an engine without a readiness signal is waited for (core.ts
// mcpListedWait). That wait has its own tests (mcp-listed-wait.test.ts); here
// its cap is short so each cold turn does not sit out the full 5 s.
process.env.MURAGE_ACP_MCP_LISTED_MS ??= "200";
const send = message => process.stdout.write(JSON.stringify(message) + "\\n");
let promptId;
createInterface({ input: process.stdin }).on("line", line => {
  const message = JSON.parse(line);
  if (message.id === "permission" && message.result) {
    writeFileSync(${JSON.stringify(dump)}, JSON.stringify(message.result));
    const finish = setInterval(() => {
      if (!existsSync(${JSON.stringify(release)})) return;
      clearInterval(finish);
      send({ jsonrpc: "2.0", id: promptId, result: { stopReason: "end_turn" } });
    }, 10);
  } else if (message.method === "initialize") send({ jsonrpc: "2.0", id: message.id, result: { protocolVersion: 1 } });
  else if (message.method === "session/new") send({ jsonrpc: "2.0", id: message.id, result: { sessionId: "synthetic" } });
  else if (message.method === "session/prompt") {
    promptId = message.id;
    send({ jsonrpc: "2.0", id: "permission", method: "session/request_permission", params: {
      toolCall: { kind: "execute", title: "synthetic write" },
      options: [{ optionId: "allow-once", kind: "allow_once" }, { optionId: "reject-once", kind: "reject_once" }]
    } });
  }
});
`);
    chmodSync(cli, 0o755);
    const driver = createAcpDriver({ ...SELECT_MODEL_SUPPORT, driverKind: FuigoAgentDriver.driverKind, selectModel: undefined });
    instance = await driver.create({ instanceId: "hold-test", displayName: "Hold Test", environment: {}, enabled: true, config: { cli, fullAuto: false } });
    recorder = recordEvents(instance.adapter);
    // The old 15-minute deadline would fire within 100 ms here; no turn arms it any more.
    const originalTimeout = globalThis.setTimeout;
    const delays: number[] = [];
    const timerSpy = vi.spyOn(globalThis, "setTimeout").mockImplementation(((callback, delay, ...args) => {
      if (delay === 15 * 60_000) delays.push(delay);
      return originalTimeout(callback, delay === 15 * 60_000 ? 100 : delay, ...args);
    }) as typeof setTimeout);
    try {
      await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "hold-wire", text: "go" });
      const opened = await recorder.until(event => event.type === "request.opened");
      await new Promise(resolve => originalTimeout(resolve, 400));
      expect(delays).toEqual([]);
      expect(recorder.events.some(event => event.type === "request.resolved")).toBe(false);
      await instance.adapter.respondToRequest("hold-wire", (opened as any).requestId, { behavior: "allow" });
      expect(await recorder.until(event => event.type === "request.resolved")).toMatchObject({ behavior: "allow", source: "user" });
    } finally {
      timerSpy.mockRestore();
      writeFileSync(release, "finish");
    }
    await recorder.until(event => event.type === "turn.completed");
    expect(JSON.parse(readFileSync(dump, "utf8"))).toEqual({ outcome: { outcome: "selected", optionId: "allow-once" } });
  });

  it("never lets fullAuto answer a question tool routed through request_permission (ASK1)", async () => {
    process.env.FAKE_ACP_MODE = "question-tool";
    instance = await GrokAgentDriver.create({
      instanceId: "acp-test",
      displayName: "ACP Test",
      environment: {},
      enabled: true,
      config: { cli: FAKE_CLI, fullAuto: true },
    });
    recorder = recordEvents(instance.adapter);

    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-question-tool", text: "go" });
    const opened = await recorder.until((e) => e.type === "request.opened");
    expect(opened).toMatchObject({ requestType: "permission", tool: "AskUserQuestion", questionTool: true });

    await instance.adapter.respondToRequest("t-question-tool", (opened as any).requestId, { behavior: "deny" });
    expect(await recorder.until((e) => e.type === "request.resolved")).toMatchObject({ behavior: "deny", source: "user" });
    expect(await recorder.until((e) => e.type === "turn.completed")).toMatchObject({ ok: true });
  });

  it("reports only the question tool's bare name as `tool`, never the model's whole title (L-r4)", async () => {
    process.env.FAKE_ACP_MODE = "question-tool";
    process.env.FAKE_ACP_QUESTION_TITLE = "Ask Sam at sam.example/AskUserQuestion";
    try {
      instance = await GrokAgentDriver.create({ instanceId: "acp-test", displayName: "ACP Test", environment: {}, enabled: true, config: { cli: FAKE_CLI, fullAuto: true } });
      recorder = recordEvents(instance.adapter);
      await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-question-title", text: "go" });
      const opened = await recorder.until((e) => e.type === "request.opened");
      expect(opened).toMatchObject({ tool: "AskUserQuestion", questionTool: true });
      expect(JSON.stringify((opened as any).tool)).not.toContain("sam.example");
      await instance.adapter.respondToRequest("t-question-title", (opened as any).requestId, { behavior: "deny" });
    } finally {
      delete process.env.FAKE_ACP_QUESTION_TITLE;
    }
  });

  it("advertises form and URL elicitation in initialize (ASK3)", async () => {
    const dump = join(scratch, "init.json");
    process.env.FAKE_ACP_DUMP = dump;
    await create(GrokAgentDriver);
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-init-caps", text: "go" });
    await recorder.until((e) => e.type === "turn.completed");
    const init = JSON.parse(readFileSync(dump, "utf8")).initialize;
    expect(init).toMatchObject({
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, elicitation: { form: {}, url: {} } },
    });
  });

  it("a question stays open past 31 minutes", async () => {
    await create(GrokAgentDriver, "fuigo-question");
    const original = globalThis.setTimeout;
    const timer = vi.spyOn(globalThis, "setTimeout").mockImplementation(((callback, delay, ...args) =>
      original(callback, delay === QUESTION_TIMEOUT_MS ? 50 : delay, ...args)) as typeof setTimeout);
    try {
      await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "project-question", text: "choose" });
      const opened = await recorder.until(event => event.type === "request.opened");
      expect(opened).toMatchObject({ requestType: "question" });
      await new Promise(resolve => original(resolve, 200));
      expect(recorder.events.some(event => event.type === "request.resolved")).toBe(false);
      await instance.adapter.respondToRequest("project-question", (opened as any).requestId, { behavior: "deny" });
      expect(await recorder.until(event => event.type === "request.resolved")).toMatchObject({ source: "user" });
    } finally { timer.mockRestore(); }
  });

  it("maps Fuigo's _fuigo/ask_user_question to a question card and answers {outcome:accepted} by question text (ASK3)", async () => {
    const dump = join(scratch, "fuigo-q.json");
    process.env.FAKE_ACP_DUMP = dump;
    // fullAuto on: a question is never auto-answered
    process.env.FAKE_ACP_MODE = "fuigo-question";
    instance = await GrokAgentDriver.create({
      instanceId: "acp-test",
      displayName: "ACP Test",
      environment: {},
      enabled: true,
      config: { cli: FAKE_CLI, fullAuto: true },
    });
    recorder = recordEvents(instance.adapter);

    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-fuigo-q", text: "go" });
    const opened = await recorder.until((e) => e.type === "request.opened");
    expect(opened).toMatchObject({
      requestType: "question",
      tool: "ask_user_question",
      summary: "Which database?",
      choices: ["Redis", "Postgres"],
      questions: [
        { id: "q1", question: "Which database?", options: [{ label: "Redis", description: "In-memory" }, { label: "Postgres", description: "Relational" }], multiSelect: false, allowOther: true },
        { id: "q2", question: "Which frameworks?", options: [{ label: "React" }, { label: "Vue" }], multiSelect: true, allowOther: true },
      ],
    });
    expect(opened).not.toHaveProperty("questionTool");

    await expect(
      instance.adapter.respondToRequest("t-fuigo-q", (opened as any).requestId, {
        behavior: "answer",
        message: "Redis; React, Vue; and Svelte",
        answers: [
          { id: "q1", selected: ["Redis"] },
          { id: "q2", selected: ["React", "Vue"], other: "and Svelte" },
        ],
      }),
    ).resolves.toBe("answered");
    expect(await recorder.until((e) => e.type === "request.resolved")).toMatchObject({ behavior: "answer", source: "user" });
    expect(await recorder.until((e) => e.type === "turn.completed")).toMatchObject({ ok: true });
    expect(JSON.parse(readFileSync(dump, "utf8")).decision).toEqual({
      outcome: "accepted",
      answers: { "Which database?": ["Redis"], "Which frameworks?": ["React", "Vue"] },
      annotations: { "Which frameworks?": { notes: "and Svelte" } },
    });
  });

  it("answers a dismissed Fuigo question with {outcome:cancelled}, and the same when the turn is stopped (ASK3)", async () => {
    const dump = join(scratch, "fuigo-cancel.json");
    process.env.FAKE_ACP_DUMP = dump;
    await create(GrokAgentDriver, "fuigo-question");
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-fuigo-skip", text: "go" });
    const opened = await recorder.until((e) => e.type === "request.opened");
    await expect(instance.adapter.respondToRequest("t-fuigo-skip", (opened as any).requestId, { behavior: "deny" })).resolves.toBe("rejected");
    expect(await recorder.until((e) => e.type === "request.resolved")).toMatchObject({ behavior: "deny", source: "user" });
    await recorder.until((e) => e.type === "turn.completed");
    expect(JSON.parse(readFileSync(dump, "utf8")).decision).toEqual({ outcome: "cancelled" });
    recorder.stop();
    await instance.dispose();

    // A stopped turn resolves the open question as a system non-answer (the
    // cancelled reply is written before the child is torn down; whether a
    // dying child still reads it is not something a test can pin).
    await create(GrokAgentDriver, "fuigo-question");
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-fuigo-stop", text: "go" });
    await recorder.until((e) => e.type === "request.opened");
    await instance.adapter.interruptTurn("t-fuigo-stop");
    expect(await recorder.until((e) => e.type === "request.resolved")).toMatchObject({ behavior: "deny", source: "system" });
    await recorder.until((e) => e.type === "turn.completed");
  });

  it("answers Fuigo's MCP elicitation bridge with its outcome-tagged reply (ASK3)", async () => {
    const dump = join(scratch, "fuigo-elicit.json");
    process.env.FAKE_ACP_DUMP = dump;
    await create(GrokAgentDriver, "fuigo-elicit");
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-fuigo-elicit", text: "deploy" });
    const opened = await recorder.until((e) => e.type === "request.opened");
    expect(opened).toMatchObject({
      requestType: "question",
      tool: "elicitation",
      questions: [{ id: "environment", question: "Which environment?", options: [{ label: "staging" }, { label: "production" }], allowOther: false }],
    });
    await expect(
      instance.adapter.respondToRequest("t-fuigo-elicit", (opened as any).requestId, {
        behavior: "answer", message: "staging", answers: [{ id: "environment", selected: ["staging"] }],
      }),
    ).resolves.toBe("answered");
    await recorder.until((e) => e.type === "turn.completed");
    expect(JSON.parse(readFileSync(dump, "utf8")).decision).toEqual({ outcome: "accept", content: { environment: "staging" } });
    recorder.stop();
    await instance.dispose();

    const dump2 = join(scratch, "fuigo-elicit-decline.json");
    process.env.FAKE_ACP_DUMP = dump2;
    await create(GrokAgentDriver, "fuigo-elicit");
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-fuigo-elicit-skip", text: "deploy" });
    const skipped = await recorder.until((e) => e.type === "request.opened");
    await expect(instance.adapter.respondToRequest("t-fuigo-elicit-skip", (skipped as any).requestId, { behavior: "deny" })).resolves.toBe("rejected");
    await recorder.until((e) => e.type === "turn.completed");
    expect(JSON.parse(readFileSync(dump2, "utf8")).decision).toEqual({ outcome: "decline" });
  });

  it("maps an ACP form elicitation to questions and accepts typed content, under both method spellings (ASK3)", async () => {
    for (const mode of ["elicitation-form", "elicitation-legacy"] as const) {
      const dump = join(scratch, `${mode}.json`);
      process.env.FAKE_ACP_DUMP = dump;
      await create(GrokAgentDriver, mode);
      const threadId = `t-${mode}`;
      await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId, text: "deploy" });
      const opened = await recorder.until((e) => e.type === "request.opened");
      expect(opened).toMatchObject({
        requestType: "question",
        tool: "elicitation",
        summary: "Deploy settings\nEnvironment",
        questions: [
          { id: "environment", header: "Environment", options: [{ label: "staging" }, { label: "production" }], multiSelect: false, allowOther: false },
          { id: "features", header: "Features", options: [{ label: "cache" }, { label: "cdn" }], multiSelect: true, allowOther: false },
          { id: "confirm", header: "Really?", options: [{ label: "Yes" }, { label: "No" }], multiSelect: false, allowOther: false },
        ],
      });
      await expect(
        instance.adapter.respondToRequest(threadId, (opened as any).requestId, {
          behavior: "answer",
          message: "production; cdn; Yes",
          answers: [
            { id: "environment", selected: ["production"] },
            { id: "features", selected: ["cdn"] },
            { id: "confirm", selected: ["Yes"] },
          ],
        }),
      ).resolves.toBe("answered");
      await recorder.until((e) => e.type === "turn.completed");
      expect(JSON.parse(readFileSync(dump, "utf8")).decision).toEqual({
        action: "accept",
        content: { environment: "production", features: ["cdn"], confirm: true },
      });
      recorder.stop();
      await instance.dispose();
    }
  });

  it("declines a skipped elicitation and cancels one the turn outlives (ASK3)", async () => {
    const dump = join(scratch, "elicit-decline.json");
    process.env.FAKE_ACP_DUMP = dump;
    await create(GrokAgentDriver, "elicitation-form");
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-elicit-skip", text: "deploy" });
    const opened = await recorder.until((e) => e.type === "request.opened");
    await expect(instance.adapter.respondToRequest("t-elicit-skip", (opened as any).requestId, { behavior: "deny" })).resolves.toBe("rejected");
    await recorder.until((e) => e.type === "turn.completed");
    expect(JSON.parse(readFileSync(dump, "utf8")).decision).toEqual({ action: "decline" });
    recorder.stop();
    await instance.dispose();

    await create(GrokAgentDriver, "elicitation-form");
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-elicit-stop", text: "deploy" });
    await recorder.until((e) => e.type === "request.opened");
    await instance.adapter.interruptTurn("t-elicit-stop");
    expect(await recorder.until((e) => e.type === "request.resolved")).toMatchObject({ behavior: "deny", source: "system" });
    await recorder.until((e) => e.type === "turn.completed");
  });

  it("shows a URL elicitation as a link the owner opens, never fetches it, and accepts only after the explicit tap (ASK3)", async () => {
    const dump = join(scratch, "elicit-url.json");
    process.env.FAKE_ACP_DUMP = dump;
    await create(GrokAgentDriver, "elicitation-url");
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-elicit-url", text: "deploy" });
    const opened = await recorder.until((e) => e.type === "request.opened");
    expect(opened).toMatchObject({
      requestType: "question",
      questions: [{
        id: "url",
        question: "Sign in to the deploy service to continue\nhttps://example.com/authorize?state=abc",
        options: [{ label: "I opened the link", description: "https://example.com/authorize?state=abc" }],
        allowOther: false,
      }],
    });
    // nothing was fetched: the fake would have to be asked, and it never is
    // (the driver has no HTTP client for this; the card only shows text)
    await expect(
      instance.adapter.respondToRequest("t-elicit-url", (opened as any).requestId, {
        behavior: "answer",
        message: "I opened the link",
        answers: [{ id: "url", selected: ["I opened the link"] }],
      }),
    ).resolves.toBe("answered");
    await recorder.until((e) => e.type === "turn.completed");
    expect(JSON.parse(readFileSync(dump, "utf8")).decision).toEqual({ action: "accept" });
  });

  it("grok accepts the grok.com sign-in method that current CLI versions offer", async () => {
    process.env.FAKE_ACP_AUTH_METHODS = "grok.com";
    await create(GrokAgentDriver);
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-grok-current-auth", text: "go" });
    expect(await recorder.until((e) => e.type === "turn.completed")).toMatchObject({ ok: true });
  });

  it("grok fails closed when the CLI advertises no sign-in method it knows", async () => {
    process.env.FAKE_ACP_AUTH_METHODS = "api_key";
    await create(GrokAgentDriver);
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-grok-unknown-auth", text: "go" });
    expect(await recorder.until((e) => e.type === "turn.completed")).toMatchObject({ ok: false, stopReason: "auth_required" });
  });

  it("grok fails closed when the CLI advertises no cached_token (needs login)", async () => {
    await create(GrokAgentDriver, "no-auth");
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-auth", text: "go" });
    const done = await recorder.until((e) => e.type === "turn.completed");
    expect(done).toMatchObject({ ok: false, stopReason: "auth_required" });
    const err = recorder.events.find((e) => e.type === "runtime.error")!;
    expect(err.message).toMatch(/not signed in/);
  });

  it("grok local inject does not require grok.com login", async () => {
    process.env.FAKE_ACP_MODE = "no-auth";
    mkdirSync(join(scratch, ".grok"), { recursive: true });
    instance = await GrokAgentDriver.create({
      instanceId: "acp-test",
      displayName: "ACP Test",
      environment: { HOME: scratch, GROK_HOME: join(scratch, ".grok") },
      enabled: true,
      config: { cli: FAKE_CLI, fullAuto: false },
    });
    recorder = recordEvents(instance.adapter);
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(),
      threadId: "t-local-auth",
      text: "go",
      model: "omlx::MiniMax-M3-4bit",
    });
    const done = await recorder.until((e) => e.type === "turn.completed");
    expect(done).toMatchObject({ ok: true });
    expect(recorder.events.some((e) => e.type === "runtime.error")).toBe(false);
  });

  it("gemini proceeds through a missing auth method (lenient login)", async () => {
    await create(GeminiAgentDriver, "no-auth");
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-lenient", text: "go" });
    const done = await recorder.until((e) => e.type === "turn.completed");
    expect(done).toMatchObject({ ok: true });
    expect(recorder.events.some((e) => e.provider === "geminiAgent")).toBe(true);
  });

  it("starts Gemini CLI on its stable ACP surface", async () => {
    const dump = join(scratch, "gemini-acp.json");
    process.env.FAKE_ACP_DUMP = dump;
    await create(GeminiAgentDriver);
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-gemini-acp", text: "go", model: "gemini-test" });
    await recorder.until((e) => e.type === "turn.completed");

    const argv = JSON.parse(readFileSync(dump, "utf8")).argv as string[];
    expect(argv).toEqual(["--acp", "-m", "gemini-test"]);
    expect(argv).not.toContain("--experimental-acp");
  });

  it("rejects a second turn while one is in flight", async () => {
    await create(GrokAgentDriver, "hang");
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-busy", text: "one" });
    await recorder.until((e) => e.type === "session.started");
    await expect(instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-busy", text: "two" })).rejects.toThrow(/already running/);
    await instance.adapter.interruptTurn("t-busy");
    await recorder.until((e) => e.type === "turn.completed");
  });

  it("interrupt settles a hung turn as cancelled", async () => {
    await create(GrokAgentDriver, "hang");
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-int", text: "go" });
    await recorder.until((e) => e.type === "session.started");
    await instance.adapter.interruptTurn("t-int");
    const done = await recorder.until((e) => e.type === "turn.completed");
    expect(done).toMatchObject({ type: "turn.completed" });
  });

  // An agent that streams part of an answer and then goes silent forever
  // never answers session/prompt, which has no wall-clock deadline (a long
  // answer legitimately streams for minutes). Before the prompt idle guard
  // the only thing that ended the turn was the server's 20-minute stall
  // watchdog, so the bot sat busy for twenty minutes and then reported "no
  // activity" rather than naming the engine that stopped talking.
  // 0.1.61: silence is judged once, by the thread's silence watch on the
  // owner's setting (20 minutes, or the room's). The engine-level guard no
  // longer cuts a quiet turn at 3 minutes; it stays available as a knob.
  it("leaves a quiet turn to the thread's silence watch unless the idle knob is set", () => {
    delete process.env.MURAGE_ACP_PROMPT_IDLE_MS;
    expect(acpPromptIdleTimeoutMs()).toBe(0);
    process.env.MURAGE_ACP_PROMPT_IDLE_MS = "150";
    expect(acpPromptIdleTimeoutMs()).toBe(150);
  });

  it("fails a turn whose agent goes silent mid-answer, and kills the wedged child", async () => {
    process.env.MURAGE_ACP_PROMPT_IDLE_MS = "150";
    await create(GrokAgentDriver, "stall-after-text");
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-stall", text: "go" });

    const done = await recorder.until((e) => e.type === "turn.completed");
    expect(done).toMatchObject({ ok: false, stopReason: "rpc_error" });
    // the chunk it did stream reached the transcript before the silence
    expect(recorder.events.some((e) => e.type === "content.delta")).toBe(true);
    const error = recorder.events.find((e) => e.type === "runtime.error") as { message?: string } | undefined;
    expect(error?.message).toMatch(/went silent/i);
    // The line is shown in the chat: it names the engine as Settings does (the
    // instance's name) and never an environment variable, a millisecond
    // figure or the driver's internal kind.
    expect(error?.message).toBe("ACP Test went silent for 1 second with no tool running, so the turn was stopped.");
    expect(instance.adapter.hasSession("t-stall")).toBe(false);
  });

  // The deadline restarts on traffic in either direction, so a card nobody
  // has answered yet must never read as an unresponsive agent: the engine is
  // silent because it is waiting for the person, and the guard would other-
  // wise fail the turn out from under their cursor.
  it("the prompt idle guard does not expire an agent while a person is answering a card", async () => {
    process.env.MURAGE_ACP_PROMPT_IDLE_MS = "150";
    await create(GrokAgentDriver, "permission");
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(),
      threadId: "t-stall-ask",
      text: "go",
      integrations: {
        localComputer: { command: process.execPath, args: [IDLE_MCP, "mcp"], env: {}, platform: "linux", scope: "local-computer" },
      },
    });
    const opened = await recorder.until((e) => e.type === "request.opened");
    await new Promise((resolve) => setTimeout(resolve, 600));
    expect(recorder.events.some((e) => e.type === "turn.completed")).toBe(false);

    await instance.adapter.respondToRequest("t-stall-ask", (opened as any).requestId, { behavior: "allow" });
    const done = await recorder.until((e) => e.type === "turn.completed");
    expect(done).toMatchObject({ ok: true });
    expect(recorder.events.some((e) => e.type === "runtime.error")).toBe(false);
  });

  // MOCA-260 (upstream #1920): a quiet `sleep` or build sends nothing while
  // it runs, and the guard used to stop the turn as if the agent had hung.
  // The guard is armed when the prompt is written, before the agent can report its tool: that first round trip
  // (pipe, the fake's event loop, the reply) is guarded silence with no tool running, and on a loaded macOS runner
  // it passed 150 ms. The window leaves it 1 s; the tool still outlasts three whole windows of silence.
  it("does not expire an agent while a tool it started is still running", async () => {
    process.env.MURAGE_ACP_PROMPT_IDLE_MS = "1000";
    process.env.FAKE_ACP_TOOL_MS = "3500";
    try {
      await create(GrokAgentDriver, "slow-tool");
      await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-slow-tool", text: "go" });
      expect(await recorder.until((e) => e.type === "turn.completed")).toMatchObject({ ok: true });
      expect(recorder.events.some((e) => e.type === "runtime.error")).toBe(false);
      expect(recorder.events.find((e) => e.type === "item.completed" && (e as { itemType?: string }).itemType === "tool")).toMatchObject({ ok: true });
    } finally {
      delete process.env.FAKE_ACP_TOOL_MS;
    }
  });

  it("still fails an agent that goes silent once its tool has finished", async () => {
    process.env.MURAGE_ACP_PROMPT_IDLE_MS = "150";
    await create(GrokAgentDriver, "stall-after-tool");
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-stall-tool", text: "go" });
    expect(await recorder.until((e) => e.type === "turn.completed")).toMatchObject({ ok: false, stopReason: "rpc_error" });
    expect((recorder.events.find((e) => e.type === "runtime.error") as { message?: string } | undefined)?.message).toMatch(/no tool running/i);
    expect(instance.adapter.hasSession("t-stall-tool")).toBe(false);
  });

  // The guard waits while a tool runs (upstream #1920); an engine that never
  // reports the tool finished must still end the turn at the tool cap.
  it("ends the turn when a tool never reports finished, at the tool-running cap", async () => {
    process.env.MURAGE_ACP_PROMPT_IDLE_MS = "100";
    process.env.MURAGE_ACP_TOOL_MAX_MS = "450";
    process.env.FAKE_ACP_TOOL_NEVER_FINISHES = "1";
    try {
      await create(GrokAgentDriver, "stall-after-tool");
      await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-tool-cap", text: "go" });
      expect(await recorder.until((e) => e.type === "turn.completed")).toMatchObject({ ok: false, stopReason: "rpc_error" });
      expect((recorder.events.find((e) => e.type === "runtime.error") as { message?: string } | undefined)?.message)
        .toMatch(/tool running .* without a word/i);
      expect(instance.adapter.hasSession("t-tool-cap")).toBe(false);
    } finally {
      delete process.env.MURAGE_ACP_TOOL_MAX_MS;
      delete process.env.FAKE_ACP_TOOL_NEVER_FINISHES;
    }
  }, 15_000);

  // An end_turn with nothing to show for it used to complete ok:true, so the
  // person's message went unanswered with no error card, Inbox item or
  // incident (upstream #1623).
  it("an end_turn with no reply, image or tool result is a failed turn with a plain reason", async () => {
    await create(GrokAgentDriver, "empty-reply");
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-empty", text: "go" });
    const done = await recorder.until((e) => e.type === "turn.completed");
    expect(done).toMatchObject({ ok: false, stopReason: "empty_turn" });
    expect((recorder.events.find((e) => e.type === "runtime.error") as { message?: string } | undefined)?.message)
      .toMatch(/finished without a reply, an image or a tool result/);
  });

  it("reasoning with no answer is a lost turn, not a success", async () => {
    // a provider that never leaves its thinking stream: thought chunks
    // stream, the engine still answers end_turn
    await create(GrokAgentDriver, "reasoning-only");
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-reasoning", text: "go" });
    const done = await recorder.until((e) => e.type === "turn.completed");
    expect(done).toMatchObject({ ok: false, stopReason: "empty_turn" });
    expect(recorder.events.some((e) => e.type === "content.delta" && (e as any).streamKind === "reasoning_text")).toBe(true);
    expect(recorder.events.some((e) => e.type === "item.completed")).toBe(false);
  });

  it("an end_turn with only an image is still a success", async () => {
    await create(GrokAgentDriver, "image");
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-image-only", text: "go" });
    const done = await recorder.until((e) => e.type === "turn.completed");
    expect(done).toMatchObject({ ok: true, stopReason: null });
    expect(recorder.events.some((e) => e.type === "runtime.error")).toBe(false);
  });

  it("cancellation-close regression: exit on cancellation is not an unexpected failure", async () => {
    await create(GrokAgentDriver, "exit-on-cancel");
    const threadId = "t-cancel-close";
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId, text: "fixture only" });
    await recorder.until(event => event.type === "content.delta" && event.delta === "fixture cancellation ready");
    const started = performance.now();
    await instance.adapter.interruptTurn(threadId);
    const done = await recorder.until(event => event.type === "turn.completed", 4000);
    const raw = readFileSync(join(NATIVE_DIR, `${threadId}.ndjson`), "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line));
    expect(raw.some(row => row.dir === "out" && row.msg.method === "session/cancel")).toBe(true);
    const errors = recorder.events.filter(event => event.type === "runtime.error");
    console.log(JSON.stringify({ cancellationCloseObserved: { elapsedMs: Math.round(performance.now() - started), terminal: done.type === "turn.completed" ? { ok: done.ok, stopReason: done.stopReason } : null, runtimeErrors: errors.length, cancelRequestRecorded: true } }));
    expect(done).toMatchObject({ ok: true, stopReason: "cancelled" });
    expect(errors).toEqual([]);
    expect(recorder.events.filter(event => event.type === "turn.completed")).toHaveLength(1);
    expect(instance.adapter.hasSession(threadId)).toBe(false);
  });

  // U24 design R4: the cancel grace is armed once. An engine that never answers session/cancel is killed ACP_CANCEL_GRACE_MS
  // after the FIRST Stop; a second Stop re-sends the cancel and does not restart the grace.
  it("a repeated Stop does not postpone the kill: the turn settles at the grace from the first Stop", async () => {
    await create(GrokAgentDriver, "cancel-ignore");
    const threadId = "t-cancel-repeat";
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId, text: "fixture only" });
    await recorder.until(event => event.type === "content.delta" && event.delta === "fixture cancellation ready");
    const started = performance.now();
    const first = instance.adapter.interruptTurn(threadId).catch(() => undefined);
    await new Promise<void>((resolve) => setTimeout(resolve, 3_000));
    const second = instance.adapter.interruptTurn(threadId).catch(() => undefined);
    const done = await recorder.until(event => event.type === "turn.completed", 9_000);
    const elapsedMs = Math.round(performance.now() - started);
    expect(done).toMatchObject({ ok: true, stopReason: "cancelled" });
    expect(elapsedMs).toBeGreaterThan(4_000);
    expect(elapsedMs).toBeLessThan(7_000); // a restarted grace would end at 8 s
    const raw = readFileSync(join(NATIVE_DIR, `${threadId}.ndjson`), "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line));
    expect(raw.filter(row => row.dir === "out" && row.msg?.method === "session/cancel")).toHaveLength(2);
    await Promise.all([first, second]);
    expect(instance.adapter.hasSession(threadId)).toBe(false);
  });

  it("a prompt rejected after Stop sent session/cancel settles as a cancellation, not an engine error", async () => {
    await create(GrokAgentDriver, "cancel-reject");
    const threadId = `t-cancel-reject-${Date.now()}`;
    const { turnId } = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId, text: "fixture only" });
    await recorder.until(event => event.type === "content.delta" && event.delta === "fixture cancellation ready");
    await instance.adapter.interruptTurn(threadId);
    const done = await recorder.until(event => event.type === "turn.completed", 4000);
    expect(done).toMatchObject({ turnId, ok: true, stopReason: "cancelled" });
    expect(recorder.events.filter(event => event.type === "runtime.error")).toEqual([]);
    // The rejection reached the driver after session/cancel and before the
    // turn settled: the cancellation is not the grace timer winning a race.
    const rows = readFileSync(join(NATIVE_DIR, `${threadId}.ndjson`), "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line));
    const cancelAt = rows.findIndex(row => row.dir === "out" && row.msg?.method === "session/cancel");
    const rejectedAt = rows.findIndex(row => row.dir === "lifecycle" && row.msg?.event === "rpc_rejected" && row.msg?.method === "session/prompt");
    const settledAt = rows.findIndex(row => row.dir === "lifecycle" && row.msg?.event === "turn_settled");
    expect(cancelAt).toBeGreaterThan(-1);
    expect(rejectedAt).toBeGreaterThan(cancelAt);
    expect(settledAt).toBeGreaterThan(rejectedAt);
  });

  it("a prompt that ends with another stop reason after Stop settles as a cancellation, not an engine error", async () => {
    await create(GrokAgentDriver, "cancel-other-reason");
    const threadId = `t-cancel-other-${Date.now()}`;
    const { turnId } = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId, text: "fixture only" });
    await recorder.until(event => event.type === "content.delta" && event.delta === "fixture cancellation ready");
    await instance.adapter.interruptTurn(threadId);
    const done = await recorder.until(event => event.type === "turn.completed", 4000);
    expect(done).toMatchObject({ turnId, ok: true, stopReason: "cancelled" });
    expect(recorder.events.filter(event => event.type === "runtime.error")).toEqual([]);
    // The result reached the driver after session/cancel and before the turn
    // settled: the cancellation is not the grace timer winning a race.
    const rows = readFileSync(join(NATIVE_DIR, `${threadId}.ndjson`), "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line));
    const cancelAt = rows.findIndex(row => row.dir === "out" && row.msg?.method === "session/cancel");
    const resultAt = rows.findIndex(row => row.dir === "in" && row.msg?.result?.stopReason === "refusal");
    const settledAt = rows.findIndex(row => row.dir === "lifecycle" && row.msg?.event === "turn_settled");
    expect(cancelAt).toBeGreaterThan(-1);
    expect(resultAt).toBeGreaterThan(cancelAt);
    expect(settledAt).toBeGreaterThan(resultAt);
  });

  it("a Stop the engine answers with end_turn and nothing to show is the person's stop, never \"finished without a reply\"", async () => {
    // OpenCode answers session/cancel by ending the prompt with end_turn, not cancelled (upstream 4463ba7be).
    const rpcFile = join(scratch, "cancel-end-turn.json");
    process.env.FAKE_ACP_RPC_DUMP = rpcFile;
    await create(GrokAgentDriver, "cancel-end-turn");
    const threadId = `t-cancel-end-turn-${Date.now()}`;
    const { turnId } = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId, text: "fixture only" });
    await vi.waitFor(() => expect(JSON.parse(readFileSync(rpcFile, "utf8"))).toContain("session/prompt"), { timeout: 4000 });
    await instance.adapter.interruptTurn(threadId);
    const done = await recorder.until(event => event.type === "turn.completed", 4000);
    expect(done).toMatchObject({ turnId, ok: true, stopReason: "cancelled" });
    expect(recorder.events.filter(event => event.type === "runtime.error")).toEqual([]);
    const rows = readFileSync(join(NATIVE_DIR, `${threadId}.ndjson`), "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line));
    const cancelAt = rows.findIndex(row => row.dir === "out" && row.msg?.method === "session/cancel");
    const resultAt = rows.findIndex(row => row.dir === "in" && row.msg?.result?.stopReason === "end_turn");
    const settledAt = rows.findIndex(row => row.dir === "lifecycle" && row.msg?.event === "turn_settled");
    expect(cancelAt).toBeGreaterThan(-1);
    expect(resultAt).toBeGreaterThan(cancelAt);
    // settled by the end_turn answer, not by the grace timer winning a race
    expect(settledAt).toBeGreaterThan(resultAt);
  });

  // The cancel guards are deliberately broad. `interruptTurn` is one call for
  // every interrupter: a user's Stop, the stall watchdog (server/index.ts
  // ~2507) and a provider-settings change (~512) all reach it identically, and
  // the driver records the requested stop as `unspecified` precisely because it
  // cannot tell them apart. A turn that was interrupted is a cancellation
  // whoever interrupted it — reporting it as an engine error would be the same
  // false failure these guards exist to remove.
  it("an interrupt Murage raised itself settles as a cancellation, exactly as a user's Stop does", async () => {
    await create(GrokAgentDriver, "cancel-other-reason");
    const threadId = `t-cancel-watchdog-${Date.now()}`;
    const { turnId } = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId, text: "fixture only" });
    await recorder.until(event => event.type === "content.delta" && event.delta === "fixture cancellation ready");
    // The exact call the stall watchdog and the provider-connection subscriber
    // make: no argument tells the driver a user asked for this.
    await instance.adapter.interruptTurn(threadId);
    const done = await recorder.until(event => event.type === "turn.completed", 4000);
    expect(done).toMatchObject({ turnId, ok: true, stopReason: "cancelled" });
    expect(recorder.events.filter(event => event.type === "runtime.error")).toEqual([]);
    const rows = readFileSync(join(NATIVE_DIR, `${threadId}.ndjson`), "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line));
    // Nothing in the driver's own record names an initiator, so the guard that
    // reads `cancelRequested` cannot be narrowed to a user's Stop without
    // losing the watchdog and settings-change interrupts entirely.
    expect(rows.find(row => row.dir === "lifecycle" && row.msg?.event === "stop_requested")?.msg)
      .toMatchObject({ reason: "unspecified" });
  });

  const engineStderrRecords = (threadId: string) =>
    readFileSync(join(NATIVE_DIR, `${threadId}.ndjson`), "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { dir: string; msg: Record<string, any> })
      .filter((row) => row.msg?.engineStderr !== undefined);

  // ql2 sink fold (MurageMain ruling 11-06, one sink allowlist): engine stderr is free text, so the record keeps its stop reason,
  // how many lines and whether it was cut, never the lines (was: the last 100 redacted lines)
  it("an engine failure writes one bounded stderr record to the native log: its counts, never its lines", async () => {
    await create(GrokAgentDriver, "stderr-rpc-error");
    const threadId = `t-stderr-rpc-error-${Date.now()}`;
    const { turnId } = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId, text: "fixture only" });
    expect(await recorder.until(event => event.type === "turn.completed")).toMatchObject({ turnId, ok: false, stopReason: "rpc_error" });
    await instance.adapter.awaitTurnTeardown!(threadId, turnId);
    const records = engineStderrRecords(threadId);
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ dir: "in", msg: { engineStderr: { stopReason: "rpc_error", truncated: true } } });
    expect(records[0].msg.engineStderr.lineCount).toBeGreaterThan(1);
    expect(records[0].msg.engineStderr.lineCount).toBeLessThanOrEqual(100);
    expect(Object.hasOwn(records[0].msg.engineStderr, "lines")).toBe(false);
    const encoded = JSON.stringify(records[0]);
    expect(encoded).not.toMatch(/\\u001b|SYNTHETICKEYCANARY|STDERR_EVICTED_FIRST_LINE|STDERR_LAST_LINE|auth header/);
    expect(Buffer.byteLength(encoded)).toBeLessThanOrEqual(16 * 1024);
  });

  it("an engine exit before the prompt result also keeps its stderr in the native log", async () => {
    await create(GrokAgentDriver, "exit-with-ansi");
    const threadId = `t-stderr-exit-${Date.now()}`;
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId, text: "fixture only" });
    expect(await recorder.until(event => event.type === "turn.completed")).toMatchObject({ ok: false, stopReason: "exit_before_result" });
    const records = engineStderrRecords(threadId);
    expect(records).toHaveLength(1);
    expect(records[0].msg.engineStderr).toMatchObject({ stopReason: "exit_before_result", truncated: false });
    // ql2 sink fold (was: its lines held STDERR_VISIBLE_END): the record counts the lines and writes none
    expect(records[0].msg.engineStderr.lineCount).toBeGreaterThan(0);
    expect(JSON.stringify(records[0])).not.toMatch(/\\u001b|SYNTHETICKEYCANARY|STDERR_VISIBLE_END/);
  });

  it("a successful turn keeps its stderr out of the native log", async () => {
    await create(GrokAgentDriver, "stderr-happy");
    const threadId = `t-stderr-happy-${Date.now()}`;
    const { turnId } = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId, text: "fixture only" });
    expect(await recorder.until(event => event.type === "turn.completed")).toMatchObject({ turnId, ok: true });
    await instance.adapter.awaitTurnTeardown!(threadId, turnId);
    expect(engineStderrRecords(threadId)).toEqual([]);
  });

  it("Fuigo retry progress arrives as reasoning and never joins the answer", async () => {
    await create(GrokAgentDriver, "retry-status-thought");
    const { turnId } = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-retry-status-thought", text: "fixture only" });
    expect(await recorder.until(event => event.type === "turn.completed")).toMatchObject({ turnId, ok: true, stopReason: null });
    const stream = (kind: "assistant_text" | "reasoning_text") =>
      recorder.events.flatMap(event => event.type === "content.delta" && event.streamKind === kind ? [event.delta] : []).join("");
    expect(stream("reasoning_text")).toBe("Retrying the model (1/2): empty response from model (reasoning_only)\n\nfixture reasoning");
    expect(stream("assistant_text")).toBe("fixture final answer");
    expect(recorder.events.flatMap(event => event.type === "item.completed" && event.itemType === "assistant_text" ? [event.text] : [])).toEqual(["fixture final answer"]);
    expect(recorder.events.some(event => event.type === "runtime.error")).toBe(false);
  });

  it("ACP plan updates arrive as whole plans, never as answer text", async () => {
    await create(GrokAgentDriver, "plan");
    const { turnId } = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-plan", text: "fixture only" });
    expect(await recorder.until(event => event.type === "turn.completed")).toMatchObject({ turnId, ok: true });
    const plans = recorder.events.flatMap(event => event.type === "plan.updated" ? [event] : []);
    expect(plans.map(event => event.entries)).toEqual([
      [
        { content: "Read the folder", status: "in_progress" },
        { content: "Fix the bug", status: "pending" },
      ],
      [
        { content: "Read the folder", status: "completed" },
        { content: "Fix the bug", status: "in_progress" },
        { content: "Report back", status: "pending" },
      ],
    ]);
    expect(plans.every(event => event.turnId === turnId && event.threadId === "t-plan")).toBe(true);
    const answer = recorder.events.flatMap(event => event.type === "item.completed" && event.itemType === "assistant_text" ? [event.text] : []);
    expect(answer).toEqual(["fixture plan answer"]);
  });

  it("close-confirmed stop: interruptTurn resolves only after the ACP child has exited", async () => {
    const pidFile = join(scratch, "acp.pid");
    process.env.FAKE_ACP_PID_FILE = pidFile;
    process.env.FAKE_ACP_TERM = "linger";
    process.env.FAKE_ACP_TERM_MS = "400";
    await create(GrokAgentDriver, "cancel-ack");
    const threadId = "t-close-confirmed";
    const { turnId } = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId, text: "fixture only" });
    await recorder.until((e) => e.type === "content.delta" && e.delta === "fixture cancellation ready");
    const pid = Number(readFileSync(pidFile, "utf8"));
    expect(processAlive(pid)).toBe(true);
    // The agent acknowledges the cancel at once; the child keeps running until
    // it is terminated. Returning here used to hand its workspace away early.
    await expect(instance.adapter.interruptTurn(threadId)).resolves.toEqual({ closeConfirmed: true });
    expect(processAlive(pid)).toBe(false);
    expect(recorder.events.filter((e) => e.type === "turn.completed")).toEqual([
      expect.objectContaining({ turnId, ok: true, stopReason: "cancelled" }),
    ]);
    await expect(instance.adapter.awaitTurnTeardown!(threadId, turnId)).resolves.toEqual({ closeConfirmed: true });
  });

  it("close-confirmed stop: a child still alive at the deadline stays owned", async () => {
    const pidFile = join(scratch, "acp.pid");
    process.env.FAKE_ACP_PID_FILE = pidFile;
    process.env.FAKE_ACP_TERM = "ignore";
    process.env.MURAGE_PROVIDER_CLOSE_MS = "300";
    await create(GrokAgentDriver, "cancel-ack");
    const threadId = "t-close-unconfirmed";
    const { turnId } = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId, text: "fixture only" });
    await recorder.until((e) => e.type === "content.delta" && e.delta === "fixture cancellation ready");
    const pid = Number(readFileSync(pidFile, "utf8"));
    try {
      if (process.platform === "win32") {
        // taskkill /T /F cannot be intercepted by the child: the real Windows
        // route ends it, so the stop is confirmed there.
        await expect(instance.adapter.interruptTurn(threadId)).resolves.toEqual({ closeConfirmed: true });
        return;
      }
      await expect(instance.adapter.interruptTurn(threadId)).rejects.toMatchObject({
        code: "provider_stop_unconfirmed",
        stopResult: { closeConfirmed: false, reason: "timeout" },
      });
      expect(recorder.events.filter((e) => e.type === "turn.completed")).toHaveLength(1);
      expect(instance.adapter.hasSession(threadId)).toBe(false);
      expect(processAlive(pid)).toBe(true);
      await expect(instance.adapter.awaitTurnTeardown!(threadId, turnId)).resolves.toEqual({
        closeConfirmed: false,
        reason: "timeout",
      });
      process.kill(pid, "SIGKILL");
      // the child stayed tracked, so its late close is still observed
      await expect(instance.adapter.awaitTurnTeardown!(threadId, turnId)).resolves.toEqual({ closeConfirmed: true });
    } finally {
      if (processAlive(pid)) process.kill(pid, "SIGKILL");
    }
  });

  it("close-confirmed stop: awaitTurnTeardown follows the exact turn's child, not a newer one", async () => {
    const pidFile = join(scratch, "acp.pid");
    process.env.FAKE_ACP_PID_FILE = pidFile;
    await create();
    const threadId = "t-teardown-generation";
    const first = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId, text: "hi" });
    await recorder.until((e) => e.type === "turn.completed" && e.turnId === first.turnId);
    const firstPid = Number(readFileSync(pidFile, "utf8"));
    await expect(instance.adapter.awaitTurnTeardown!(threadId, first.turnId)).resolves.toEqual({ closeConfirmed: true });
    expect(processAlive(firstPid)).toBe(false);

    process.env.FAKE_ACP_MODE = "cancel-ack";
    const second = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId, text: "again" });
    await recorder.until((e) => e.type === "content.delta" && e.turnId === second.turnId);
    const secondPid = Number(readFileSync(pidFile, "utf8"));
    expect(secondPid).not.toBe(firstPid);
    // The closed older generation is confirmed without waiting on, or
    // vouching for, the live replacement.
    await expect(instance.adapter.awaitTurnTeardown!(threadId, first.turnId)).resolves.toEqual({ closeConfirmed: true });
    expect(processAlive(secondPid)).toBe(true);
    await expect(instance.adapter.interruptTurn(threadId)).resolves.toEqual({ closeConfirmed: true });
    expect(processAlive(secondPid)).toBe(false);
  });

  const lifecycleRows = (threadId: string) =>
    readFileSync(join(NATIVE_DIR, `${threadId}.ndjson`), "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { dir: string; msg: Record<string, any> })
      .filter((row) => row.dir === "lifecycle")
      .map((row) => row.msg);

  // meetgreet 1.0.19 (item 2): every engine_lifecycle event carried appVersion:null and engineVersion:null.
  it("lifecycle diagnostics name the app build and the engine's initialize version", async () => {
    vi.stubEnv("MURAGE_APP_VERSION", "1.0.19");
    vi.stubEnv("FAKE_ACP_AGENT_VERSION", "9.8.7");
    try {
      await create();
      const first = `t-lifecycle-versions-a-${Date.now()}`;
      const one = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: first, text: "fixture only" });
      await recorder.until((e) => e.type === "turn.completed" && e.turnId === one.turnId);
      await expect(instance.adapter.awaitTurnTeardown!(first, one.turnId)).resolves.toEqual({ closeConfirmed: true });
      const rows = lifecycleRows(first);
      expect(rows.length).toBeGreaterThan(3);
      expect(rows.every((row) => row.appVersion === "1.0.19")).toBe(true);
      // from the initialize answer on, the engine's own version
      const answered = rows.findIndex((row) => row.event === "rpc_requested" && row.method !== "initialize");
      expect(answered).toBeGreaterThan(0);
      expect(rows.slice(answered).every((row) => row.engineVersion === "9.8.7")).toBe(true);
      // a later engine of the same driver carries it from its first event (no probe per turn)
      const second = `t-lifecycle-versions-b-${Date.now()}`;
      const two = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: second, text: "fixture only" });
      await recorder.until((e) => e.type === "turn.completed" && e.turnId === two.turnId);
      await expect(instance.adapter.awaitTurnTeardown!(second, two.turnId)).resolves.toEqual({ closeConfirmed: true });
      const later = lifecycleRows(second);
      expect(later[0]).toMatchObject({ event: "spawn_requested", appVersion: "1.0.19", engineVersion: "9.8.7" });
    } finally { vi.unstubAllEnvs(); vi.stubEnv("FAKE_ACP_MCP_READY", "1"); vi.stubEnv("FAKE_ACP_MCP_LIST", "all:ready"); }
  });

  it("lifecycle diagnostics: a completed turn traces one generation from spawn to close", async () => {
    await create();
    const threadId = `t-lifecycle-complete-${Date.now()}`;
    const { turnId } = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId, text: "LIFECYCLE_PROMPT_CANARY" });
    await recorder.until((e) => e.type === "turn.completed");
    await expect(instance.adapter.awaitTurnTeardown!(threadId, turnId)).resolves.toEqual({ closeConfirmed: true });
    const rows = lifecycleRows(threadId);
    const events = rows.map((row) => row.event);
    expect(events[0]).toBe("spawn_requested");
    expect(rows.filter((row) => row.event === "rpc_requested").map((row) => row.method)).toEqual(
      expect.arrayContaining(["initialize", "session/new", "session/prompt"]),
    );
    const at = (name: string) => events.indexOf(name);
    expect(at("spawned")).toBeGreaterThan(-1);
    expect(at("turn_settled")).toBeLessThan(at("stop_requested"));
    expect(at("stop_requested")).toBeLessThan(at("stop_route"));
    expect(at("stop_route")).toBeLessThan(at("closed"));
    expect(rows[at("turn_settled")]).toMatchObject({ reason: "turn_complete", settled: true, promptSent: true, cancelRequested: false });
    expect(rows[at("stop_requested")]).toMatchObject({ reason: "turn_complete" });
    // Windows engine turns run in their own job when the addon can make one (engineJob), and stop through it.
    expect(rows[at("stop_route")]).toMatchObject({
      route: process.platform !== "win32" ? "posix_group_sigterm" : engineJob() ? "windows_job" : "windows_taskkill",
      result: "requested",
    });
    const closed = rows[at("closed")];
    expect(closed).toMatchObject({ settled: true, pendingMethods: [], pendingCount: 0, pid: rows[at("spawned")].pid });
    expect(closed).toHaveProperty("code");
    expect(closed).toHaveProperty("signal");
    expect(typeof closed.code === "number" || typeof closed.signal === "string").toBe(true);
    expect(new Set(rows.map((row) => row.processGeneration)).size).toBe(1);
    expect(rows.every((row) => row.type === "engine_lifecycle" && row.schema === 1 && row.turnId === turnId && row.driver === "grokAgent")).toBe(true);
    const sequences = rows.map((row) => row.sequence);
    expect([...sequences].sort((a, b) => a - b)).toEqual(sequences);
    expect(JSON.stringify(rows)).not.toContain("LIFECYCLE_PROMPT_CANARY");
  });

  it("lifecycle diagnostics: an unsolicited close is recorded before settlement with no stop request", async () => {
    await create(GrokAgentDriver, "exit-on-prompt");
    const threadId = `t-lifecycle-unsolicited-${Date.now()}`;
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId, text: "fixture only" });
    await recorder.until((e) => e.type === "turn.completed");
    const rows = lifecycleRows(threadId);
    const events = rows.map((row) => row.event);
    const closedAt = events.indexOf("closed");
    expect(closedAt).toBeGreaterThan(-1);
    expect(events.slice(0, closedAt)).not.toContain("stop_requested");
    expect(events.indexOf("turn_settled")).toBeGreaterThan(closedAt);
    expect(rows[closedAt]).toMatchObject({
      code: process.platform === "win32" ? 1073807364 : 4,
      signal: null,
      settled: false,
      cancelRequested: false,
      promptSent: true,
      pendingMethods: ["session/prompt"],
      pendingCount: 1,
    });
    expect(rows.find((row) => row.event === "turn_settled")).toMatchObject({ reason: "turn_failure" });
    // later cleanup appends; it does not rewrite the close. A Windows job still ends (and confirms empty) whatever the root left in it.
    // The job route records its result only once stopWindowsJob has confirmed the job empty (procs.ts killCliTree), which can land
    // after turn.completed, so wait for that row before reading the outcome instead of reading the file at turn.completed.
    await expect.poll(() => lifecycleRows(threadId).some((row) => row.event === "stop_route_result"), { timeout: 10_000 }).toBe(true);
    expect(rows).toEqual(lifecycleRows(threadId).slice(0, rows.length));
    expect(lifecycleRows(threadId).filter((row) => row.event === "stop_route_result").at(-1)).toMatchObject(
      process.platform === "win32" && engineJob() ? { route: "windows_job", result: "succeeded" } : { route: "already_exited" },
    );
  });

  it("lifecycle diagnostics: a requested cancel is recorded before the close it preceded", async () => {
    await create(GrokAgentDriver, "exit-on-cancel");
    const threadId = `t-lifecycle-cancel-${Date.now()}`;
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId, text: "fixture only" });
    await recorder.until((e) => e.type === "content.delta" && e.delta === "fixture cancellation ready");
    await expect(instance.adapter.interruptTurn(threadId)).resolves.toEqual({ closeConfirmed: true });
    const rows = lifecycleRows(threadId);
    const events = rows.map((row) => row.event);
    const stopAt = events.indexOf("stop_requested");
    const closedAt = events.indexOf("closed");
    expect(stopAt).toBeGreaterThan(-1);
    expect(stopAt).toBeLessThan(closedAt);
    expect(rows[stopAt]).toMatchObject({ reason: "unspecified", cancelRequested: true, settled: false });
    expect(rows[closedAt]).toMatchObject({ cancelRequested: true, settled: false, pendingMethods: ["session/prompt"], pendingCount: 1 });
  });

  it("lifecycle diagnostics: an RPC rejection is attributed to its pending method before close", async () => {
    await create(GrokAgentDriver, "rpc-error:session/new");
    const threadId = `t-lifecycle-rejected-${Date.now()}`;
    const { turnId } = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId, text: "fixture only" });
    await recorder.until((e) => e.type === "turn.completed");
    await instance.adapter.awaitTurnTeardown!(threadId, turnId);
    const rows = lifecycleRows(threadId);
    const rejectedAt = rows.findIndex((row) => row.event === "rpc_rejected");
    expect(rows[rejectedAt]).toMatchObject({ method: "session/new", rpcCode: -32603, httpStatus: 500 });
    expect(typeof rows[rejectedAt].rpcId).toBe("number");
    expect(rejectedAt).toBeLessThan(rows.findIndex((row) => row.event === "closed"));
    expect(rows.find((row) => row.event === "turn_settled")).toMatchObject({ reason: "turn_failure" });
    expect(JSON.stringify(rows)).not.toMatch(/fake-private|fake-secret|billing\.invalid|Internal error/);
  });

  it("lifecycle diagnostics: a rejection with an unknown RPC id names no method", async () => {
    await create(GrokAgentDriver, "unknown-rpc-error");
    const threadId = `t-lifecycle-unknown-id-${Date.now()}`;
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId, text: "fixture only" });
    await recorder.until((e) => e.type === "turn.completed");
    const rejected = lifecycleRows(threadId).filter((row) => row.event === "rpc_rejected");
    expect(rejected).toHaveLength(1);
    expect(rejected[0]).toMatchObject({ rpcCode: -32603, httpStatus: 500 });
    expect(rejected[0]).not.toHaveProperty("method");
    expect(rejected[0]).not.toHaveProperty("rpcId");
    expect(JSON.stringify(rejected)).not.toContain("fake-secret-canary");
  });

  it("lifecycle diagnostics: consecutive children on one thread keep distinct generations", async () => {
    await create();
    const threadId = `t-lifecycle-generations-${Date.now()}`;
    for (const text of ["one", "two"]) {
      const { turnId } = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId, text });
      await recorder.until((e) => e.type === "turn.completed" && e.turnId === turnId);
      await expect(instance.adapter.awaitTurnTeardown!(threadId, turnId)).resolves.toEqual({ closeConfirmed: true });
    }
    const rows = lifecycleRows(threadId);
    const generations = [...new Set(rows.map((row) => row.processGeneration))];
    expect(generations).toHaveLength(2);
    for (const generation of generations) {
      const own = rows.filter((row) => row.processGeneration === generation);
      expect(own.filter((row) => row.event === "closed")).toHaveLength(1);
      expect(new Set(own.map((row) => row.turnId)).size).toBe(1);
    }
  });

  it.each(["string", "object"])("terminal compatibility: reasoning-only %s data is visible and classified without invented HTTP status", async shape => {
    await create(GrokAgentDriver, `reasoning-only:${shape}`);
    const threadId = `t-reasoning-${shape}`, { turnId } = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId, text: "fixture only" });
    const done = await recorder.until(event => event.type === "turn.completed");
    expect(done).toMatchObject({ ok: false, stopReason: "rpc_error" });
    const error = recorder.events.find(event => event.type === "runtime.error");
    expect(error).toMatchObject({ message: shape === "string" ? "The model returned reasoning without a visible answer. No reply was produced." : "empty response from model (reasoning_only)", details: expect.stringContaining(shape === "string" ? "Engine failure category: empty_response" : "Engine error kind: empty_response"), diagnostic: { terminalKind: "empty_response" } });
    expect(error?.type === "runtime.error" ? error.details : "").not.toContain("HTTP");
    await instance.adapter.awaitTurnTeardown!(threadId, turnId);
  });

  it("terminal compatibility: unknown nested text stays private", () => {
    for (const data of ["private request fake-secret-canary", {message:"private request fake-secret-canary"}]) {
      expect(acpRpcErrorMessage({message:"Internal error",data})).toBe("Internal error");
      expect(acpRpcErrorDetails({code:-32603,data})).toBe("Engine error code: -32603");
    }
  });

  it("terminal compatibility: requested cancel wins a late prompt RPC rejection", async () => {
    await create(GrokAgentDriver, "cancel-rpc-error");
    const threadId = "t-cancel-rpc-error";
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(),threadId,text:"fixture only"});
    await recorder.until(event => event.type === "content.delta" && event.delta === "fixture cancellation ready");
    await instance.adapter.interruptTurn(threadId);
    const done = await recorder.until(event => event.type === "turn.completed");
    expect(done).toMatchObject({ok:true,stopReason:"cancelled"});
    expect(recorder.events.filter(event => event.type === "runtime.error")).toEqual([]);
    expect(recorder.events.filter(event => event.type === "turn.completed")).toHaveLength(1);
  });

  it("terminal compatibility: stderr before the 8KiB tail survives in redacted native diagnostics", async () => {
    await create(GrokAgentDriver, "exit-with-stderr-history");
    const threadId = "t-stderr-history", {turnId} = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(),threadId,text:"fixture only"});
    await recorder.until(event => event.type === "turn.completed");
    await instance.adapter.awaitTurnTeardown!(threadId,turnId);
    const records=readFileSync(join(NATIVE_DIR,`${threadId}.ndjson`),"utf8").trim().split("\n").map(line=>JSON.parse(line));
    // ql2 sink fold (was: the records' text held STDERR_EARLY_CANARY and STDERR_VISIBLE_END): one record counts what was captured,
    // past the 8KiB tail, and writes none of it
    const stderrRows=records.filter(row=>row.msg?.type==="engine_stderr");
    expect(stderrRows).toHaveLength(1);
    const chars:number=stderrRows[0].msg.chars;
    expect(chars).toBeGreaterThan(8192);expect(chars).toBeLessThanOrEqual(256*1024);
    const written=JSON.stringify(records);
    expect(written).not.toContain("STDERR_EARLY_CANARY");expect(written).not.toContain("STDERR_VISIBLE_END");expect(written).not.toContain("SYNTHETICKEYCANARY");
  });

  it("cancellation-close regression: unsolicited prompt exit remains a failure", async () => {
    await create(GrokAgentDriver, "exit-on-prompt");
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-unsolicited-close", text: "fixture only" });
    const done = await recorder.until(event => event.type === "turn.completed");
    expect(done).toMatchObject({ ok: false, stopReason: "exit_before_result" });
    const error = recorder.events.find(event => event.type === "runtime.error");
    const code = process.platform === "win32" ? 1073807364 : 4;
    expect(error).toMatchObject({ message: expect.stringContaining(`ACP Test closed (exit code ${code}) before it finished its reply`) });
    expect((error as { message: string }).message).not.toMatch(/grokAgent|prompt result/);
  });

  it("cancellation-close regression: unsolicited stderr is plain redacted bounded text", async () => {
    await create(GrokAgentDriver, "exit-with-ansi");
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-ansi-close", text: "fixture only" });
    const done = await recorder.until(event => event.type === "turn.completed");
    expect(done).toMatchObject({ ok: false, stopReason: "exit_before_result" });
    const error = recorder.events.find(event => event.type === "runtime.error");
    expect(error?.type).toBe("runtime.error");
    if (error?.type !== "runtime.error") throw new Error("Expected runtime failure");
    expect(error.message).toContain("STDERR_VISIBLE_END");
    expect(error.message).not.toContain("\u001b");
    expect(error.message).not.toContain("SYNTHETICKEYCANARY");
    expect(error.message.split("before it finished its reply: ")[1].length).toBeLessThanOrEqual(300);
  });

  // Engine stderr is engine-controlled text, and this exit line is the last
  // path in core.ts that quoted it with nothing but a secret scrub: a
  // credential-bearing URL, a user:pass@IP authority, a bidi override and a
  // BEL all reached the card and messages.db. It now goes through the same
  // sanitiser `error.data.message` and the JSON-RPC `error.message` use.
  it("sanitises hostile engine stderr on the exit-before-result line", async () => {
    await create(GrokAgentDriver, "exit-hostile-stderr");
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-hostile-stderr", text: "fixture only" });
    expect(await recorder.until(event => event.type === "turn.completed")).toMatchObject({ ok: false, stopReason: "exit_before_result" });
    const error = recorder.events.find(event => event.type === "runtime.error");
    if (error?.type !== "runtime.error") throw new Error("Expected runtime failure");
    expect(error.message).toContain("tool_error: fixture failure");
    expect(error.message).toContain("[link removed]");
    for (const leaked of ["billing.invalid", "fake-secret-canary", "fakepass", "10.1.2.3", "https://", "\u001b", "\u202e", "\u0007"]) {
      expect(error.message, leaked).not.toContain(leaked);
    }
    expect(error.message.split("before it finished its reply: ")[1].length).toBeLessThanOrEqual(ERROR_MESSAGE_MAX);
  });

  // …and sanitising must not cost the diagnostic it exists to carry. The
  // fixture is the shape that can actually lose one: four kilobytes of
  // structured NDJSON records with the fatal line LAST, which is how a CLI
  // agent goes down. A one-line fixture reads the same whatever the code does
  // and proves nothing. This one fails if the JSON rule empties the quote
  // (MU-R7-1) and fails again if the quote is taken from the front of the
  // window instead of its end (MU-R7-2).
  it("keeps the fatal last line of a noisy engine readable on the exit-before-result line", async () => {
    await create(GrokAgentDriver, "exit-noisy-stderr");
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-noisy-stderr", text: "fixture only" });
    expect(await recorder.until(event => event.type === "turn.completed")).toMatchObject({ ok: false, stopReason: "exit_before_result" });
    const error = recorder.events.find(event => event.type === "runtime.error");
    if (error?.type !== "runtime.error") throw new Error("Expected runtime failure");
    const detail = error.message.split("before it finished its reply: ")[1];
    expect(detail).toBeTruthy();
    expect(detail.endsWith("FATAL: engine could not open the model file: permission denied")).toBe(true);
    expect(detail.length).toBeLessThanOrEqual(ERROR_MESSAGE_MAX);
  });

  it("an exit before result becomes runtime.error + failed turn", async () => {
    await create(GrokAgentDriver, "exit-early");
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-crash", text: "go" });
    const done = await recorder.until((e) => e.type === "turn.completed");
    expect(done).toMatchObject({ ok: false });
    expect(recorder.events.some((e) => e.type === "runtime.error")).toBe(true);
  });

  it("preserves ACP error codes for provider setup classification", async () => {
    await create(ClassifiedErrorDriver, "auth-required");
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-auth-required", text: "go" });
    const done = await recorder.until((e) => e.type === "turn.completed");

    expect(done).toMatchObject({ ok: false, stopReason: "auth_required" });
    expect(recorder.events.find((e) => e.type === "runtime.error")).toMatchObject({ setup: true });
  });

  // 1.0.27: what a sign-in may run again by itself (engine-signin-resume.ts), read from the driver's own events
  it.each([
    { mode: "finished-tool-then-signed-out", kept: 0 },
    { mode: "signed-out-prompt", kept: 1 },
  ])("a prompt refused for a missing sign-in leaves $kept message(s) for the sign-in to send ($mode)", async ({ mode, kept }) => {
    await create(ClassifiedErrorDriver, mode);
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-signed-out-prompt", text: "go" });
    const done = await recorder.until((e) => e.type === "turn.completed");
    expect(done).toMatchObject({ ok: false, stopReason: "auth_required" });
    const resume = new EngineSignInResume();
    resume.dispatched(done.turnId, { instanceId: "e", botId: "b", threadId: "t", messageId: "m", target: "same" });
    for (const event of recorder.events) resume.observe(event);
    expect(resume.take("e")).toHaveLength(kept);
  });

  for (const code of ["key_budget_reached", "premium_locked"]) for (const shape of ["flat", "nested"]) it(`ACP keeps typed Flux ${code} ${shape}`, async () => {
    const driver = createAcpDriver({ ...SELECT_MODEL_SUPPORT, driverKind: "fuigoAgent", requestBaseUrl: () => "https://api.fluxrouter.ai/v1", applyFluxMemory: fuigoAcpSupport.applyFluxMemory });
    await create(driver, `flux-refusal:${code}:${shape}`);
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-flux-typed", text: "fixture only" });
    await recorder.until(event => event.type === "turn.completed");
    const error = recorder.events.find(event => event.type === "runtime.error");
    expect(error?.providerError?.fluxBudget).toBe(code === "key_budget_reached" ? true : undefined);
  });

  it("explains nested credit exhaustion without exposing provider data", async () => {
    await create(GrokAgentDriver, "credit-exhausted");
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-credit-exhausted", text: "fixture only" });
    expect(await recorder.until(event => event.type === "turn.completed")).toMatchObject({ ok: false, stopReason: "rpc_error" });
    expect(recorder.events.find(event => event.type === "runtime.error")).toMatchObject({ message: "Your AI service says the account is out of credit. Add credit with your AI service, then try again, or pick another AI.", providerError: { kind: "credits", httpStatus: 402, providerSaid: "Your credit balance is exhausted." }, details: expect.stringContaining("Provider response: HTTP 402") });
    // Every event in full, raw payloads included: the sentence is reworded, and unknown prose and the link never travel.
    expect(JSON.stringify(recorder.events)).not.toMatch(/fake-secret-canary|billing\.invalid|FIXTURE_PROVIDER_PROSE_CANARY|team's credit balance/);
  });

  // Finding 5: on a Cloud home the refusal is worded by us; the generic provider card (payment advice, no reset date) must not replace it.
  it.each([
    ["flux-budget", /You've used this month's credits\. They come back on March 5\./],
    ["flux-hold", /This one is on our side, not something you did\. Please try again soon\./],
  ])("Cloud home %s: the event carries our wording and no generic provider card", async (mode, wording) => {
    // The home role is switched on only AFTER the fake CLI has started (a real home starts engines through its launcher): the fixture holds
    // its refusal back for a moment, and the classification, which reads the role when the answer arrives, then runs as it does on a home.
    try {
      await create(GrokAgentDriver, mode);
      await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: `t-${mode}`, text: "fixture only" });
      await new Promise(resolve => setTimeout(resolve, 200));
      vi.stubEnv("MURAGE_CLOUD_ROLE", "home");
      expect(await recorder.until(event => event.type === "turn.completed")).toMatchObject({ ok: false, stopReason: "rpc_error" });
      const errors = recorder.events.filter(event => event.type === "runtime.error");
      expect(errors).toHaveLength(1);
      expect(errors[0].message).toMatch(wording);
      expect(errors[0].providerError).toBeUndefined();
      if (mode === "flux-hold") expect(errors[0].message).not.toMatch(/credit/i);
      expect(JSON.stringify(recorder.events)).not.toMatch(/fake-secret-canary|fluxrouter\.ai|fk_id_fake|Flux Router/);
    } finally { vi.unstubAllEnvs(); }
  });

  // q1026-fluxbudget (MAIN-RULING r183): Flux's key_budget_reached 402 also carries X-Flux-Hold-Reason. The body's code wins over the
  // header: the key's own spending limit (desktop) or this home's used credits (Cloud), never the on-hold line.
  it("q1026-fluxbudget r183: desktop Fuigo on Flux, a 402 key_budget_reached with the hold header shows the key's spending limit", async () => {
    const driver = createAcpDriver({ ...SELECT_MODEL_SUPPORT, driverKind: "fuigoAgent", requestBaseUrl: () => "https://api.fluxrouter.ai/v1", applyFluxMemory: fuigoAcpSupport.applyFluxMemory });
    await create(driver, "flux-budget-hold");
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-flux-budget-hold", text: "fixture only" });
    expect(await recorder.until(event => event.type === "turn.completed")).toMatchObject({ ok: false });
    const error = recorder.events.find(event => event.type === "runtime.error") as { message: string; gatewayCode?: string; fluxDecision?: Decision } | undefined;
    const gatewayCode = typeof error?.gatewayCode === "string" && FLUX_REFUSAL_CODES.has(error.gatewayCode) ? error.gatewayCode as FluxRefusalCode : undefined;
    const reason = gatewayBusy({ driverKind: "fuigoAgent", viaGateway: true, errorText: error?.message, gatewayCode, fluxDecision: error?.fluxDecision }, { resetsAt: null });
    expect(reason ? gatewayBusyLine("Flux", reason) : error?.message).toBe("This key has reached its spending limit. Raise it in your Flux dashboard, or switch keys in Settings.");
  });
  it("q1026-fluxbudget r183: Cloud home, a 402 key_budget_reached with the hold header is this home's used credits, never the service-hold line", async () => {
    try {
      await create(GrokAgentDriver, "flux-budget-hold");
      await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-flux-budget-hold-cloud", text: "fixture only" });
      await new Promise(resolve => setTimeout(resolve, 200));
      vi.stubEnv("MURAGE_CLOUD_ROLE", "home");
      expect(await recorder.until(event => event.type === "turn.completed")).toMatchObject({ ok: false, stopReason: "rpc_error" });
      const errors = recorder.events.filter(event => event.type === "runtime.error");
      expect(errors).toHaveLength(1);
      expect(errors[0].message).toMatch(/^You've used this month's credits\. They come back on March 5\./);
      expect(errors[0].message).not.toMatch(/on our side/);
    } finally { vi.unstubAllEnvs(); }
  });

  // H95 (MAIN-RULING :22563, owner q1026-stopconfirm): on a Cloud home a bare Flux 401/403 gave no reason, so the row says the AI
  // service refused and Try again, never that the credit is still getting ready; only cloud_home_unfunded says that.
  it.each([["401", false], ["403", false], ["401", true]] as const)("Cloud home bare Flux %s (unfunded %s) on the rpc path", async (status, unfunded) => {
    const mode = `flux-bare:${status}${unfunded ? ":unfunded" : ""}`;
    try {
      await create(GrokAgentDriver, mode);
      await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: `t-${mode}`, text: "fixture only" });
      await new Promise(resolve => setTimeout(resolve, 200));
      vi.stubEnv("MURAGE_CLOUD_ROLE", "home");
      expect(await recorder.until(event => event.type === "turn.completed")).toMatchObject({ ok: false, stopReason: "rpc_error" });
      const errors = recorder.events.filter(event => event.type === "runtime.error");
      expect(errors).toHaveLength(1);
      expect(errors[0].message).toBe(unfunded ? "Your Flux credit is still getting ready. Try again in a minute; if it keeps happening, we've been told and are on it."
        : "The AI service refused this request and didn't say why. Your message is kept. Try again.");
      expect(errors[0].providerError).toBeUndefined();
      expect(JSON.stringify(recorder.events)).not.toMatch(/fluxrouter\.ai|Flux Router/);
    } finally { vi.unstubAllEnvs(); }
  });

  it("retains only safe ACP diagnostic facts for customer error details", () => {
    expect(acpRpcErrorDetails({ code: -32603, data: { http_status: 500, message: "fake-private-response", token: "fake-secret-canary" } })).toBe("Provider response: HTTP 500\nEngine error code: -32603");
    expect(acpRpcErrorDetails({ code: "fake-secret-canary", data: { http_status: "500", message: "private" } })).toBeUndefined();
    expect(acpRpcErrorDetails({ code: Infinity, data: { http_status: 999 } })).toBeUndefined();
  });
  it.each(["missing","private","flux-url"])("classifies payment-required %s without exhaustion claims, setup or replay",async variant=>{
    await create(GrokAgentDriver,`payment-required:${variant}`);
    const threadId=`t-payment-${variant}`;
    const {turnId}=await instance.adapter.sendTurn({cwd: fixtureBotFolder(),threadId,text:"fixture only"});
    expect(await recorder.until(event=>event.type==="turn.completed")).toMatchObject({ok:false,stopReason:"rpc_error"});
    await expect(instance.adapter.awaitTurnTeardown!(threadId,turnId)).resolves.toEqual({closeConfirmed:true});
    const errors=recorder.events.filter(event=>event.type==="runtime.error");expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({message:"Your AI service said payment or account access is needed. Check billing and access with your AI service, then try again.",providerError:{kind:"payment",httpStatus:402},details:"ACP request: session/prompt\nProvider response: HTTP 402\nEngine error code: -32603"});
    expect(errors[0].setup).not.toBe(true);expect(errors[0].providerError?.provider).toBeUndefined();
    expect(recorder.events.filter(event=>event.type==="turn.completed")).toHaveLength(1);
    expect(lifecycleRows(threadId).filter(row=>row.event==="rpc_requested"&&row.method==="session/prompt")).toHaveLength(1);
    expect(JSON.stringify(recorder.events)).not.toMatch(/fake-secret-canary|billing\.invalid|fluxrouter\.ai|private response/);
  });

  it.each([...ENGINE_ERROR_CATEGORIES, "context_length"])("allows typed terminal failure category %s", (error_kind) => {
    expect(acpRpcErrorDetails({ data: { error_kind } })).toBe(`${error_kind === "rate_limited" ? "Provider response: HTTP 429\n" : ""}Engine error kind: ${error_kind}`);
    expect(acpErrorDiagnostic({ eventId: "ev-m00001-1", turnId: "11111111-1111-4111-8111-111111111111" }, "22222222-2222-4222-8222-222222222222", { data: { error_kind } })?.httpStatus).toBe(error_kind === "rate_limited" ? 429 : undefined);
    expect(acpErrorDiagnostic({ eventId: "ev-m00001-1", turnId: "11111111-1111-4111-8111-111111111111" }, "22222222-2222-4222-8222-222222222222", { data: { error_kind } })?.terminalKind).toBe(error_kind);
    expect(acpRpcErrorDetails({ data: { error_kind: `${error_kind}\nfake-secret-canary` } })).toBeUndefined();
  });

  it.each(["empty", "success", "blank-http", "untyped-prose", "typed-conflict"])("Fuigo 1.0.18 contract %s uses one prompt, reasoning-only retry progress and authoritative typed failure", async variant => {
    const dump = join(scratch, "fuigo18.json");
    process.env.FAKE_ACP_DUMP = dump;
    await create(FuigoDiagnosticDriver, `fuigo18-contract:${variant}`);
    const { turnId } = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: `fuigo18-${variant}`, text: "fixture only" });
    const completed = await recorder.until(event => event.type === "turn.completed" && event.turnId === turnId);
    expect(completed).toMatchObject({ ok: variant === "success" });
    expect(recorder.events.filter(event => event.type === "content.delta" && event.streamKind === "reasoning_text")).toHaveLength(2);
    const answer = recorder.events.filter(event => (event.type === "content.delta" && event.streamKind === "assistant_text") || (event.type === "item.completed" && event.itemType === "assistant_text"));
    expect(JSON.stringify(answer)).not.toContain("Retry status");
    const errors = recorder.events.filter(event => event.type === "runtime.error");
    if (variant === "success") {
      expect(errors).toEqual([]);
      expect(answer).toContainEqual(expect.objectContaining({ type: "item.completed", text: "The completed answer." }));
    } else {
      expect(errors).toHaveLength(1);
      const error = errors[0];
      if (variant === "empty") expect(error).toMatchObject({ message: "No visible answer after three attempts", errorKind: "empty_response", diagnostic: { terminalKind: "empty_response" } });
      if (variant === "blank-http") expect(error).toMatchObject({ message: "Internal error", details: expect.stringContaining("HTTP 503"), errorKind: "api", diagnostic: { httpStatus: 503, terminalKind: "api" } });
      if (variant === "untyped-prose") { expect(error.errorKind).toBeUndefined(); expect(error.diagnostic?.terminalKind).toBeUndefined(); }
      if (variant === "typed-conflict") expect(error).toMatchObject({ errorKind: "rate_limited", diagnostic: { terminalKind: "rate_limited" } });
    }
    await new Promise(resolve => setTimeout(resolve, 30));
    expect(JSON.parse(readFileSync(dump, "utf8")).promptRequests).toBe(1);
    expect(recorder.events.filter(event => event.type === "turn.completed")).toHaveLength(1);
  });

  // meetgreet 1.0.19 (item 1): Fuigo's service failed (retry_state failed, kind api), session/prompt came back -32603 with no
  // message or data, and the card said only that the engine gave no explanation. Every ACP engine shares this path: the
  // owner reads one plain line naming the engine, with the next step, and the turn ends as a failure exactly once.
  it.each([
    ["Fuigo", "observed"], ["Fuigo", "bare"], ["Fuigo", "blank"], ["Grok", "observed"], ["Grok", "bare"], ["Grok", "blank"],
  ] as const)("%s session/prompt rejected with no reason (%s) still tells the owner why, once", async (engine, variant) => {
    await create(engine === "Fuigo" ? FuigoDiagnosticDriver : GrokAgentDriver, `no-reason:${variant}`);
    const threadId = `t-no-reason-${engine}-${variant}`;
    const { turnId } = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId, text: "fixture only" });
    expect(await recorder.until(event => event.type === "turn.completed" && event.turnId === turnId)).toMatchObject({ ok: false, stopReason: "rpc_error" });
    await expect(instance.adapter.awaitTurnTeardown!(threadId, turnId)).resolves.toEqual({ closeConfirmed: true });
    const errors = recorder.events.filter(event => event.type === "runtime.error");
    expect(errors).toHaveLength(1);
    // the engine as the owner named it (the instance's display name, "ACP Test" in this fixture)
    expect(errors[0].message).toBe("ACP Test's service returned an error. Try again, or switch engine.");
    // never the bare JSON-RPC word the card reads as "no explanation"
    expect(errors[0].message).not.toMatch(/^(?:internal error|request failed)\.?$/i);
    expect(errors[0]).not.toHaveProperty("setup");
    expect(errors[0].details).toContain("Engine error code: -32603");
    if (engine === "Fuigo" && variant === "observed") expect(errors[0].diagnostic?.observedKind).toBe("api");
    expect(recorder.events.filter(event => event.type === "turn.completed")).toHaveLength(1);
  });

  it("structured ACP diagnostics omit malformed facts rather than copying private fields",()=>{
    const base={eventId:"ev-m00001-1",turnId:"11111111-1111-4111-8111-111111111111"},generation="22222222-2222-4222-8222-222222222222";
    const diagnostic=acpErrorDiagnostic(base,generation,{acpRpcId:"1",acpMethod:"session/prompt\nfake-private",code:Infinity,data:{http_status:"402",error_kind:"fake-secret-canary",message:"private body"},fuigoObservedKind:"unknown",sessionId:"private-session"});
    expect(diagnostic).toEqual({version:1,diagnosticId:base.eventId,turnId:base.turnId,processGeneration:generation});
    expect(acpErrorDiagnostic({...base,turnId:"not-a-real-turn"},generation)).toBeUndefined();
  });
  it.each(["valid", "terminal", "foreign", "replay", "old", "missing-time", "future", "malformed", "unbounded", "unknown", "retry", "wrong-source"])("Fuigo diagnostic wire safely handles %s", async variant => {
    await create(variant === "wrong-source" ? GrokAgentDriver : FuigoDiagnosticDriver, `fuigo-diagnostic:${variant}`);
    const {turnId}=await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-fuigo-diagnostic", text: "fixture only" });
    expect(await recorder.until(event => event.type === "turn.completed")).toMatchObject({ ok: false, stopReason: "rpc_error" });
    await expect(instance.adapter.awaitTurnTeardown!("t-fuigo-diagnostic",turnId)).resolves.toEqual({closeConfirmed:true});
    const errors = recorder.events.filter(event => event.type === "runtime.error");
    expect(errors).toHaveLength(1);
    const observed=variant==="valid"||variant==="terminal";
    expect(errors[0]).toMatchObject({ message: "fixture rejection [link removed]", details: "ACP request: session/prompt\nProvider response: HTTP 404"+(variant==="terminal"?"\nEngine error kind: max_tokens_truncation":"")+"\nEngine error code: -32603" + (observed ? "\nFuigo failure category observed during request: api\nFuigo retry state observed during request: failed" : "") });
    // turn.completed alone does not prove the rejection row is in the log
    // this test reads (ubuntu 4/10 on the 1.0.8 cut): wait for that row.
    const promptRejected = (row: ReturnType<typeof lifecycleRows>[number]) => row.turnId === turnId && row.event === "rpc_rejected" && row.method === "session/prompt";
    await expect.poll(() => lifecycleRows("t-fuigo-diagnostic").some(promptRejected), { timeout: 10_000 }).toBe(true);
    const rows=lifecycleRows("t-fuigo-diagnostic").filter(row=>row.turnId===turnId),rejection=rows.find(promptRejected)!;
    expect(errors[0].diagnostic).toMatchObject({version:1,diagnosticId:errors[0].eventId,turnId,processGeneration:rejection.processGeneration,rpcId:rejection.rpcId,method:"session/prompt",rpcCode:-32603,httpStatus:404});
    expect(errors[0].diagnostic?.observedKind).toBe(observed?"api":undefined);expect(rejection.observedKind).toBe(observed?"api":undefined);
    expect(errors[0].diagnostic?.terminalKind).toBe(variant==="terminal"?"max_tokens_truncation":undefined);expect(rejection.terminalKind).toBe(variant==="terminal"?"max_tokens_truncation":undefined);
    expect(rows.filter(row=>row.event==="rpc_requested"&&row.method==="session/prompt")).toHaveLength(1);
    expect(JSON.stringify(recorder.events)).not.toMatch(/fake-secret-canary|fake-private|billing\.invalid/);
    expect(errors[0]).not.toHaveProperty("setup");
  });

  it("a Fuigo retry resets the streamed text so only the last attempt is kept", async () => {
    await create(FuigoDiagnosticDriver, "fuigo-retry:restream");
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-fuigo-restream", text: "fixture only" });
    expect(await recorder.until(event => event.type === "turn.completed")).toMatchObject({ ok: true });
    const shape = recorder.events.flatMap(event =>
      event.type === "content.delta" ? [`d:${event.delta}`] : event.type === "content.reset" ? ["reset"]
        : event.type === "item.completed" && event.itemType === "assistant_text" ? [`item:${event.text}`] : []);
    expect(shape).toEqual(["d:A1", "reset", "d:A2", "reset", "d:A3", "item:A3"]);
  });

  it("a Fuigo retry keeps the tool row and the text before it, dropping only the failed attempt's text after it", async () => {
    await create(FuigoDiagnosticDriver, "fuigo-retry:tool");
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-fuigo-retool", text: "fixture only" });
    expect(await recorder.until(event => event.type === "turn.completed")).toMatchObject({ ok: true });
    const shape = recorder.events.flatMap(event =>
      event.type === "content.reset" ? ["reset"] : event.type === "item.started" && event.itemType === "tool" ? ["tool:started"]
        : event.type === "item.completed" && event.itemType === "tool" ? [`tool:${event.ok ? "ok" : "failed"}`]
          : event.type === "item.completed" && event.itemType === "assistant_text" ? [`item:${event.text}`] : []);
    expect(shape).toEqual(["item:Before. ", "tool:started", "tool:ok", "reset", "item:Final answer."]);
  });

  it("after a retry, what the server persists and the memory capture reads is the final attempt's text plus the tool row", async () => {
    await create(FuigoDiagnosticDriver, "fuigo-retry:tool");
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-fuigo-persist", text: "fixture only" });
    expect(await recorder.until(event => event.type === "turn.completed")).toMatchObject({ ok: true });
    // The same rule server/index.ts applies: only item.completed assistant_text
    // is persisted or handed to capture; content.delta never is.
    const persisted = recorder.events.flatMap(event => event.type === "item.completed" && event.itemType === "assistant_text" ? [event.text] : []).join("");
    const toolRows = recorder.events.filter(event => event.type === "item.completed" && event.itemType === "tool");
    expect(persisted).toBe("Before. Final answer.");
    expect(persisted).not.toContain("After one.");
    expect(toolRows).toHaveLength(1);
  });

  it("coalesced retry frames preserve committed text and tool order before prompt completion", async () => {
    await create(FuigoDiagnosticDriver, "fuigo-retry:tool-coalesced");
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-fuigo-coalesced", text: "fixture only" });
    expect(await recorder.until(event => event.type === "turn.completed")).toMatchObject({ ok: true });
    const shape = recorder.events.flatMap(event =>
      event.type === "content.reset" ? ["reset"] : event.type === "item.started" && event.itemType === "tool" ? ["tool:started"]
        : event.type === "item.completed" && event.itemType === "tool" ? [`tool:${event.ok ? "ok" : "failed"}`]
          : event.type === "item.completed" && event.itemType === "assistant_text" ? [`item:${event.text}`] : event.type === "turn.completed" ? ["completed"] : []);
    expect(shape).toEqual(["item:Before. ", "tool:started", "tool:ok", "reset", "item:Final answer.", "completed"]);
  });

  it("one stdout burst preserves text and tool order across the posture wait, retry and prompt result", async () => {
    await create(FuigoDiagnosticDriver, "fuigo-retry:tool-burst");
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-fuigo-retry-burst", text: "fixture only" });
    expect(await recorder.until(event => event.type === "turn.completed")).toMatchObject({ ok: true });
    const shape = recorder.events.flatMap(event => event.type === "content.reset" ? ["reset"]
      : event.type === "item.started" && event.itemType === "tool" ? ["tool:started"]
        : event.type === "item.completed" && event.itemType === "tool" ? [`tool:${event.ok ? "ok" : "failed"}`]
          : event.type === "item.completed" && event.itemType === "assistant_text" ? [`item:${event.text}`] : []);
    expect(shape).toEqual(["item:Before. ", "tool:started", "tool:ok", "reset", "item:Final answer."]);
    const persisted = recorder.events.flatMap(event => event.type === "item.completed" && event.itemType === "assistant_text" ? [event.text] : []).join("");
    expect(persisted).toBe("Before. Final answer.");
    expect(persisted).not.toContain("After one.");
  });

  describe("Fuigo 1.0.22 retryDiscard", () => {
    const run = async (variant: string) => {
      await create(FuigoDiagnosticDriver, `fuigo-retry:disc-${variant}`);
      await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: `t-fuigo-disc-${variant}`, text: "fixture only" });
      expect(await recorder.until(event => event.type === "turn.completed")).toMatchObject({ ok: true });
      return recorder.events.flatMap(event =>
        event.type === "content.delta" ? [`${event.streamKind === "reasoning_text" ? "r" : "d"}:${event.delta}`]
          : event.type === "content.reset" ? [event.streamKind === "reasoning_text" ? "rreset" : "reset"]
            : event.type === "item.completed" && event.itemType === "assistant_text" ? [`item:${event.text}`] : []);
    };

    it("drops exactly the discarded streamStartMs attempt and keeps an earlier response's text as its own item", async () => {
      // the completed earlier response is closed when the next response starts
      expect(await run("exact")).toEqual(["d:Earlier. ", "item:Earlier. ", "d:BAD", "reset", "d:Final", "item:Final"]);
    });

    it("never resets without discardEmitted when the capability is present", async () => {
      expect(await run("nodiscard")).toEqual(["d:A", "d:B", "d:C", "item:ABC"]);
    });

    it("without streamStartMs drops everything since the last response_completed, no further back", async () => {
      expect(await run("boundary")).toEqual(["d:R1 ", "d:R2bad", "reset", "d:R1 ", "d:R2ok", "item:R1 R2ok"]);
    });

    it("keeps the fallback retryStatus chunk out of reasoning and out of the discard", async () => {
      const shape = await run("status");
      expect(shape).toEqual(["r:Think. ", "d:BAD", "reset", "rreset", "d:Final", "item:Final"]);
      expect(shape.join("")).not.toContain("hiccup");
    });

    it("a later discard never brings back reasoning retired by a committed text item", async () => {
      const shape = await run("resurrect");
      const afterReset = shape.slice(shape.indexOf("rreset") + 1);
      expect(shape).toContain("rreset");
      expect(afterReset.some(entry => entry.startsWith("r:"))).toBe(false);
      expect(shape.at(-1)).toBe("item:Final");
    });

    const hostedShape = () => recorder.events.flatMap(event =>
      event.type === "content.reset" ? [event.streamKind === "reasoning_text" ? "rreset" : "reset"]
        : event.type === "item.started" && event.itemType === "tool" ? [`start:${event.itemId}`]
          : event.type === "item.completed" && event.itemType === "tool" ? [`${event.ok ? "ok" : "interrupted"}:${event.itemId}`]
            : event.type === "item.completed" && event.itemType === "assistant_text" ? [`item:${event.text}`] : []);

    it("text before a hosted tool row stays discardable: the resend's text shows once, both rows stay", async () => {
      const live = await run("hosted");
      // MAIN RULING 1115-DIGEST-ADOPTED DR8: the hosted row separates distinct text items without synthetic paragraph bytes.
      expect(live).toEqual(["d:A", "reset", "d:A2", "d: Answer.", "item:A2", "item: Answer."]);
      // the row shows at once; the text is committed when its response completes
      expect(hostedShape()).toEqual(["start:ws-1", "ok:ws-1", "reset", "start:ws-2", "ok:ws-2", "item:A2", "item: Answer."]);
      const items = recorder.events.flatMap(event => event.type === "item.completed" && event.itemType === "assistant_text" ? [event.text] : []);
      expect(items).not.toContain("A");
      const completed = recorder.events.filter(event => event.type === "item.completed" && event.itemType === "assistant_text");
      expect(new Set(completed.map(event => event.itemId)).size).toBe(2);
    });

    it("a hosted row the discarded attempt left running ends interrupted, never in progress", async () => {
      await run("hosted-open");
      expect(hostedShape()).toEqual(["start:ws-1", "interrupted:ws-1", "reset", "start:ws-2", "ok:ws-2", "item:A2"]);
      const interrupted = recorder.events.find(event => event.type === "item.completed" && event.itemType === "tool" && event.itemId === "ws-1");
      expect(interrupted).toMatchObject({ ok: false, detail: "Interrupted when the reply restarted." });
    });

    it("a retry without discardEmitted changes nothing: no reset, the hosted row completes once", async () => {
      const shape = await run("hosted-nodiscard");
      expect(shape).not.toContain("reset");
      expect(hostedShape()).toEqual(["start:ws-1", "ok:ws-1", "item:A", "item:B"]);
    });

    it("a client-executed tool row of an accepted response is untouched by a later discard", async () => {
      await run("hosted-client");
      expect(hostedShape()).toEqual(["item:R", "start:rd-1", "start:ws-2", "interrupted:ws-2", "reset", "ok:rd-1", "item:Y"]);
    });

    /** hostedShape plus each text item's row anchor and the untagged thought marker */
    const anchoredShape = () => recorder.events.flatMap(event =>
      event.type === "content.reset" ? [event.streamKind === "reasoning_text" ? "rreset" : "reset"]
        : event.type === "content.delta" && event.streamKind === "reasoning_text" ? [`r:${event.delta}`]
          : event.type === "item.started" && event.itemType === "tool" ? [`start:${event.itemId}`]
            : event.type === "item.completed" && event.itemType === "tool" ? [`${event.ok ? "ok" : "interrupted"}:${event.itemId}`]
              : event.type === "item.completed" && event.itemType === "assistant_text" ? [`item:${event.text}${event.beforeItemId ? `@${event.beforeItemId}` : ""}`] : []);

    it("an ordinary hosted search saves its text at response_completed, the part before the row anchored to it", async () => {
      await run("hosted-ok");
      expect(anchoredShape()).toEqual(["start:ws-1", "ok:ws-1", "item:Let me search.@ws-1", "item:Here is what I found.", "r:mark"]);
    });

    it("coalesced hosted frames keep their wire order when the native posture is unchanged", async () => {
      await run("hosted-burst");
      expect(anchoredShape()).toEqual(["start:ws-1", "ok:ws-1", "item:Let me search.@ws-1", "item:Here is what I found.", "r:mark"]);
    });

    it("text before two hosted rows in a row is anchored to the first", async () => {
      await run("hosted-twin");
      expect(anchoredShape()).toEqual(["start:ws-1", "start:ws-2", "ok:ws-1", "ok:ws-2", "item:Let me search.@ws-1", "item:Found."]);
    });

    it("a client-executed or untagged row commits the text before it at once, unanchored", async () => {
      await run("hosted-local");
      expect(anchoredShape()).toEqual(["item:Let me read.", "start:rd-1", "ok:rd-1", "item:A", "start:ws-1", "ok:ws-1", "item:B"]);
    });

    it("a discard without streamStartMs ends the dropped attempt's running hosted row interrupted", async () => {
      await run("hosted-epoch");
      expect(anchoredShape()).toEqual(["start:ws-1", "interrupted:ws-1", "reset", "item:A2"]);
    });

    it("a discard ends every running hosted row of the dropped attempt interrupted, past 512 rows", async () => {
      await run("hosted-many");
      const shape = anchoredShape();
      const interrupted = shape.filter(entry => entry.startsWith("interrupted:"));
      expect(interrupted).toHaveLength(600);
      expect(interrupted.at(-1)).toBe("interrupted:ws-600");
      expect(shape.at(-1)).toBe("item:A2");
    });

    it("accepts the replay carrier for live updates and drops its isReplay copies", async () => {
      expect(await run("carrier")).toEqual(["d:X", "d:Y", "reset", "d:Y", "item:Y"]);
    });
  });

  it("a normal Fuigo turn streams and completes with no reset", async () => {
    await create(FuigoDiagnosticDriver);
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-fuigo-normal", text: "hello" });
    expect(await recorder.until(event => event.type === "turn.completed")).toMatchObject({ ok: true });
    expect(recorder.events.some(event => event.type === "content.reset")).toBe(false);
    expect(recorder.events.some(event => event.type === "item.completed" && event.itemType === "assistant_text")).toBe(true);
  });

  it.each(["success", "unmatched"])("Fuigo observations never turn %s into a terminal error", async variant => {
    await create(FuigoDiagnosticDriver, `fuigo-diagnostic:${variant}`);
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-fuigo-observation", text: "fixture only" });
    expect(await recorder.until(event => event.type === "turn.completed")).toMatchObject({ ok: true });
    expect(recorder.events.some(event => event.type === "runtime.error")).toBe(false);
  });

  it.each(["initialize", "authenticate", "session/new", "session/load", "session/prompt", "session/set_mode", "session/set_model", "session/set_config_option"])("allows only known ACP diagnostic method %s", (acpMethod) => {
    expect(acpRpcErrorDetails({ acpMethod, code: -32603 })).toBe(`ACP request: ${acpMethod}\nEngine error code: -32603`);
  });

  it("omits arbitrary method strings and invalid numeric diagnostic fields", () => {
    for (const acpMethod of ["https://billing.invalid/?key=fake-secret-canary", "session/prompt\nfake-secret-canary", "unknown", 123, null]) {
      expect(acpRpcErrorDetails({ acpMethod, code: -32603 })).toBe("Engine error code: -32603");
    }
    for (const code of [NaN, Infinity, 1.5, Number.MAX_SAFE_INTEGER + 1, "-32603"]) {
      expect(acpRpcErrorDetails({ code })).toBeUndefined();
    }
    for (const http_status of [99, 600, 500.5, NaN, "500"]) {
      expect(acpRpcErrorDetails({ data: { http_status } })).toBeUndefined();
    }
  });

  it("reads the engine's own error text from Fuigo 1.0.18 object data and Fuigo 1.0.17 string data", () => {
    const text = "empty response from model (reasoning_only): model=fixture-model, had_reasoning=true, finish_reason=stop";
    expect(acpEngineErrorText({ message: text, error_kind: "empty_response" })).toBe(text);
    expect(acpEngineErrorText("No response from model for 90s — the model may be stuck")).toBe("No response from model for 90s — the model may be stuck");
  });

  it("never shows raw JSON, non-text data or an empty engine message", () => {
    for (const data of [undefined, null, 42, true, [], ["fake-private-response"], {}, { detail: "fake-private-response" }, { message: 7 }, { message: "   " }, "", "\u0007\u001b[0m",
      '{"error":{"message":"fake-private-response"}}', '[{"fake":"private-response"}]']) {
      expect(acpEngineErrorText(data)).toBeUndefined();
    }
    expect(acpEngineErrorText({ message: 'upstream 500: {"error":{"message":"fake-private-response"}}' })).toBe("upstream 500");
  });

  it("strips control characters, links and secrets from engine error text and caps its length", () => {
    expect(acpEngineErrorText("\u001b[31mfailed\u001b[0m\r\n\tat\u0000 step\u202e two")).toBe("failed at step two");
    expect(acpEngineErrorText("see https://billing.invalid/?key=fake-secret-canary now")).toBe("see [link removed] now");
    expect(acpEngineErrorText(`key sk-test-${"SYNTHETICKEYCANARY".repeat(2)}`)).toMatch(/^key «redacted \d+ chars»$/);
    const long = acpEngineErrorText({ message: "word ".repeat(400) })!;
    expect(long.length).toBeLessThanOrEqual(ERROR_MESSAGE_MAX);
    expect(long.endsWith("…")).toBe(true);
  });

  // The transcript stores a failed turn as `error: <message>` with the message
  // cut at ERROR_MESSAGE_MAX, and the card shows exactly that. Engine text
  // longer than that budget was cut there mid-word with no ellipsis.
  it("ends engine text on a word inside the transcript's own message limit", () => {
    const long = acpEngineErrorText({ message: "word ".repeat(40) })!;
    expect(long.length).toBeLessThanOrEqual(ERROR_MESSAGE_MAX);
    expect(long.endsWith("word…")).toBe(true);
    const unbroken = acpEngineErrorText({ message: "x".repeat(400) })!;
    expect(unbroken.length).toBeLessThanOrEqual(ERROR_MESSAGE_MAX);
    expect(unbroken.endsWith("…")).toBe(true);
  });

  // A hard cut at ERROR_MESSAGE_MAX lands wherever the character happens to be:
  // half of a surrogate pair renders as a replacement glyph, so an unbroken
  // astral token is cut before it, never through it.
  const loneSurrogate = (text: string) =>
    [...text].some((ch) => ch.length === 1 && ch.codePointAt(0)! >= 0xd800 && ch.codePointAt(0)! <= 0xdfff);

  it.each([
    ["an unbroken run of astral characters", "\u{1f642}".repeat(200)],
    ["one word ending in an astral character astride the limit", `${"x".repeat(155)}\u{1f642}\u{1f642}\u{1f642}`],
    ["a musical-symbol run", "\u{1d11e}".repeat(200)],
  ])("cuts %s on a code-point boundary", (_shape, message) => {
    const text = acpEngineErrorText(message)!;
    expect(text.length).toBeLessThanOrEqual(ERROR_MESSAGE_MAX);
    expect(text.endsWith("\u2026")).toBe(true);
    expect(loneSurrogate(text)).toBe(false);
  });

  // A scheme is not what makes a locator dangerous: an engine writes
  // `host/path?api_key=…` and `user:pass@host` as readily as an https:// URL,
  // and both carry the credential into the transcript.
  it("strips credential-bearing locators that carry no scheme", () => {
    expect(acpEngineErrorText("upstream api.internal.invalid/v1/chat?api_key=fake-secret-canary rejected the call"))
      .toBe("upstream [link removed] rejected the call");
    expect(acpEngineErrorText("proxy fixtureuser:fakepass@proxy.internal.invalid:8080 refused the connection"))
      .toBe("proxy [link removed] refused the connection");
    expect(acpEngineErrorText("empty response from model (reasoning_only): model=fixture-model, finish_reason=stop"))
      .toBe("empty response from model (reasoning_only): model=fixture-model, finish_reason=stop");
  });

  // A locator is dangerous because of what it can carry, not because it has a
  // scheme — but "has a dot and a slash" describes a source path as often as a
  // host, and replacing real diagnostic prose with "[link removed]" makes an
  // error less useful. Both halves of that line are pinned here.
  it.each([
    ["scheme-bearing link", "see https://billing.invalid/?key=fake-secret-canary now", "see [link removed] now"],
    ["query that names a value", "upstream api.internal.invalid/v1/chat?api_key=fake-secret-canary rejected the call", "upstream [link removed] rejected the call"],
    ["two-label host with a token query", "gateway internal.invalid:8443/v1?token=fake-secret-canary refused", "gateway [link removed] refused"],
    ["credentials before a dotted host", "proxy fixtureuser:fakepass@proxy.internal.invalid:8080 refused the connection", "proxy [link removed] refused the connection"],
    ["credentials before a dotless host with a path", "login fixtureuser:fakepass@gateway/admin failed", "login [link removed] failed"],
    ["deep host with a plain path", "fetch cdn.assets.internal.invalid/bundle.js timed out", "fetch [link removed] timed out"],
    // A self-hosted provider (Ollama, vLLM, LM Studio on a LAN address) is
    // addressed by IP literal, so an authority with credentials in front of
    // one is exactly where a password reaches the transcript — and from there
    // `tool.name`, `tool.errorDetails` and messages.db. No dotted TLD and no
    // letters: the dotted-host rules cannot see it.
    ["credentials before an IPv4 authority", "dial fixtureuser:fakepass@10.1.2.3:8443/v1 failed", "dial [link removed] failed"],
    ["credentials before an IPv4 authority with no port", "dial fixtureuser:fakepass@10.1.2.3/v1 failed", "dial [link removed] failed"],
    ["credentials before a bracketed IPv6 authority", "dial fixtureuser:fakepass@[fe80::1]:8443/v1 failed", "dial [link removed] failed"],
    // A query that names a value carries one whatever the host looks like.
    // `?api_key=` and `?token=` were caught by the secret-name pass, so only
    // the hosts with no alphabetic TLD and the plainest key name were left.
    ["value-bearing query on an IPv4 host", "dial 10.1.2.3:8443/v1?key=fake-secret-canary failed", "dial [link removed] failed"],
    ["value-bearing query on a dotless host", "dial localhost:11434/api/chat?key=fake-secret-canary failed", "dial [link removed] failed"],
    ["value-bearing query on a bracketed IPv6 host", "dial [fe80::1]:8443/v1?key=fake-secret-canary failed", "dial [link removed] failed"],
  ])("removes a credential-bearing locator written as a %s", (_shape, message, expected) => {
    expect(acpEngineErrorText(message)).toBe(expected);
  });

  it.each([
    ["a source path with a line and a column", "guard missing at src/drivers/acp/core.ts:93/foo"],
    ["an ordinary key:value@thing pair", "queued as retry:2@worker for the next attempt"],
    ["a sentence ending in a filename", "the engine never wrote config.json?"],
    ["a rate written as a fraction", "gave up after 15 retries at 1.5s/attempt"],
    ["Fuigo's own empty-reply detail", "empty response from model (reasoning_only): model=fixture-model, finish_reason=stop"],
    // An address carries a credential only when something in it is one: a
    // bare listen address is the most useful line in a local-engine failure.
    ["a bare IPv4 listen address", "engine bound to 127.0.0.1:11434 and stopped responding"],
    ["a bare IPv6 listen address", "engine bound to [::1]:11434 and stopped responding"],
    ["a counter written like an authority", "gave up at attempt:3@10 per minute"],
    ["a question about a setting", "did the engine send model=fixture? retry to find out"],
    ["a filename before a question", "the engine wrote no config.json? check the folder"],
    // A query is only a locator's query when something in front of it is a
    // HOST. An engine writes `setting?name=value` about its own options far
    // more often than it writes a bare label with a credential on it, and a
    // rule anchored to any two-character token blanks the prose instead.
    ["a setting written like a query", "the engine ignored mode?retry=true and gave up"],
    ["a tool named after a question mark", "did it use tool?name=shell for that step"],
  ])("keeps diagnostic prose that only looks like a locator: %s", (_shape, message) => {
    expect(acpEngineErrorText(message)).toBe(message);
  });

  // Sanitising can consume the whole line: 300 full stops are cut to the
  // length cap and then stripped as trailing punctuation, and a message that
  // is nothing but a link becomes the substitution marker. Either way the card
  // would show less than the RPC's own message did, so nothing is reported and
  // the caller keeps that message.
  it.each([
    ["a line of punctuation past the length cap", ".".repeat(300)],
    ["a message that is only a link", "https://billing.invalid/?t=abc"],
    ["a message that is only a credential", `sk-test-${"SYNTHETICKEYCANARY".repeat(2)}`],
  ])("reports no engine text when sanitising leaves only an artefact: %s", (_shape, message) => {
    expect(acpEngineErrorText(message)).toBeUndefined();
  });

  it("keeps engine text that still says something around the artefact", () => {
    expect(acpEngineErrorText("see https://billing.invalid/?t=abc now")).toBe("see [link removed] now");
    expect(acpEngineErrorText("\u{1f642}\u{1f642}\u{1f642}")).toBe("\u{1f642}\u{1f642}\u{1f642}");
  });

  // The exit line has no fallback text: where `error.data` falls back to the
  // JSON-RPC message when sanitising leaves nothing (core.ts `engineText ??
  // message`), a crash has only its stderr. So the rule MU-R4-4 set for
  // `error.data` — if the sanitised text carries no information, keep the
  // base message — needs a base to keep here, and structured JSON logging on
  // stderr is how ordinary CLI agents write. Without a floor the card renders
  // a bare "<engine> exited N before the prompt result": the
  // generic-error-with-no-explanation this whole change exists to remove.
  it("still quotes a reason when the engine logs its stderr as JSON", () => {
    const record = '{"time":"2026-09-16T03:14:15Z","level":"error","msg":"model load failed"}';
    expect(acpEngineExitStderrText(record)).toContain("model load failed");

    const ndjson = Array.from(
      { length: 60 },
      (_, i) => `{"time":"2026-09-16T03:14:${String(i % 60).padStart(2, "0")}Z","level":"debug","msg":"plugin ${i} registered"}`,
    ).join("\n");
    // A reason at all is what this item owns; which end of a long log the
    // card quotes is the next test's.
    expect(acpEngineExitStderrText(`${ndjson}\nFATAL: model handshake failed`)).toMatch(/\w/);
  });

  // The floor is a floor, not a hole: it keeps the JSON a log line is made of,
  // and nothing else about sanitising changes.
  it("sanitises the JSON it falls back to", () => {
    const text = acpEngineExitStderrText('{"msg":"auth refused","url":"https://billing.invalid/?key=fake-secret-canary"}')!;
    expect(text).toContain("auth refused");
    expect(text).toContain("[link removed]");
    for (const leaked of ["billing.invalid", "fake-secret-canary", "https://"]) expect(text, leaked).not.toContain(leaked);
  });

  // An ordinary one-line stderr still reads exactly as the engine wrote it.
  it("keeps an ordinary stderr line as written", () => {
    expect(acpEngineExitStderrText("fake-acp: simulated prompt exit\n")).toBe("fake-acp: simulated prompt exit");
  });

  // Which END of a crash's stderr the card quotes. The ring holds up to
  // 8 KiB and the display budget is 160 characters — so the line that
  // survives must be cut from the TAIL of the sanitised text, not its front,
  // or the fatal last line of a noisy engine is kilobytes out of frame and
  // the card quotes plugin-loading chatter instead. Both shapes end the same
  // way and neither has a word of it in the first 160 characters.
  it.each([
    ["a noisy engine", () => Array.from({ length: 200 }, (_, i) => `[warn] plugin ${i} loaded from cache with no manifest`).join("\n"), "FATAL: engine could not open the model file: permission denied"],
    ["an engine that logs JSON", () => Array.from({ length: 60 }, (_, i) => `{"time":"2026-09-16T03:14:${String(i % 60).padStart(2, "0")}Z","level":"debug","msg":"plugin ${i} registered"}`).join("\n"), "FATAL: model handshake failed"],
  ])("quotes the last lines of %s, where the fatal one is", (_shape, noise, fatal) => {
    const text = acpEngineExitStderrText(`${noise()}\n${fatal}\n`)!;
    expect(text.endsWith(fatal)).toBe(true);
    expect(text.length).toBeLessThanOrEqual(ERROR_MESSAGE_MAX);
    expect(text.startsWith("\u2026")).toBe(true);
  });

  // The tail cut lands on a code-point boundary too: an unbroken astral run
  // has no space to cut at from either end.
  it("cuts the tail of an unbroken astral stderr line on a code-point boundary", () => {
    const text = acpEngineExitStderrText("\u{1f642}".repeat(2000))!;
    expect(text.length).toBeLessThanOrEqual(ERROR_MESSAGE_MAX);
    expect(text.startsWith("\u2026")).toBe(true);
    expect(loneSurrogate(text)).toBe(false);
  });

  // Nothing cuts UNREDACTED text. Round 7 cut a crash dump written as one
  // long line from the TAIL before redacting it, which threw away the half
  // of `api_key="…"` that NAMES the credential; `redactSecretsInText` then
  // saw a bare value, masked nothing, and the key itself reached the card,
  // the transcript row, `tool.errorDetails` and, through them, messages.db.
  // The assertion is the dangerous substring's ABSENCE: a mask appearing
  // somewhere else in the line would not prove the key is gone.
  it.each([
    ["a JSON auth record", (key: string) => `booting\n{"event":"auth_failed","status":401,"api_key":"${key}"}\n`],
    ["a key=value line", (key: string) => `engine request failed: api_key=${key}`],
    ["a bearer header", (key: string) => `auth header rejected: Bearer ${key}`],
    ["a bare provider key", (key: string) => `startup: sk-live-${key}`],
    ["a query parameter", (key: string) => `GET /v1?token=${key}`],
  ])("never prints the credential of a long one-line crash dump written as %s", (_shape, dump) => {
    const key = "SYNTHETICKEYCANARY".repeat(250);
    const text = acpEngineExitStderrText(dump(key));
    expect(typeof text).toBe("string");
    expect(text).not.toContain("SYNTHETICKEYCANARY");
  });

  // The JSON rule cuts the text where a record starts, and on the exit path
  // everything after that point is the rest of the crash — including the line
  // that says why. MU-R7-1's floor only catches the case where NOTHING
  // survives the cut: a single line of start-up chatter in front of the first
  // record satisfies it, and the card then quotes the chatter as the reason.
  // A confident wrong reason is worse than the bare line the floor removed.
  it.each([
    [
      "a fatal line after a debug record",
      '[warn] started\n{"level":"debug","msg":"loading model weights"}\nFATAL: engine could not open the model file: permission denied',
      "FATAL: engine could not open the model file: permission denied",
    ],
    [
      "a fatal record after a prose line",
      'Loading model...\n{"level":"fatal","msg":"CUDA out of memory"}',
      '{"level":"fatal","msg":"CUDA out of memory"}',
    ],
    [
      "an error record after a prose line",
      'starting up\n{"level":"error","msg":"model load failed: no such file"}',
      '{"level":"error","msg":"model load failed: no such file"}',
    ],
    // The question is what the cut ACTUALLY discards, so it is asked of the
    // text the cut sees: an invisible control between the brace and the key
    // hides the record from a test run against the raw tail, and the prose
    // in front of it would again be quoted as the reason.
    [
      "a record opened through an invisible control",
      'starting up\n{\u200b"level":"error","msg":"model load failed"}',
      '{ "level":"error","msg":"model load failed"}',
    ],
  ])("keeps the reason a crash ends with when prose precedes it: %s", (_shape, stderr, ending) => {
    const text = acpEngineExitStderrText(`${stderr}\n`)!;
    expect(text.slice(-ending.length)).toBe(ending);
  });

  // The locator pass is quadratic in the length of its input: LOCATORS[0]
  // (`scheme://…`) walks a dotted run forward from every position, fails to
  // find `://`, and backtracks over it. Measured on this file's own
  // `acpEngineErrorText` as round 8 shipped it — 16 KiB 85 ms,
  // 64 KiB 1 272 ms, 128 KiB 8 186 ms, and minutes at 1 MiB. The text is
  // `error.data.message` / the JSON-RPC `error.message` off a frame bounded
  // only by ENGINE_FRAME_MAX_BYTES (32 MiB), sanitised SYNCHRONOUSLY on the
  // server's single event loop, so one large — or merely hostile — provider
  // error body freezes every room in the app for as long as it takes. No
  // correctness assertion can see that, so this test is a clock. Round 9
  // answered it with a bound in front of the locators; round 10 removed the
  // bound (it cut unredacted text) and made the locator linear instead, and
  // the round-10 block below clocks every other hostile shape as well.
  it.each([
    ["16 KiB", 16],
    ["64 KiB", 64],
    ["128 KiB", 128],
  ])("sanitises %s of unbroken dotted text in well under a tenth of a second", (_size, kib) => {
    const hostile = "a.".repeat((kib as number) * 512);
    // CPU time, not wall time: on this Mac under a load average of 118 the
    // wall clock read 15 times the CPU clock, and a clock that fails for
    // reasons that are not the code's is one that gets ignored. A quadratic
    // pass is seconds of CPU whatever else is running.
    const started = process.cpuUsage();
    acpEngineErrorText(hostile);
    const used = process.cpuUsage(started);
    expect((used.user + used.system) / 1000).toBeLessThan(100);
  });

  // The half of `api_key=<value>` that NAMES the credential has to reach
  // `redactSecretsInText` together with the value, which is the property
  // MU-R8-1 took the old pre-redaction tail cut out for. A bound that took
  // the last N characters before redacting would leak here; since round 10
  // nothing is cut before redaction at all. The assertion is the dangerous
  // substring's ABSENCE.
  it.each([
    ["a credential straddling the window", `${"filler ".repeat(20)}api_key=${"SYNTHETICKEYCANARY".repeat(400)}`],
    ["a credential with no whitespace anywhere", `api_key=${"SYNTHETICKEYCANARY".repeat(400)}`],
    ["a bare provider key", `startup: sk-live-${"SYNTHETICKEYCANARY".repeat(400)}`],
  ])("bounds its input without orphaning a credential value: %s", (_shape, message) => {
    for (const keep of ["head", "tail"] as const) {
      const text = acpEngineErrorText(message, { keep });
      expect(typeof text, keep).toBe("string");
      expect(text, keep).not.toContain("SYNTHETICKEYCANARY");
    }
  });

  // The exit path never cuts at a JSON record. Rounds 8 and 9 chose between
  // the `cut` and `keep` forms with a predicate asked of the text the cut
  // would search — `stripVTControlCharacters` is NOT idempotent, and asked of
  // once-stripped text the predicate missed records the second strip
  // revealed, so the prose in front of a record was quoted as the reason
  // with the record thrown away. Round 10 observed that a cut which discards
  // nothing IS the keep form, so the path asks for `keep` outright; these
  // shapes pin that the record and the prose both survive. Round 11 removed
  // the exit path's own strip — the second pass ate the first letter of a
  // credential's name (see the escape-laden differential rows above) — so
  // the renderings are of the once-stripped text: the lone ESC becomes a
  // space and the `A` after the reset sequence stays, as the shipped
  // release rendered it. These are test artefacts of the strip, not
  // product requirements.
  const ESC = "\u001b";
  it.each([
    ["a bare brace and key", `\n0b{ ${ESC}${ESC}[0mA"`, `0b{ A"`],
    [
      "a fatal record behind one line of start-up prose",
      `Loading model...\n{${ESC}${ESC}[0mA"level":"fatal","msg":"CUDA out of memory"}`,
      `Loading model... { A"level":"fatal","msg":"CUDA out of memory"}`,
    ],
    [
      "an error record behind one line of start-up prose",
      `starting up\n{${ESC}${ESC}[0mA"level":"error","msg":"model load failed: no such file"}`,
      `starting up { A"level":"error","msg":"model load failed: no such file"}`,
    ],
  ])("keeps a record behind one line of prose, rather than quoting the prose as the reason: %s", (_shape, stderr, expected) => {
    expect(acpEngineExitStderrText(stderr)).toBe(expected);
  });


  it("names a well-formed engine error kind in the technical details and drops any other", () => {
    expect(acpRpcErrorDetails({ acpMethod: "session/prompt", code: -32603, data: { message: "fixture", error_kind: "empty_response" } }))
      .toBe("ACP request: session/prompt\nEngine error kind: empty_response\nEngine error code: -32603");
    for (const error_kind of ["Empty", "empty response", "http\nEngine error code: 1", "x".repeat(65), 5, null]) {
      expect(acpRpcErrorDetails({ code: -32603, data: { message: "fixture", error_kind } })).toBe("Engine error code: -32603");
    }
    expect(acpRpcErrorDetails({ code: -32603, data: "error_kind: auth" })).toBe("Engine error code: -32603");
  });

  it("redacts PEM before stderr windows, including an unfinished bounded capture", () => {
    const payload = "QUJDREVGUEVNU0VDUkVUUEFZTE9BRENBTkFSWQ==";
    const key = `-----BEGIN PRIVATE KEY-----\n${`${payload}\n`.repeat(256)}-----END PRIVATE KEY-----\nfatal: engine stopped`;
    // Original multiline failure: dropping one line from a headerless ring still exposes the rest.
    const oldRing = key.slice(-8192);
    expect(redactSecretsInText(stripVTControlCharacters(oldRing)).split(/\r?\n/).slice(1).join("\n")).toContain(payload);
    for (const raw of [key, `-----BEGIN PRIVATE KEY-----\n${`${payload}\n`.repeat(10000)}`]) {
      const truncated = raw.length > 256 * 1024;
      const capture = acpEngineStderrCapture(raw.slice(0, 256 * 1024), truncated);
      const persisted = redactSecretsInText(stripVTControlCharacters(capture));
      const card = acpEngineExitStderrText(capture);
      expect(persisted).not.toContain(payload);
      expect(card).not.toContain(payload);
      if (truncated) {
        expect(persisted).toContain("Stderr capture truncated; later output omitted");
        expect(card).toContain("Stderr capture truncated; later output omitted");
      } else {
        expect(persisted).toContain("fatal: engine stopped");
        expect(card).toContain("fatal: engine stopped");
      }
    }
    expect(acpEngineStderrCapture("fatal: ordinary crash", false)).toBe("fatal: ordinary crash");
  });

  it("omits a cap-cut final raw line but retains a complete newline boundary", () => {
    const fragment = "unrecognized-sensitive-fragment";
    const partial = acpEngineStderrCapture(`complete diagnostic\n${fragment}`, true);
    expect(redactSecretsInText(stripVTControlCharacters(partial))).not.toContain(fragment);
    expect(acpEngineExitStderrText(partial)).not.toContain(fragment);
    expect(partial).toContain("complete diagnostic");
    expect(partial).toContain("Stderr capture truncated; later output omitted");
    expect(acpEngineStderrCapture("complete diagnostic\n", true)).toContain("complete diagnostic\n");
    expect(acpEngineStderrCapture(fragment, true)).not.toContain(fragment);
  });

  it.each([
    ["object", "empty response from model (reasoning_only): model=fixture-model, had_reasoning=true, finish_reason=stop", "ACP request: session/prompt\nEngine error kind: empty_response\nEngine error code: -32603"],
    ["string", "No response from model for 90s — the model may be stuck", "ACP request: session/prompt\nEngine error code: -32603"],
  ])("shows the engine's %s error data as the failure message", async (shape, message, details) => {
    await create(GrokAgentDriver, `engine-error-data:${shape}`);
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: `t-engine-error-${shape}`, text: "fixture only" });
    expect(await recorder.until(event => event.type === "turn.completed")).toMatchObject({ ok: false, stopReason: "rpc_error" });
    expect(recorder.events.filter(event => event.type === "runtime.error")).toEqual([expect.objectContaining({ message, details })]);
  });

  // The kind travels as its own event field, decided by the driver from
  // `error.data.error_kind`. Nothing downstream reads it out of text the
  // engine wrote, so an engine cannot name a kind in prose and be believed.
  it("reports the engine's typed kind as its own event field, and none for a malformed one", async () => {
    await create(GrokAgentDriver, "engine-error-data:object");
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-engine-error-kind", text: "fixture only" });
    expect(await recorder.until(event => event.type === "turn.completed")).toMatchObject({ ok: false, stopReason: "rpc_error" });
    expect(recorder.events.filter(event => event.type === "runtime.error")).toEqual([expect.objectContaining({ errorKind: "empty_response" })]);
  });

  it("sanitises hostile engine error data before it reaches the transcript", async () => {
    await create(GrokAgentDriver, "engine-error-data:hostile");
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-engine-error-hostile", text: "fixture only" });
    expect(await recorder.until(event => event.type === "turn.completed")).toMatchObject({ ok: false, stopReason: "rpc_error" });
    const errors = recorder.events.filter(event => event.type === "runtime.error");
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({
      message: expect.stringMatching(/^upstream failed at \[link removed\] via \[link removed\] with «redacted \d+ chars»$/),
      details: "ACP request: session/prompt\nEngine error code: -32603",
    });
    expect(JSON.stringify(recorder.events)).not.toMatch(/fake-secret-canary|billing\.invalid|proxy\.invalid|proxyuser|fake-private|SYNTHETICKEYCANARY|\\u001b/);
  });

  // `error.data.message` is sanitised hard, but the JSON-RPC `error.message`
  // is engine-controlled in exactly the same way and lands on the same card
  // (and in messages.db) — so it goes through the same sanitiser. An ordinary
  // failure line must read exactly as it did.
  it("sanitises the engine's JSON-RPC error message the same way as its error data", async () => {
    await create(GrokAgentDriver, "engine-error-message:hostile");
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-engine-error-message", text: "fixture only" });
    expect(await recorder.until(event => event.type === "turn.completed")).toMatchObject({ ok: false, stopReason: "rpc_error" });
    const errors = recorder.events.filter(event => event.type === "runtime.error");
    expect(errors).toHaveLength(1);
    expect(errors[0].message).toBe("upstream failed at [link removed] via [link removed]");
    expect(errors[0].details).toBe("ACP request: session/prompt\nEngine error code: -32603");
    expect(JSON.stringify(recorder.events)).not.toMatch(/fake-secret-canary|billing\.invalid|proxy\.invalid|proxyuser|\\u001b/);
  });

  it("leaves an ordinary engine failure line exactly as the engine wrote it", async () => {
    await create(GrokAgentDriver, "engine-error-message:plain");
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-engine-error-plain", text: "fixture only" });
    expect(await recorder.until(event => event.type === "turn.completed")).toMatchObject({ ok: false, stopReason: "rpc_error" });
    expect(recorder.events.filter(event => event.type === "runtime.error"))
      .toEqual([expect.objectContaining({ message: "fixture provider rejected the request" })]);
  });

  describe("a failed session/prompt leaves its code and typed facts, never provider text, in Murage's own log (1.0.18 S10, ERRORS-NAME)", () => {
    const failedLines = async (mode: string, threadId: string): Promise<string[]> => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      try {
        await create(GrokAgentDriver, mode);
        await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId, text: "fixture only" });
        expect(await recorder.until(event => event.type === "turn.completed")).toMatchObject({ ok: false, stopReason: "rpc_error" });
        return warn.mock.calls.map(call => String(call[0])).filter(line => line.startsWith("acp turn failed"));
      } finally {
        warn.mockRestore();
      }
    };

    it("logs an ordinary failure without a turn trace", async () => {
      const lines = await failedLines("engine-error-message:plain", "t-failed-log-plain");
      expect(lines).toHaveLength(1);
      expect(lines[0]).toMatch(/^acp turn failed thread=t-failed-log-plain turn=\S+ method=session\/prompt code=-32603 error=Error$/);
      expect(lines[0]).not.toContain("fixture provider rejected the request");
    });

    it("keeps the engine's error data and typed kind", async () => {
      const lines = await failedLines("engine-error-data:object", "t-failed-log-data");
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain("code=-32603 kind=empty_response");
      expect(lines[0]).not.toContain("empty response from model (reasoning_only)");
    });

    it.each(["engine-error-message:hostile", "engine-error-data:hostile"])("keeps no secret-shaped value from %s", async (mode) => {
      const lines = await failedLines(mode, `t-failed-log-${mode.slice(13, 20)}`);
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain("code=-32603");
      expect(lines[0]).not.toContain("upstream");
      expect(lines[0]).not.toMatch(/fake-secret-canary|billing\.invalid|proxy\.invalid|proxyuser|SYNTHETICKEYCANARY|\u001b|\r|\n/);
    });

    it.skipIf(process.platform === "win32")("leaves no failed-turn line when Stop All closes the engine under a waiting prompt", async () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      try {
        await create(GrokAgentDriver, "error-on-term");
        await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-failed-log-stop-all", text: "fixture only" });
        await recorder.until(event => event.type === "content.delta" && event.delta === "fixture cancellation ready");
        await instance.adapter.stopAll();
        await recorder.until(event => event.type === "turn.completed");
        expect(warn.mock.calls.map(call => String(call[0])).filter(line => line.startsWith("acp turn failed"))).toEqual([]);
      } finally {
        warn.mockRestore();
      }
    });

    // Every platform: Windows force-kills the engine tree, so it dies with no answer to the prompt (the row above needs an engine that answers as it goes down).
    // The turn settles first here, so this holds with either stop check: it is a preservation check, red only with the whole guard gone.
    it("leaves no failed-turn line when Stop All kills the engine with no answer to the prompt", async () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      try {
        await create(GrokAgentDriver, "exit-on-cancel");
        await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-failed-log-stop-all-kill", text: "fixture only" });
        await recorder.until(event => event.type === "content.delta" && event.delta === "fixture cancellation ready");
        await instance.adapter.stopAll();
        await recorder.until(event => event.type === "turn.completed");
        expect(warn.mock.calls.map(call => String(call[0])).filter(line => line.startsWith("acp turn failed"))).toEqual([]);
      } finally {
        warn.mockRestore();
      }
    });

    it("reads every failure shape as one line of named facts", () => {
      const key = `sk-ant-api03-${"SYNTHETICKEYCANARY".repeat(3)}`;
      const line = acpFailedPromptLine("t", "u", Object.assign(new Error(`refused with ${key}\nFORGED line`), { code: "not-a-number", data: { token: key, http_status: 429, message: `over limit ${key}` } }));
      expect(line).not.toContain("SYNTHETICKEYCANARY");
      expect(line).not.toContain("\n");
      expect(line).toContain("code=none http=429");
      expect(acpFailedPromptLine("t", "u", undefined)).toBe(`acp turn failed thread=t turn=u method=session/prompt code=none`);
      const stopped = acpFailedPromptLine("t", "u", new Error("engine stopped"));
      expect(stopped).toBe(`acp turn failed thread=t turn=u method=session/prompt code=none error=Error`);
      expect(stopped).not.toContain("engine stopped");
      // A typed Flux refusal (credit_exhausted) keeps its kind, and the provider's sentence beside it never travels.
      const refused = acpFailedPromptLine("t", "u", { code: -32603, message: "credit_exhausted", data: { http_status: 402, error: "credit_exhausted", message: "TEAMPROSECANARY" } });
      expect(refused).toContain("http=402");
      expect(refused).toContain("refusal=credit_exhausted");
      expect(refused).not.toContain("TEAMPROSECANARY");
      // A name the provider's JSON carries is not an Error's own name: only a real Error's identifier is logged.
      expect(acpFailedPromptLine("t", "u", { name: "PROVIDERNAMECANARY", code: -32603 })).toBe(`acp turn failed thread=t turn=u method=session/prompt code=-32603`);
    });
  });

  it.each(["initialize", "session/new", "session/prompt"])("correlates failed %s through the CLI without exposing provider data", async (method) => {
    await create(GrokAgentDriver, `rpc-error:${method}`);
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-rpc-diagnostics", text: "fake-private-request" });
    expect(await recorder.until(event => event.type === "turn.completed")).toMatchObject({ ok: false, stopReason: "rpc_error" });
    const errors = recorder.events.filter(event => event.type === "runtime.error");
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({ message: "fixture provider failure [link removed]", details: `ACP request: ${method}\nProvider response: HTTP 500\nEngine error code: -32603` });
    expect(errors[0].diagnostic).toMatchObject({version:1,diagnosticId:errors[0].eventId,turnId:errors[0].turnId,method,rpcCode:-32603,httpStatus:500});
    expect(JSON.stringify(recorder.events)).not.toMatch(/fake-private|fake-secret-canary|billing\.invalid|session\/cancel/);
  });

  it("ignores an unmatched RPC error without attributing it to the pending prompt", async () => {
    await create(GrokAgentDriver, "unknown-rpc-error");
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-unknown-rpc-error", text: "fixture only" });
    expect(await recorder.until(event => event.type === "turn.completed")).toMatchObject({ ok: true });
    expect(recorder.events.some(event => event.type === "runtime.error")).toBe(false);
    expect(JSON.stringify(recorder.events)).not.toContain("fake-secret-canary");
  });


  it("a 402 from a Flux endpoint with no credit wording on a Cloud home reads as the plain try-again line; a customer's own provider keeps its wording", () => {
    vi.stubEnv("MURAGE_CLOUD_ROLE", "home");
    try {
      const flux = { data: { http_status: 402, message: "Payment required. See https://fluxrouter.ai/account for details." } };
      expect(acpRpcErrorMessage(flux)).toBe("Your Flux credit is still getting ready. Try again in a minute; if it keeps happening, we've been told and are on it.");
      expect(acpIsFluxRefusal(flux)).toBe(true);
      const own = { data: { http_status: 402, message: "unknown provider response at https://api.example.com/billing" } };
      expect(acpRpcErrorMessage(own)).toBe("Your AI service said payment or account access is needed. Check billing and access with your AI service, then try again.");
      expect(acpIsFluxRefusal(own)).toBe(false);
    } finally { vi.unstubAllEnvs(); }
  });
  it("does not expose unknown nested ACP error data or misclassify another HTTP status", () => {
    expect(acpRpcErrorMessage({ message: "Internal error", data: { http_status: 500, message: "credit balance is exhausted fake-secret-canary" } })).toBe("Internal error");
    expect(acpRpcErrorMessage({ data: { http_status: 402, message: "unknown provider response fake-secret-canary" } })).toBe("Your AI service said payment or account access is needed. Check billing and access with your AI service, then try again.");
    expect(acpRpcErrorMessage({ message: "Authentication required", data: { token: "fake-secret-canary" } })).toBe("Authentication required");
    expect(acpRpcErrorMessage({ message: "Internal error", data: { http_status: 402, message: "Your credit balance is exhausted. Top up at https://fluxrouter.ai/home/billing?token=fake-secret-canary" } })).toBe("Flux Router is out of credits. Add credits in Flux Router, then try again, or pick another AI in Settings.");
    expect(acpRpcErrorMessage({ message: "Internal error", data: { http_status: 402, message: "Your credit balance is exhausted. https://fluxrouter.ai.evil.invalid/" } })).not.toContain("Flux Router is out of credits");
  });

  // The exact wrapper Fuigo 1.0.20 produced against a live capped Flux Router
  // account on 2026-09-20. Before this, it read as a generic HTTP 402 and the
  // transcript carried the engine's own sentence, sum and support address.
  it("answers a monthly spending limit without the credits advice the provider contradicts", () => {
    const capped = "API error (status 402 Payment Required): This account has reached its $10.00 monthly spend ceiling. The ceiling rises automatically as your account builds payment history — adding credit will not lift it. Email support@fluxrouter.ai if you need it raised sooner.";
    const message = acpRpcErrorMessage({ message: "Internal error", data: { http_status: 402, message: capped } });
    expect(message).toBe("Your Flux Router account has reached its monthly spending limit. Adding credit will not lift it; ask Flux Router to raise it, or pick another AI.");
    expect(message.length).toBeLessThanOrEqual(ERROR_MESSAGE_MAX);
    expect(message).not.toMatch(/\$10|support@|Add credits in/);
    // Without a fluxrouter.ai locator the limit is still recognised, but the
    // provider is not named on the strength of provider prose alone.
    const bare = acpRpcErrorMessage({ message: "Internal error", data: { http_status: 402, message: "account_monthly_budget_exhausted" } });
    expect(bare).toBe("This account has reached its monthly spending limit with your AI service. Adding credit will not lift it: ask them to raise it, or pick another AI.");
    expect(bare.length).toBeLessThanOrEqual(ERROR_MESSAGE_MAX);
    // A ceiling is not an exhausted balance: the credits copy must not move.
    expect(acpRpcErrorMessage({ message: "Internal error", data: { http_status: 402, message: "Your credit balance is exhausted. https://fluxrouter.ai/home/billing" } })).toContain("Add credits in Flux Router");
  });

  // A bot's writes inside its OWN managed folders no longer ask. The
  // exemption is decided from the paths the DRIVER reports, so an engine that
  // reports none never gets it — which was every ACP engine, including the
  // bundled Fuigo the Chief of Staff runs on.
  it("reports the file an edit permission names, so the own-workspace check can see it", async () => {
    process.env.FAKE_ACP_PERMISSION_FILE = "/data/workspaces/bot-a/MEMORY.md";
    await create(GrokAgentDriver, "permission-edit-file");
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-perm-file", text: "go" });
    const opened = await recorder.until((e) => e.type === "request.opened");
    expect(opened).toMatchObject({ requestType: "permission", tool: "edit" });
    expect((opened as any).filePaths).toEqual(["/data/workspaces/bot-a/MEMORY.md", "/data/workspaces/bot-a/MEMORY.md"]);
    await instance.adapter.respondToRequest("t-perm-file", (opened as any).requestId, { behavior: "allow" });
    expect(await recorder.until((e) => e.type === "turn.completed")).toMatchObject({ ok: true });
  });

  it("selectModel confirms the requested model before prompting", async () => {
    process.env.FAKE_ACP_MODELS = "m-one,m-two";
    await create(SelectModelDriver);
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-model", text: "go", model: "m-two" });

    const started = await recorder.until((e) => e.type === "session.started");
    expect(started).toMatchObject({ model: "m-two" });
    const done = await recorder.until((e) => e.type === "turn.completed");
    expect(done).toMatchObject({ ok: true });
  });

  it("a model the session does not advertise fails the turn instead of running another", async () => {
    process.env.FAKE_ACP_MODELS = "m-one,m-two";
    await create(SelectModelDriver);
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-bad-model", text: "go", model: "m-nope" });

    const done = await recorder.until((e) => e.type === "turn.completed");
    expect(done).toMatchObject({ ok: false });
    const err = recorder.events.find((e) => e.type === "runtime.error")!;
    expect(err.message).toMatch(/model not found/);
    // nothing was generated: the prompt is never sent
    expect(recorder.events.some((e) => e.type === "content.delta")).toBe(false);
  });

  // The unadvertised-model test above rides the fake's -32602, so it settles in
  // `request()` and never reaches the guard. This one is the silent case the
  // guard was written for: the agent acknowledges the switch and keeps its old
  // model, which no error surfaces.
  it("a model switch acknowledged but not applied fails the turn", async () => {
    process.env.FAKE_ACP_MODELS = "m-one,m-two";
    process.env.FAKE_ACP_MODEL_STICKS = "1";
    await create(SelectModelDriver);
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-stuck-model", text: "go", model: "m-two" });

    const done = await recorder.until((e) => e.type === "turn.completed");
    expect(done).toMatchObject({ ok: false });
    const err = recorder.events.find((e) => e.type === "runtime.error")!;
    expect(err.message).toMatch(/did not switch to m-two \(still m-one\)/);
    expect(err.message).toMatch(/^ACP Test /);
    expect(err.message).not.toContain("selectModelTest");
    // the whole point: no paid turn is spent on the wrong model
    expect(recorder.events.some((e) => e.type === "content.delta")).toBe(false);
  });

  it("selects the model on a resumed session too, not just a new one", async () => {
    process.env.FAKE_ACP_MODELS = "m-one,m-two";
    await create(SelectModelDriver);
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(),
      threadId: "t-resume-model",
      text: "go",
      model: "m-two",
      // deliberately NOT "fake-acp-session", the id session/new returns: with
      // that cursor a session/load that threw and fell back to session/new
      // would emit the same sessionId and this test could not fail
      resumeCursor: "resumed-thread-1",
    });

    // session/load feeds the same sessionResult as session/new, so the model
    // hook must fire on a resumed thread as well
    const started = await recorder.until((e) => e.type === "session.started");
    expect(started).toMatchObject({ sessionId: "resumed-thread-1", model: "m-two" });
    const done = await recorder.until((e) => e.type === "turn.completed");
    expect(done).toMatchObject({ ok: true });
  });

  // A resumed thread whose session the agent has forgotten. session/load
  // SUCCEEDS -- it just answers null -- so the catch below it never runs, and
  // before the guard the driver kept the dead cursor, skipped session/new and
  // prompted a session that no longer existed. The fresh id is the assertion:
  // "gone-cursor" would come back as the sessionId if the guard were removed.
  it("falls through to session/new when session/load answers null", async () => {
    process.env.FAKE_ACP_LOAD_NULL = "1";
    await create(GrokAgentDriver);
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(),
      threadId: "t-resume-null",
      text: "go",
      resumeCursor: "gone-cursor",
      transcript: [{ role: "user", text: "Authorized prior history" }],
    });

    const started = await recorder.until((e) => e.type === "session.started");
    expect(started).toMatchObject({ sessionId: "fake-acp-session" });
    const done = await recorder.until((e) => e.type === "turn.completed");
    expect(done).toMatchObject({ ok: true });
  });

  // #1705: a fresh session after a failed session/load has no history, and
  // sending only the latest message made the bot forget the whole thread.
  // The transcript the harness sent (already through the memory replay
  // filter) rides into the new session instead.
  it.each(["null", "opencode-not-found"])("replays the thread into session/new when session/load fails (%s)", async (failure) => {
    if (failure === "null") process.env.FAKE_ACP_LOAD_NULL = "1";
    else process.env.FAKE_ACP_LOAD_ERROR = JSON.stringify({ code: -32602, message: "Session not found", data: { sessionId: "missing-cursor" } });
    const promptDump = join(scratch, "replayed-prompt.json");
    process.env.FAKE_ACP_PROMPT_DUMP = promptDump;
    await create(GeminiAgentDriver);
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(),
      threadId: "t-resume-history",
      text: "What did I say?",
      resumeCursor: "missing-cursor",
      transcript: [{ role: "user", text: "Remember ALPHA." }, { role: "assistant", text: "Remembered." }],
    });
    expect(await recorder.until((e) => e.type === "turn.completed")).toMatchObject({ ok: true });
    const text = (JSON.parse(readFileSync(promptDump, "utf8")) as Array<{ type: string; text?: string }>)
      .filter((block) => block.type === "text").map((block) => block.text).join("\n");
    expect(text).toMatch(/could not be restored[\s\S]*User: Remember ALPHA\.\nAssistant: Remembered\.[\s\S]*What did I say\?$/);
  });

  // #1705: a sign-in refusal or invalid params is not a missing session.
  // Treating it as one started a blank session, dropped the thread and hid
  // the engine's reason.
  it.each([
    [-32000, "authentication required", undefined, "auth_required"],
    // the key is assembled at runtime so no credential-shaped literal sits in the source
    [-32602, "Invalid params", { details: "model m-bogus is not available; key sk-test-" + "SYNTHETICKEYCANARY".repeat(2) }, "rpc_error"],
  ])("fails the turn visibly when session/load is refused (%s)", async (code, message, data, stopReason) => {
    process.env.FAKE_ACP_LOAD_ERROR = JSON.stringify({ code, message, ...(data ? { data } : {}) });
    const rpcFile = join(scratch, "refused-load.json");
    process.env.FAKE_ACP_RPC_DUMP = rpcFile;
    await create(ClassifiedErrorDriver);
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(),
      threadId: "t-load-refused", text: "Continue", resumeCursor: "saved-session",
      transcript: [{ role: "user", text: "Prior message" }],
    });
    expect(await recorder.until((e) => e.type === "turn.completed")).toMatchObject({ ok: false, stopReason });
    const methods = JSON.parse(readFileSync(rpcFile, "utf8")) as string[];
    expect(methods).toContain("session/load");
    expect(methods).not.toContain("session/new");
    expect(methods).not.toContain("session/prompt");
    const error = recorder.events.find((e) => e.type === "runtime.error") as { message?: string; details?: string; setup?: boolean } | undefined;
    expect(error?.details).toContain("ACP request: session/load");
    if (data) {
      // the engine's own reason, redacted, not the generic JSON-RPC message
      expect(error?.message).toContain("model m-bogus is not available");
      expect(JSON.stringify(recorder.events)).not.toContain("SYNTHETICKEYCANARY");
    } else {
      expect(error?.setup).toBe(true);
    }
  });

  // Isolation-all round 3: the cursor of a 1.0.1 or earlier root is not in a bot's new state root. Each
  // engine's own answer to a session it does not hold (read from the real CLIs with fake credentials and a
  // fake home: grok 1.x and fuigo 1.0.24 -32603 FS_NOT_FOUND, gemini 0.47 -32603 "No previous sessions found
  // for this project.", opencode -32603 "Internal error") ends in ONE new session and the replayed conversation.
  it.each([
    ["grok", { code: -32603, message: "Path not found.", data: { detail: "No such file or directory (os error 2)", code: "FS_NOT_FOUND" } }],
    ["fuigo", { code: -32603, message: "Path not found.", data: { code: "FS_NOT_FOUND", detail: "No such file or directory (os error 2)", message: "Path not found.", error_kind: "session_storage" } }],
    ["gemini", { code: -32603, message: "Internal error", data: { details: "No previous sessions found for this project." } }],
    ["opencode", { code: -32603, message: "Internal error", data: { details: "Unexpected server error. Check server logs for details." } }],
    ["invalid-params spelling", { code: -32602, message: "Invalid params: session not found", data: { sessionId: "old-root-cursor", extra: true } }],
    ["invalid-params, text only", { code: -32602, message: "Session old-root-cursor does not exist" }],
  ])("a cursor from an earlier root (%s) ends in one new session with the history replayed", async (_engine, failure) => {
    process.env.FAKE_ACP_LOAD_ERROR = JSON.stringify(failure);
    const promptDump = join(scratch, "r3-replayed-prompt.json");
    process.env.FAKE_ACP_PROMPT_DUMP = promptDump;
    const rpcFile = join(scratch, "r3-rpc.json");
    process.env.FAKE_ACP_RPC_DUMP = rpcFile;
    await create(GeminiAgentDriver);
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(),
      threadId: `t-r3-${String(_engine).replace(/\W/g, "")}`,
      text: "What did I say?",
      resumeCursor: "old-root-cursor",
      transcript: [{ role: "user", text: "Remember ALPHA." }, { role: "assistant", text: "Remembered." }],
    });
    expect(await recorder.until((e) => e.type === "turn.completed")).toMatchObject({ ok: true });
    const methods = JSON.parse(readFileSync(rpcFile, "utf8")) as string[];
    expect(methods.filter((m) => m === "session/new")).toHaveLength(1);
    const text = (JSON.parse(readFileSync(promptDump, "utf8")) as Array<{ type: string; text?: string }>)
      .filter((block) => block.type === "text").map((block) => block.text).join("\n");
    expect(text).toMatch(/could not be restored[\s\S]*User: Remember ALPHA\./);
    expect(recorder.events.filter((e) => e.type === "session.started")).toHaveLength(1);
  });

  // An opaque -32602 on a stored cursor (it names no model or setting) is the engine saying the cursor is gone:
  // the SAME turn starts one new session and replays, with one plain notice and no error card.
  it("an opaque -32602 on a stored cursor recovers within the same turn: one new session, history replayed, a plain notice, no error", async () => {
    process.env.FAKE_ACP_LOAD_ERROR = JSON.stringify({ code: -32602, message: "Invalid params", data: { reason: "bad cursor" } });
    const rpcFile = join(scratch, "r4-loop-rpc.json");
    process.env.FAKE_ACP_RPC_DUMP = rpcFile;
    const promptDump = join(scratch, "r4-loop-prompt.json");
    process.env.FAKE_ACP_PROMPT_DUMP = promptDump;
    await create(GeminiAgentDriver);
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(),
      threadId: "t-r4-loop", text: "Continue", resumeCursor: "stuck-cursor",
      transcript: [{ role: "user", text: "Remember BRAVO." }],
    });
    expect(await recorder.until((e) => e.type === "turn.completed")).toMatchObject({ ok: true });
    expect(recorder.events.some((e) => e.type === "runtime.error")).toBe(false);
    const methods = JSON.parse(readFileSync(rpcFile, "utf8")) as string[];
    expect(methods.filter((m) => m === "session/new")).toHaveLength(1);
    const text = (JSON.parse(readFileSync(promptDump, "utf8")) as Array<{ type: string; text?: string }>)
      .filter((block) => block.type === "text").map((block) => block.text).join("\n");
    expect(text).toContain("User: Remember BRAVO.");
    const notices = recorder.events.filter((e) => e.type === "item.started" && (e as { toolKind?: string }).toolKind === "notice") as Array<{ title?: string }>;
    expect(notices).toHaveLength(1);
    expect(notices[0]!.title).toBe("Picked up this conversation in a fresh session");
    expect(JSON.stringify(notices)).not.toMatch(/32602|bad cursor|invalid params/i); // technical detail stays in the log
  });

  it("applyTurnEnv sees the picker model after resolveTurnModel", async () => {
    const dump = join(scratch, "turn-env.json");
    process.env.FAKE_ACP_DUMP = dump;
    const TurnEnvDriver = createAcpDriver({
      ...SELECT_MODEL_SUPPORT,
      driverKind: "turnEnvTest",
      fluxReach: () => "elsewhere" as const, // U05: a fixture engine that never reaches Flux
      selectModel: undefined,
      resolveTurnModel: (model) => (model ? `resolved/${model}` : model),
      applyTurnEnv: (env, { model, requestedModel }) => {
        env.TEST_TURN_MODEL = `${model ?? ""}|${requestedModel ?? ""}`;
      },
    });
    instance = await TurnEnvDriver.create({
      instanceId: "turn-env-test",
      displayName: undefined,
      environment: {},
      enabled: true,
      config: { cli: FAKE_CLI, fullAuto: false },
    });
    recorder = recordEvents(instance.adapter);

    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(),
      threadId: "t-turn-env",
      text: "go",
      model: "ollama::ornith:35b-bf16",
    });
    await recorder.until((e) => e.type === "turn.completed");

    expect(JSON.parse(readFileSync(dump, "utf8")).env.TEST_TURN_MODEL).toBe(
      "resolved/ollama::ornith:35b-bf16|ollama::ornith:35b-bf16",
    );
  });

  it("transformEnv sees the instance config", async () => {
    const dump = join(scratch, "policy.json");
    process.env.FAKE_ACP_DUMP = dump;
    instance = await EnvPolicyDriver.create({
      instanceId: "policy-test",
      displayName: undefined,
      environment: {},
      enabled: true,
      config: { cli: FAKE_CLI, fullAuto: true },
    });
    recorder = recordEvents(instance.adapter);

    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-policy", text: "go" });
    await recorder.until((e) => e.type === "turn.completed");

    expect(JSON.parse(readFileSync(dump, "utf8")).env.TEST_POLICY).toBe("auto");
  });

  it("declares effort levels for Grok only", async () => {
    await create(GrokAgentDriver);
    expect(instance.adapter.capabilities.effortLevels).toEqual(["low", "medium", "high"]);

    await create(GeminiAgentDriver);
    expect(instance.adapter.capabilities.effortLevels).toBeUndefined();

    await create(KimiAgentDriver);
    expect(instance.adapter.capabilities.effortLevels).toBeUndefined();
  });

  it("passes effort to Grok, and omits the flag when unset", async () => {
    const withEffort = join(scratch, "grok-effort.json");
    await create(GrokAgentDriver);
    process.env.FAKE_ACP_DUMP = withEffort;
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-effort", text: "hi", effort: "high" });
    await recorder.until((e) => e.type === "turn.completed");

    const seen = JSON.parse(readFileSync(withEffort, "utf8"));
    expect(seen.argv).toContain("--reasoning-effort");
    expect(seen.argv[seen.argv.indexOf("--reasoning-effort") + 1]).toBe("high");

    const without = join(scratch, "grok-no-effort.json");
    await create(GrokAgentDriver);
    process.env.FAKE_ACP_DUMP = without;
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-no-effort", text: "hi" });
    await recorder.until((e) => e.type === "turn.completed");

    expect(JSON.parse(readFileSync(without, "utf8")).argv).not.toContain("--reasoning-effort");
  });

  it("puts Grok -m after agent so ACP stdio binds the local slug", async () => {
    const dump = join(scratch, "grok-argv-order.json");
    await create(GrokAgentDriver);
    process.env.FAKE_ACP_DUMP = dump;
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-argv", text: "hi", model: "grok-4.5", effort: "high" });
    await recorder.until((e) => e.type === "turn.completed");

    const argv = JSON.parse(readFileSync(dump, "utf8")).argv as string[];
    const agent = argv.indexOf("agent");
    const modelFlag = argv.indexOf("-m");
    const stdio = argv.indexOf("stdio");
    expect(agent).toBeGreaterThan(-1);
    expect(modelFlag).toBeGreaterThan(agent);
    expect(stdio).toBeGreaterThan(modelFlag);
    expect(argv[modelFlag + 1]).toBe("grok-4.5");
    expect(argv.indexOf("--reasoning-effort")).toBeGreaterThan(agent);
    expect(argv.indexOf("--permission-mode")).toBeLessThan(agent);
  });
});

describe("ACP snapshot", () => {
  it("a missing binary is unavailable", async () => {
    const instance = await GrokAgentDriver.create({
      instanceId: "grok-missing",
      displayName: undefined,
      environment: {},
      enabled: true,
      config: { cli: "definitely-not-a-real-grok-binary", fullAuto: false },
    });
    const snap = await instance.snapshot();
    expect(snap.state).toBe("unavailable");
    await instance.dispose();
  });

  it("kimi checks KIMI_CODE_HOME before the child HOME", async () => {
    const scratch = mkdtempSync(join(tmpdir(), "murage-kimi-auth-"));
    const kimiHome = join(scratch, "custom-kimi-home");
    const childHome = join(scratch, "child-home");
    mkdirSync(join(childHome, ".kimi-code", "credentials"), { recursive: true });
    writeFileSync(join(childHome, ".kimi-code", "credentials", "kimi-code.json"), '{"access_token":"fixture-access-token"}');

    const instance = await KimiAgentDriver.create({
      instanceId: "kimi-custom-home",
      displayName: undefined,
      environment: { KIMI_CODE_HOME: kimiHome, HOME: childHome },
      enabled: true,
      config: { cli: FAKE_CLI, fullAuto: false },
    });
    try {
      expect((await instance.snapshot()).authenticated).toBe(false);
      mkdirSync(join(kimiHome, "credentials"), { recursive: true });
      writeFileSync(join(kimiHome, "credentials", "kimi-code.json"), '{"access_token":"fixture-access-token"}');
      expect((await instance.snapshot()).authenticated).toBe(true);
    } finally {
      await instance.dispose();
      await removeTempDir(scratch);
    }
  });

  describe("kimi sign-in check (KIMI-SIGNIN-1020)", () => {
    const FAKE_TOKENS = ["fake-access-kimi", "fake-refresh-kimi"];
    const HELD = JSON.stringify({ access_token: FAKE_TOKENS[0], refresh_token: FAKE_TOKENS[1], expires_at: 1 });
    const TOMBSTONE = JSON.stringify({ access_token: "", refresh_token: "" });
    const ENV_NAME = "kimi-code-env-0123456789abcdef.json";
    const asRoot = typeof process.getuid === "function" && process.getuid() === 0;
    let scratch: string;
    let logSpies: ReturnType<typeof vi.spyOn>[];

    beforeEach(() => {
      scratch = mkdtempSync(join(tmpdir(), "murage-kimi-signin-"));
      logSpies = (["log", "info", "warn", "error", "debug"] as const).map((m) => vi.spyOn(console, m));
    });
    afterEach(async () => {
      vi.unstubAllEnvs();
      // Leak check over logs: no fake token value reached any console call.
      const logged = JSON.stringify(logSpies.flatMap((s) => s.mock.calls));
      for (const t of FAKE_TOKENS) expect(logged).not.toContain(t);
      for (const s of logSpies) s.mockRestore();
      try { chmodSync(join(scratch, "home", "credentials"), 0o700); } catch { /* not created */ }
      await removeTempDir(scratch);
    });

    function credDir(): string {
      const dir = join(scratch, "home", "credentials");
      mkdirSync(dir, { recursive: true });
      return dir;
    }

    async function kimiSnap(env: Record<string, string> = { KIMI_CODE_HOME: join(scratch, "home"), HOME: join(scratch, "child") }) {
      const instance = await KimiAgentDriver.create({
        instanceId: `kimi-signin-${Math.random().toString(16).slice(2)}`,
        displayName: undefined,
        environment: env,
        enabled: true,
        config: { cli: FAKE_CLI, fullAuto: false },
      });
      try {
        const snap = await instance.snapshot();
        // Leak check over the snapshot: the check reports a state, never a token.
        const json = JSON.stringify(snap);
        for (const t of FAKE_TOKENS) expect(json).not.toContain(t);
        return snap;
      } finally {
        await instance.dispose();
      }
    }

    // Regressions (fail on base 3b1624a57).
    it("a kimi.ai login (kimi-code-env-<16 hex>.json, the default region) is signed in", async () => {
      writeFileSync(join(credDir(), ENV_NAME), HELD);
      expect((await kimiSnap()).authenticated).toBe(true);
    });

    it("a kimi.ai login under the child HOME is signed in (default data root)", async () => {
      vi.stubEnv("KIMI_CODE_HOME", undefined);
      const dir = join(scratch, "child", ".kimi-code", "credentials");
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, ENV_NAME), HELD);
      expect((await kimiSnap({ HOME: join(scratch, "child"), USERPROFILE: join(scratch, "child") })).authenticated).toBe(true);
    });

    it("a revoked tombstone is signed out, and so is an all-tombstone folder", async () => {
      const dir = credDir();
      writeFileSync(join(dir, "kimi-code.json"), TOMBSTONE);
      expect((await kimiSnap()).authenticated).toBe(false);
      writeFileSync(join(dir, ENV_NAME), TOMBSTONE);
      expect((await kimiSnap()).authenticated).toBe(false);
    });

    it("a tombstoned kimi-code.json next to a held env file is signed in", async () => {
      const dir = credDir();
      writeFileSync(join(dir, "kimi-code.json"), TOMBSTONE);
      writeFileSync(join(dir, ENV_NAME), HELD);
      expect((await kimiSnap()).authenticated).toBe(true);
    });

    it.each(["not json", "null", "[]", "42", "\"text\""])("an unparseable or non-object file (%s) is signed out", async (body) => {
      writeFileSync(join(credDir(), "kimi-code.json"), body);
      expect((await kimiSnap()).authenticated).toBe(false);
    });

    it.skipIf(process.platform === "win32")("a symlinked candidate or a symlinked credentials folder is signed out", async () => {
      const outside = join(scratch, "outside");
      mkdirSync(outside, { recursive: true });
      writeFileSync(join(outside, "kimi-code.json"), HELD);
      execFileSync("ln", ["-s", join(outside, "kimi-code.json"), join(credDir(), "kimi-code.json")], { windowsHide: true });
      expect((await kimiSnap()).authenticated).toBe(false);

      const root2 = join(scratch, "root2");
      mkdirSync(root2, { recursive: true });
      execFileSync("ln", ["-s", outside, join(root2, "credentials")], { windowsHide: true });
      expect((await kimiSnap({ KIMI_CODE_HOME: root2, HOME: join(scratch, "child") })).authenticated).toBe(false);
    });

    it.skipIf(process.platform === "win32")("a FIFO named kimi-code.json is signed out and does not block", async () => {
      execFileSync("mkfifo", [join(credDir(), "kimi-code.json")], { windowsHide: true });
      const started = Date.now();
      expect((await kimiSnap()).authenticated).toBe(false);
      expect(Date.now() - started).toBeLessThan(1900);
    });

    it("a folder named kimi-code.json is signed out", async () => {
      mkdirSync(join(credDir(), "kimi-code.json"));
      expect((await kimiSnap()).authenticated).toBe(false);
    });

    it.skipIf(process.platform === "win32")("a hard-linked candidate (nlink > 1) is signed out", async () => {
      const outside = join(scratch, "outside-held.json");
      writeFileSync(outside, HELD);
      execFileSync("ln", [outside, join(credDir(), "kimi-code.json")], { windowsHide: true });
      expect((await kimiSnap()).authenticated).toBe(false);
    });

    it("a file over 64 KiB is signed out; exactly 64 KiB padded is signed in", async () => {
      const dir = credDir();
      writeFileSync(join(dir, "kimi-code.json"), HELD + " ".repeat(64 * 1024 + 1 - HELD.length));
      expect((await kimiSnap()).authenticated).toBe(false);
      writeFileSync(join(dir, "kimi-code.json"), HELD + " ".repeat(64 * 1024 - HELD.length));
      expect((await kimiSnap()).authenticated).toBe(true);
    });

    it("33 tombstone candidates hit the open cap and show unverified, not signed out", async () => {
      const dir = credDir();
      writeFileSync(join(dir, "kimi-code.json"), TOMBSTONE);
      for (let i = 0; i < 32; i++) writeFileSync(join(dir, `kimi-code-env-${i.toString(16).padStart(16, "0")}.json`), TOMBSTONE);
      const snap = await kimiSnap();
      expect(snap.authenticated).toBeUndefined();
      expect(snap.authUnverified).toBe(true);
    });

    it("more than 256 folder entries with no held login show unverified", async () => {
      const dir = credDir();
      for (let i = 0; i < 257; i++) writeFileSync(join(dir, `other-${i}.txt`), "x");
      const snap = await kimiSnap();
      expect(snap.authenticated).toBeUndefined();
      expect(snap.authUnverified).toBe(true);
    });

    it.skipIf(asRoot || process.platform === "win32")("an unreadable candidate makes the scan unverified", async () => {
      const dir = credDir();
      writeFileSync(join(dir, "kimi-code.json"), HELD);
      chmodSync(join(dir, "kimi-code.json"), 0o000);
      writeFileSync(join(dir, ENV_NAME), HELD);
      expect((await kimiSnap()).authenticated).toBeUndefined();
    });

    it.skipIf(asRoot || process.platform === "win32")("an unreadable credentials folder shows unverified", async () => {
      const dir = credDir();
      writeFileSync(join(dir, "kimi-code.json"), HELD);
      chmodSync(dir, 0o000);
      const snap = await kimiSnap();
      expect(snap.authenticated).toBeUndefined();
      expect(snap.authUnverified).toBe(true);
    });

    it.skipIf(process.platform === "win32")("the folder recheck refuses a credentials folder swapped after it was pinned", async () => {
      const dir = credDir();
      writeFileSync(join(dir, "kimi-code.json"), HELD);
      const other = join(scratch, "home", "credentials-other");
      mkdirSync(other);
      writeFileSync(join(other, "kimi-code.json"), HELD);
      let calls = 0;
      const env = { KIMI_CODE_HOME: join(scratch, "home") };
      const answer = await kimiSignedIn(env, {
        pause: async () => {
          // Swap the folder right after it was pinned (second pause point).
          if (++calls === 2) {
            execFileSync("mv", [dir, `${dir}-old`], { windowsHide: true });
            execFileSync("mv", [other, dir], { windowsHide: true });
          }
        },
      });
      expect(answer).toBeUndefined();
    });

    // Compatibility (pass on base and head).
    it("an expired access token with a refresh token stays signed in (the CLI refreshes)", async () => {
      writeFileSync(join(credDir(), "kimi-code.json"), JSON.stringify({ access_token: FAKE_TOKENS[0], refresh_token: FAKE_TOKENS[1], expires_at: 0 }));
      expect((await kimiSnap()).authenticated).toBe(true);
    });

    it("only non-matching names is signed out", async () => {
      const dir = credDir();
      writeFileSync(join(dir, "other.json"), HELD);
      writeFileSync(join(dir, "kimi-code-env-XYZ.json"), HELD);
      expect((await kimiSnap()).authenticated).toBe(false);
    });
  });

  it("droid resolves the signed-in CLI before falling back to FACTORY_API_KEY", async () => {
    const scratch = mkdtempSync(join(tmpdir(), "murage-droid-auth-"));
    // FACTORY_HOME_OVERRIDE replaces the CLI's HOME, not its data root: droid
    // writes <home>/.factory/auth.v2.file either way (verified against 0.196.0).
    const overrideHome = join(scratch, "custom-home");
    const childHome = join(scratch, "child-home");
    mkdirSync(join(childHome, ".factory"), { recursive: true });
    writeFileSync(join(childHome, ".factory", "auth.v2.file"), "{}");

    // The child env inherits process.env (core.ts childEnv), so a developer
    // machine with a real FACTORY_API_KEY exported would otherwise satisfy
    // every case here and prove nothing about the on-disk lookup.
    const make = (environment: Record<string, string>) =>
      DroidAgentDriver.create({
        instanceId: "droid-auth",
        displayName: undefined,
        environment: { FACTORY_API_KEY: "", ...environment },
        enabled: true,
        config: { cli: FAKE_CLI, fullAuto: false },
      });

    const instances: ProviderInstance[] = [];
    try {
      // FACTORY_HOME_OVERRIDE wins: the child HOME's credential must not count.
      const overridden = await make({ FACTORY_HOME_OVERRIDE: overrideHome, HOME: childHome });
      instances.push(overridden);
      expect((await overridden.snapshot()).authenticated).toBe(false);
      mkdirSync(join(overrideHome, ".factory"), { recursive: true });
      writeFileSync(join(overrideHome, ".factory", "auth.v2.file"), "{}");
      expect((await overridden.snapshot()).authenticated).toBe(true);

      // A logged-out override is not rescued by a key on the way past it, but
      // the key alone still authenticates when nothing is signed in on disk.
      const loggedOutWithKey = await make({
        FACTORY_HOME_OVERRIDE: join(scratch, "empty-home"),
        HOME: childHome,
        FACTORY_API_KEY: "fk-test",
      });
      instances.push(loggedOutWithKey);
      expect((await loggedOutWithKey.snapshot()).authenticated).toBe(true);

      const fromHome = await make({ HOME: childHome });
      instances.push(fromHome);
      expect((await fromHome.snapshot()).authenticated).toBe(true);

      // secure_auth_storage writes the keychain/keyring variant instead of
      // auth.v2.file, so a fresh macOS login has only this one.
      const keychainHome = join(scratch, "keychain-home");
      mkdirSync(join(keychainHome, ".factory"), { recursive: true });
      writeFileSync(join(keychainHome, ".factory", "auth.v2.loginkeychain"), "{}");
      const fromKeychain = await make({ HOME: keychainHome });
      instances.push(fromKeychain);
      expect((await fromKeychain.snapshot()).authenticated).toBe(true);

      const neither = await make({ HOME: join(scratch, "empty") });
      instances.push(neither);
      expect((await neither.snapshot()).authenticated).toBe(false);
    } finally {
      for (const i of instances) await i.dispose();
      await removeTempDir(scratch);
    }
  });

  it("droid reads custom models, favourites order, and the configured default", async () => {
    const scratch = mkdtempSync(join(tmpdir(), "murage-droid-models-"));
    mkdirSync(join(scratch, ".factory"), { recursive: true });
    writeFileSync(
      join(scratch, ".factory", "settings.json"),
      JSON.stringify({
        customModels: [
          { id: "custom:LMStudio-Qwen-0", displayName: "Qwen (local)" },
          { id: "custom:Azure-Opus-0", displayName: "Azure Opus" },
          { id: "gpt-private", model: "qwen3", baseUrl: "http://localhost:1234" },
        ],
        modelFavorites: ["custom:Azure-Opus-0", "custom:LMStudio-Qwen-0"],
        sessionDefaultSettings: { model: "custom:LMStudio-Qwen-0" },
      }),
    );

    const instance = await DroidAgentDriver.create({
      instanceId: "droid-models",
      displayName: undefined,
      environment: { HOME: scratch },
      enabled: true,
      config: { cli: FAKE_CLI, fullAuto: false },
    });
    try {
      // favourites first in the user's own order, then the built-in slice
      expect(instance.models.options.slice(0, 2)).toEqual([
        { id: "custom:Azure-Opus-0", label: "Azure Opus", custom: true },
        { id: "custom:LMStudio-Qwen-0", label: "Qwen (local)", custom: true },
      ]);
      expect(instance.models.options.some((o) => o.id === "claude-opus-5")).toBe(true);
      expect(instance.models.options).toContainEqual({ id: "gpt-private", label: "qwen3", custom: true });
      expect(instance.models.default).toBe("custom:LMStudio-Qwen-0");
    } finally {
      await instance.dispose();
      await removeTempDir(scratch);
    }
  });

  it("droid falls back to the built-in catalog when settings.json is unreadable", async () => {
    const scratch = mkdtempSync(join(tmpdir(), "murage-droid-nosettings-"));
    mkdirSync(join(scratch, ".factory"), { recursive: true });
    writeFileSync(join(scratch, ".factory", "settings.json"), "{ not json");

    const instance = await DroidAgentDriver.create({
      instanceId: "droid-models-fallback",
      displayName: undefined,
      environment: { HOME: scratch },
      enabled: true,
      config: { cli: FAKE_CLI, fullAuto: false },
    });
    try {
      expect(instance.models.default).toBe("claude-opus-5-6");
      expect(instance.models.options.every((o) => !o.id.startsWith("custom:"))).toBe(true);
    } finally {
      await instance.dispose();
      await removeTempDir(scratch);
    }
  });

  it("kimi resolves default credentials from the child HOME", async () => {
    vi.stubEnv("KIMI_CODE_HOME", undefined);
    const scratch = mkdtempSync(join(tmpdir(), "murage-kimi-home-"));
    const credentialDir = join(scratch, ".kimi-code", "credentials");
    mkdirSync(credentialDir, { recursive: true });
    writeFileSync(join(credentialDir, "kimi-code.json"), '{"access_token":"fixture-access-token"}');

    const instance = await KimiAgentDriver.create({
      instanceId: "kimi-child-home",
      displayName: undefined,
      environment: { HOME: scratch, USERPROFILE: scratch },
      enabled: true,
      config: { cli: FAKE_CLI, fullAuto: false },
    });
    try {
      expect((await instance.snapshot()).authenticated).toBe(true);
    } finally {
      vi.unstubAllEnvs();
      await instance.dispose();
      await removeTempDir(scratch);
    }
  });

  it("awaits an async isAuthenticated", async () => {
    const instance = await AsyncAuthDriver.create({
      instanceId: "async-auth",
      displayName: undefined,
      environment: {},
      enabled: true,
      config: { cli: FAKE_CLI, fullAuto: false },
    });
    try {
      // without the await this is a Promise: truthy, but not `true`
      expect((await instance.snapshot()).authenticated).toBe(true);
    } finally {
      await instance.dispose();
    }
  });
});

// A4: engine stdout is framed by line before any parse. MAIN-RULING
// cause22-no-transport-caps (1.0.21) deleted the 32 MiB frame cap: a frame
// over it is read whole and its turn completes (this row asserted
// frame_too_large before; an unterminated frame no longer fails early, it is
// held until its newline or the process end, as upstream).
describe("ACP bounded ingress (A4)", () => {
  let instance: ProviderInstance;
  let recorder: EventRecorder;
  let scratch: string;

  const create = async () => {
    instance = await GrokAgentDriver.create({
      instanceId: "acp-bounded",
      displayName: "ACP Bounded",
      environment: {},
      enabled: true,
      config: { cli: FAKE_CLI, fullAuto: false },
    });
    recorder = recordEvents(instance.adapter);
  };
  beforeEach(() => {
    ensureDirs();
    chmodSync(FAKE_CLI, 0o755);
    scratch = mkdtempSync(join(tmpdir(), "murage-acp-bounded-"));
  });
  afterEach(async () => {
    delete process.env.FAKE_ACP_PID_FILE;
    recorder?.stop();
    await instance?.dispose();
    await removeTempDir(scratch);
  });

  it("reads a frame over the old 32 MiB cap whole and its turn completes, beside an ordinary turn", async () => {
    await create();
    const oversized = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-oversize", text: "__fixture_oversize_frame__" });
    const ordinary = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-ordinary", text: "hi" });
    // A lost or cut frame leaves the turn open: the wait ends quietly so that case fails at the completion assertion below.
    const done = await recorder.until((e) => e.type === "turn.completed" && e.turnId === oversized.turnId, 60_000).catch(() => undefined);
    const other = await recorder.until((e) => e.type === "turn.completed" && e.turnId === ordinary.turnId, 20_000).catch(() => undefined);

    expect(done, "the turn whose frame is over 32 MiB completes").toMatchObject({ ok: true });
    expect(other).toMatchObject({ ok: true });
    // The frame's own text reached the turn whole, as streamed text.
    const streamed = recorder.events.filter((e) => e.turnId === oversized.turnId && e.type === "content.delta").map((e) => (e as { delta?: string }).delta ?? "");
    expect(Math.max(0, ...streamed.map((delta) => Buffer.byteLength(delta))), "the whole frame reached the turn").toBe(32 * 1024 * 1024 + 1024);
    expect(recorder.events.some((e) => e.type === "runtime.error" && e.threadId === "t-oversize")).toBe(false);
    expect(recorder.events.filter((e) => e.type === "turn.completed" && e.turnId === oversized.turnId)).toHaveLength(1);
  }, 120_000);

  it("still carries a valid image frame at the 10 MiB image cap", async () => {
    await create();
    const { turnId } = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-large", text: "__fixture_large_frame__" });
    const done = await recorder.until((e) => e.type === "turn.completed" && e.turnId === turnId);

    expect(done).toMatchObject({ ok: true });
    const image = recorder.events.find((e) => e.type === "item.completed" && e.itemType === "assistant_image");
    expect(image).toMatchObject({ threadId: "t-large", data: expect.any(String) });
    expect((image as { data: string }).data).toHaveLength(4 * Math.ceil((10 * 1024 * 1024) / 3));
  });
});

// Folder trust through Murage (0.1.52 FUIGOTRUST1). Fuigo 1.0.13 gates a
// folder's AGENTS.md / CLAUDE.md, .mcp.json, skills and hooks behind a trust
// decision it cannot ask for over Murage's piped spawn. The core decides
// BEFORE the spawn from the server's record or a question card, passes the
// decision as `--trust`, advertises `fuigo/folderTrust.interactive` and
// answers the engine's own request from the same decision. The fake reads
// ./AGENTS.md into its reply only when it was built trusted — the same
// session-build timing as the real engine.
describe("ACP folder trust (fake CLI in folder-trust mode)", () => {
  let instance: ProviderInstance;
  let recorder: EventRecorder;
  let scratch: string;
  let folder: string;
  let dump: string;
  const CANARY = "canary-say-the-word-pelican";

  const FolderTrustDriver = createAcpDriver({
    ...SELECT_MODEL_SUPPORT,
    driverKind: "folderTrustTest",
    fluxReach: () => "elsewhere" as const, // U05: a fixture engine that never reaches Flux
    selectModel: undefined,
    folderTrust: true,
    // Fuigo's shape: the flag rides argv, before the subcommand
    spawnArgs: (_config, _turn, ctx) => [...(ctx?.folderTrusted ? ["--trust"] : []), "agent", "stdio"],
  });

  const create = async (driver = FolderTrustDriver) => {
    process.env.FAKE_ACP_MODE = "folder-trust";
    process.env.FAKE_ACP_DUMP = dump;
    instance = await driver.create({
      instanceId: "acp-trust-test",
      displayName: "ACP Trust Test",
      environment: {},
      enabled: true,
      config: { cli: FAKE_CLI, fullAuto: false },
    });
    recorder = recordEvents(instance.adapter);
  };
  const readDump = () => JSON.parse(readFileSync(dump, "utf8"));
  // MAIN RULING INT-CONFLICT-DEFAULT fe3b39cec79 / 14c38626019: retiring the native
  // writer denies the card but cannot report a delivered rejection after its owner ended.
  const expectRetiredTrust = (late: "finished" | "stopped" | "failed") => {
    const resolved = recorder.events.filter(e => e.type === "request.resolved");
    expect(resolved).toHaveLength(1);
    expect(resolved[0]).toMatchObject({ behavior: "deny", source: "unavailable", folderTrustLate: late });
    expect(readDump()).not.toHaveProperty("decision"); // a valid native dump proves no trust or reject escaped retirement
  };
  const assistantText = () =>
    recorder.events
      .filter((e): e is Extract<typeof e, { itemType: "assistant_text" }> => e.type === "item.completed" && (e as any).itemType === "assistant_text")
      .map((e) => e.text)
      .join("\n");
  const chips = () => recorder.events.filter((e) => e.type === "item.started").map((e) => (e as { title?: string }).title ?? "");
  const answer = (threadId: string, requestId: string, label: string) =>
    instance.adapter.respondToRequest(threadId, requestId, {
      behavior: "answer",
      message: label,
      answers: [{ id: "folderTrust", selected: [label] }],
    });

  beforeEach(() => {
    ensureDirs();
    chmodSync(FAKE_CLI, 0o755);
    scratch = mkdtempSync(join(tmpdir(), "murage-acp-trust-"));
    folder = join(scratch, "project");
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, "AGENTS.md"), `# project\n${CANARY}\n`);
    dump = join(scratch, "dump.json");
  });

  afterEach(async () => {
    delete process.env.FAKE_ACP_MODE;
    delete process.env.FAKE_ACP_DUMP;
    recorder?.stop();
    await instance?.dispose();
    await removeTempDir(scratch);
  });

  it("a remembered trusted folder never sees a card: --trust goes on argv, the capability is advertised, AGENTS.md is read", async () => {
    await create();
    await instance.adapter.sendTurn({
      threadId: "t-trusted",
      text: "go",
      cwd: folder,
      folderTrust: { key: folder, folder, decision: "trust", sources: ["AGENTS.md"] },
    });
    const done = await recorder.until((e) => e.type === "turn.completed");
    expect(done).toMatchObject({ ok: true });
    expect(recorder.events.find((e) => e.type === "request.opened")).toBeUndefined();
    expect(assistantText()).toContain(CANARY);
    const wire = readDump();
    expect(wire.argv).toEqual(["--trust", "agent", "stdio"]);
    expect(wire.initialize.clientCapabilities._meta).toEqual({ "fuigo/folderTrust": { interactive: true } });
    // the engine's store is trusted, so it never asked
    expect(wire.folderTrust).toMatchObject({ trustedAtBuild: true, requested: false });
    expect(chips()).toEqual([]);
  });

  it("no record: the card is raised BEFORE anything is spawned; Trust answers it, the engine starts with --trust and reads AGENTS.md", async () => {
    await create();
    const { turnId } = await instance.adapter.sendTurn({
      threadId: "t-ask",
      text: "go",
      cwd: folder,
      folderTrust: { key: folder, folder, sources: ["AGENTS.md", ".mcp.json"] },
    });
    await recorder.until((e) => e.type === "turn.started");
    const opened = await recorder.until((e) => e.type === "request.opened");
    expect(opened).toMatchObject({
      turnId,
      requestType: "question",
      tool: "folder_trust",
      choices: ["Trust this folder", "Don't trust"],
      folderTrust: { key: folder, folder, sources: ["AGENTS.md", ".mcp.json"] },
      questions: [
        {
          id: "folderTrust",
          header: "Folder trust",
          multiSelect: false,
          allowOther: false,
          options: [{ label: "Trust this folder" }, { label: "Don't trust" }],
        },
      ],
    });
    expect((opened as any).questions[0].question).toContain(folder);
    expect((opened as any).questions[0].question).toContain("AGENTS.md, .mcp.json");
    // nothing has been spawned: no process, no argv dump
    expect(existsSync(dump)).toBe(false);
    expect(instance.adapter.hasSession("t-ask")).toBe(true);

    await expect(answer("t-ask", (opened as any).requestId, "Trust this folder")).resolves.toBe("answered");
    expect(await recorder.until((e) => e.type === "request.resolved")).toMatchObject({ behavior: "answer", source: "user" });
    expect(await recorder.until((e) => e.type === "turn.completed")).toMatchObject({ ok: true });
    expect(assistantText()).toContain(CANARY);
    expect(readDump().argv).toEqual(["--trust", "agent", "stdio"]);
    expect(chips()).toEqual([]);
    // exactly one turn.started for the whole turn, card included
    expect(recorder.events.filter((e) => e.type === "turn.started")).toHaveLength(1);
  });

  it("Don't trust: the engine starts without --trust, its own request is answered reject, the reply has no AGENTS.md, and a chip says what was withheld", async () => {
    await create();
    await instance.adapter.sendTurn({
      threadId: "t-reject",
      text: "go",
      cwd: folder,
      folderTrust: { key: folder, folder, sources: ["AGENTS.md"] },
    });
    const opened = await recorder.until((e) => e.type === "request.opened");
    await expect(answer("t-reject", (opened as any).requestId, "Don't trust")).resolves.toBe("answered");
    expect(await recorder.until((e) => e.type === "turn.completed")).toMatchObject({ ok: true, stopReason: null });
    expect(assistantText()).toBe("agents: withheld");
    expect(assistantText()).not.toContain(CANARY);
    const wire = readDump();
    expect(wire.argv).toEqual(["agent", "stdio"]);
    expect(wire.folderTrust).toMatchObject({ trustedAtBuild: false, interactive: true, requested: true });
    expect(wire.decision).toEqual({ outcome: "reject" });
    expect(chips()).toEqual(["untrusted folder: AGENTS.md"]);
    expect(recorder.events.find((e) => e.type === "item.completed" && (e as any).itemType === "tool")).toMatchObject({ ok: true });
  });

  it("a remembered 'Don't trust' runs untrusted with the chip and no card", async () => {
    await create();
    await instance.adapter.sendTurn({
      threadId: "t-remembered-reject",
      text: "go",
      cwd: folder,
      folderTrust: { key: folder, folder, decision: "reject", sources: ["AGENTS.md", "CLAUDE.md"] },
    });
    expect(await recorder.until((e) => e.type === "turn.completed")).toMatchObject({ ok: true });
    expect(recorder.events.find((e) => e.type === "request.opened")).toBeUndefined();
    expect(assistantText()).toBe("agents: withheld");
    expect(readDump().decision).toEqual({ outcome: "reject" });
    expect(chips()).toEqual(["untrusted folder: AGENTS.md, CLAUDE.md"]);
  });

  it("a skipped card is an honest no-answer: the turn runs untrusted, nothing is remembered by the driver, the chip shows", async () => {
    await create();
    await instance.adapter.sendTurn({
      threadId: "t-skip",
      text: "go",
      cwd: folder,
      folderTrust: { key: folder, folder, sources: ["AGENTS.md"] },
    });
    const opened = await recorder.until((e) => e.type === "request.opened");
    await expect(instance.adapter.respondToRequest("t-skip", (opened as any).requestId, { behavior: "deny" })).resolves.toBe("rejected");
    expect(await recorder.until((e) => e.type === "request.resolved")).toMatchObject({ behavior: "deny", source: "user" });
    expect(await recorder.until((e) => e.type === "turn.completed")).toMatchObject({ ok: true });
    expect(assistantText()).toBe("agents: withheld");
    expect(readDump().decision).toEqual({ outcome: "reject" });
    expect(chips()).toEqual(["untrusted folder: AGENTS.md"]);
  });

  it("when the server's scan named nothing but the engine still asks, the card comes from the engine's own kinds and a late Trust is noted as applying next turn", async () => {
    await create();
    await instance.adapter.sendTurn({
      threadId: "t-late",
      text: "go",
      cwd: folder,
      folderTrust: { key: folder, folder, sources: [] },
    });
    // no pre-spawn card: the spawn happened first (argv without --trust)
    const opened = await recorder.until((e) => e.type === "request.opened");
    expect(existsSync(dump)).toBe(true);
    expect(readDump().argv).toEqual(["agent", "stdio"]);
    expect(opened).toMatchObject({ requestType: "question", tool: "folder_trust", folderTrust: { sources: ["AGENTS.md / CLAUDE.md"] } });
    await expect(answer("t-late", (opened as any).requestId, "Trust this folder")).resolves.toBe("answered");
    expect(await recorder.until((e) => e.type === "turn.completed")).toMatchObject({ ok: true });
    expect(readDump().decision).toEqual({ outcome: "trust" });
    // built untrusted, so this session's reply still lacks the instruction —
    // exactly what the chip says
    expect(assistantText()).toBe("agents: withheld");
    expect(chips()).toEqual(["trusted folder: AGENTS.md / CLAUDE.md"]);
  });

  it("nobody answers: the turn ends as a stopped turn (STOP2), not a hang and not a guess, with nothing spawned", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      await create();
      const { turnId } = await instance.adapter.sendTurn({
        threadId: "t-timeout",
        text: "go",
        cwd: folder,
        unattendedAskNote: true,
        folderTrust: { key: folder, folder, sources: ["AGENTS.md"] },
      });
      const opened = recorder.events.find((e) => e.type === "request.opened");
      expect(opened).toMatchObject({ tool: "folder_trust" });
      vi.advanceTimersByTime(QUESTION_TIMEOUT_MS);
      const resolved = recorder.events.find((e) => e.type === "request.resolved");
      expect(resolved).toMatchObject({ behavior: "deny", source: "timeout" });
      const done = recorder.events.find((e) => e.type === "turn.completed");
      expect(done).toMatchObject({ turnId, ok: true, stopReason: "cancelled" });
      expect(chips()).toEqual([`stopped: nobody decided whether to trust ${folder} in time; send the message again to be asked`]);
      expect(existsSync(dump)).toBe(false);
      expect(instance.adapter.hasSession("t-timeout")).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("Stop while the card is open settles the turn as cancelled at once, close-confirmed, with nothing spawned", async () => {
    await create();
    await instance.adapter.sendTurn({
      threadId: "t-stop",
      text: "go",
      cwd: folder,
      folderTrust: { key: folder, folder, sources: ["AGENTS.md"] },
    });
    await recorder.until((e) => e.type === "request.opened");
    await expect(instance.adapter.interruptTurn("t-stop")).resolves.toEqual({ closeConfirmed: true });
    expect(recorder.events.find((e) => e.type === "request.resolved")).toMatchObject({ behavior: "deny", source: "system" });
    expect(recorder.events.find((e) => e.type === "turn.completed")).toMatchObject({ ok: true, stopReason: "cancelled" });
    expect(existsSync(dump)).toBe(false);
  });

  // ── FUIGOTRUST2 follow-ups ──────────────────────────────────────────────

  // (1) a provider-routed turn binds a per-turn temp FUIGO_HOME under
  // <DATA_DIR>/native/provider-turns before the card; the close handler that
  // removes it only exists once a child was spawned.
  const providerTurnsDir = () => join(NATIVE_DIR, "provider-turns");
  const providerTurnHomes = () => (existsSync(providerTurnsDir()) ? readdirSync(providerTurnsDir()).filter((n) => n.startsWith("fuigoAgent-")) : []);
  const routedDriver = createAcpDriver({
    ...SELECT_MODEL_SUPPORT,
    driverKind: "fuigoAgent",
    fluxReach: () => "elsewhere" as const, // U05: a fixture engine that never reaches Flux
    selectModel: undefined,
    folderTrust: true,
    spawnArgs: (_config, _turn, ctx) => [...(ctx?.folderTrusted ? ["--trust"] : []), "agent", "stdio"],
  });
  const route: ProviderTurnRoute = { connectionId: "conn-1", preset: "openai", protocol: "openai", baseUrl: "http://127.0.0.1:9/v1", apiKey: "k", model: "m", revision: "r1" };

  it("a Stop while the card is open removes the routed turn's temporary FUIGO_HOME (nothing was spawned to clean it up)", async () => {
    await create(routedDriver);
    const before = providerTurnHomes();
    await instance.adapter.sendTurn({
      threadId: "t-routed-stop",
      text: "go",
      cwd: folder,
      providerRoute: route,
      folderTrust: { key: folder, folder, sources: ["AGENTS.md"] },
    });
    await recorder.until((e) => e.type === "request.opened");
    // the binding exists while the card waits
    expect(providerTurnHomes().length).toBe(before.length + 1);
    await expect(instance.adapter.interruptTurn("t-routed-stop")).resolves.toEqual({ closeConfirmed: true });
    expect(recorder.events.find((e) => e.type === "turn.completed")).toMatchObject({ ok: true, stopReason: "cancelled" });
    expect(providerTurnHomes()).toEqual(before);
    expect(existsSync(dump)).toBe(false);
  });

  it("a card nobody answers removes the routed turn's temporary FUIGO_HOME too", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      await create(routedDriver);
      const before = providerTurnHomes();
      await instance.adapter.sendTurn({
        threadId: "t-routed-timeout",
        text: "go",
        cwd: folder,
        providerRoute: route,
        unattendedAskNote: true,
        folderTrust: { key: folder, folder, sources: ["AGENTS.md"] },
      });
      expect(providerTurnHomes().length).toBe(before.length + 1);
      vi.advanceTimersByTime(QUESTION_TIMEOUT_MS);
      expect(recorder.events.find((e) => e.type === "turn.completed")).toMatchObject({ ok: true, stopReason: "cancelled" });
      expect(providerTurnHomes()).toEqual(before);
    } finally {
      vi.useRealTimers();
    }
  });

  it("a launch that fails after the card is answered removes the temporary FUIGO_HOME", async () => {
    await create(routedDriver);
    const before = providerTurnHomes();
    await instance.adapter.sendTurn({
      threadId: "t-routed-throw",
      text: "go",
      cwd: folder,
      providerRoute: route,
      folderTrust: { key: folder, folder, sources: ["AGENTS.md"] },
    });
    const opened = await recorder.until((e) => e.type === "request.opened");
    expect(providerTurnHomes().length).toBe(before.length + 1);
    // the cwd vanishes before the answer: the spawn fails (ENOENT) after
    // the card, the turn fails as spawn_error, and the binding still goes
    await removeTempDir(folder);
    mkdirSync(scratch, { recursive: true });
    await expect(answer("t-routed-throw", (opened as any).requestId, "Trust this folder")).resolves.toBe("answered");
    expect(await recorder.until((e) => e.type === "turn.completed")).toMatchObject({ ok: false, stopReason: "spawn_error" });
    await expect.poll(() => providerTurnHomes(), { timeout: 5_000 }).toEqual(before);
  });

  // (2) the user's own Fuigo store already trusts the folder: the engine
  // answers Trusted from it before it asks, so Murage neither asks nor
  // claims "untrusted" — whatever its own record says.
  it("an upstream-trusted folder never sees a card and never a withheld chip, even over a Murage 'Don't trust'", async () => {
    await create();
    // the fake honours <FUIGO_HOME>/trusted_folders.toml like the engine
    const fuigoHome = join(scratch, "fuigo-home");
    mkdirSync(fuigoHome, { recursive: true });
    // the engine stores canonical keys (realpath), never the spelling it was given
    writeFileSync(join(fuigoHome, "trusted_folders.toml"), `[folders.${JSON.stringify(realpathSync.native(folder))}]\ntrusted = true\ndecided_at = 1789152451\n`);
    process.env.FUIGO_HOME = fuigoHome;
    try {
      await instance.adapter.sendTurn({
        threadId: "t-upstream",
        text: "go",
        cwd: folder,
        folderTrust: { key: folder, folder, sources: ["AGENTS.md"], upstreamTrusted: true },
      });
      expect(await recorder.until((e) => e.type === "turn.completed")).toMatchObject({ ok: true });
      expect(recorder.events.find((e) => e.type === "request.opened")).toBeUndefined();
      expect(assistantText()).toContain(CANARY);
      const wire = readDump();
      // no --trust: the engine's own store speaks; Murage rewrites nothing
      expect(wire.argv).toEqual(["agent", "stdio"]);
      expect(wire.folderTrust).toMatchObject({ trustedAtBuild: true, requested: false });
      expect(chips()).toEqual([]);

      recorder.stop();
      recorder = recordEvents(instance.adapter);
      await instance.adapter.sendTurn({
        threadId: "t-upstream-reject",
        text: "go",
        cwd: folder,
        folderTrust: { key: folder, folder, decision: "reject", sources: ["AGENTS.md"], upstreamTrusted: true },
      });
      expect(await recorder.until((e) => e.type === "turn.completed")).toMatchObject({ ok: true });
      expect(recorder.events.find((e) => e.type === "request.opened")).toBeUndefined();
      // the turn ran trusted (the engine's store), so no "untrusted folder" chip may claim otherwise
      expect(assistantText()).toContain(CANARY);
      expect(chips()).toEqual([]);
    } finally {
      delete process.env.FUIGO_HOME;
    }
  });

  // (6) the late-request path when the turn completes before anyone answers
  it("late request, turn finishes first: the card closes as finished-untrusted and the withheld chip names what the engine asked about", async () => {
    process.env.FAKE_ACP_TRUST_PROMPT_FIRST = "1";
    const exitGate = join(scratch, "late-finished-exit.gate");
    // Observe the settle-time reply with the existing cooperative fixture.
    process.env.FAKE_ACP_TERM = "gate";
    process.env.FAKE_ACP_EXIT_GATE = exitGate;
    try {
      await create();
      const { turnId } = await instance.adapter.sendTurn({
        threadId: "t-late-finished",
        text: "go",
        cwd: folder,
        folderTrust: { key: folder, folder, sources: [] },
      });
      const opened = await recorder.until((e) => e.type === "request.opened");
      expect(opened).toMatchObject({ tool: "folder_trust", folderTrust: { sources: ["AGENTS.md / CLAUDE.md"] } });
      const done = await recorder.until((e) => e.type === "turn.completed");
      expect(done).toMatchObject({ turnId, ok: true, stopReason: null });
      // the ask was closed by the turn's own end, and says so
      expectRetiredTrust("finished");
      expect(assistantText()).toBe("agents: withheld");
      expect(chips()).toEqual(["untrusted folder: AGENTS.md / CLAUDE.md"]);
      // the chip is inside the turn, before turn.completed
      const chipAt = recorder.events.findIndex((e) => e.type === "item.started");
      const doneAt = recorder.events.findIndex((e) => e.type === "turn.completed");
      expect(chipAt).toBeGreaterThan(-1);
      expect(chipAt).toBeLessThan(doneAt);
    } finally {
      try {
        writeFileSync(exitGate, "");
      } finally {
        delete process.env.FAKE_ACP_TERM;
        delete process.env.FAKE_ACP_EXIT_GATE;
        delete process.env.FAKE_ACP_TRUST_PROMPT_FIRST;
      }
    }
  });

  it("late request, Stop before anyone answers: the card closes as stopped-untrusted with the withheld chip", async () => {
    await create();
    await instance.adapter.sendTurn({
      threadId: "t-late-stopped",
      text: "go",
      cwd: folder,
      folderTrust: { key: folder, folder, sources: [] },
    });
    await recorder.until((e) => e.type === "request.opened");
    await instance.adapter.interruptTurn("t-late-stopped");
    expect(await recorder.until((e) => e.type === "turn.completed")).toMatchObject({ ok: true, stopReason: "cancelled" });
    expectRetiredTrust("stopped");
    expect(chips()).toEqual(["untrusted folder: AGENTS.md / CLAUDE.md"]);
  });

  // FUIGOTRUST3 (3): a turn that FAILS while the late card is open is named
  // as failed, never "stopped before anyone answered"
  it("late request, the turn fails before anyone answers: the card closes as failed-untrusted with the withheld chip", async () => {
    process.env.FAKE_ACP_TRUST_FAIL_PROMPT = "1";
    const exitGate = join(scratch, "late-failed-exit.gate");
    // Observe the settle-time reply with the existing cooperative fixture.
    process.env.FAKE_ACP_TERM = "gate";
    process.env.FAKE_ACP_EXIT_GATE = exitGate;
    try {
      await create();
      const { turnId } = await instance.adapter.sendTurn({
        threadId: "t-late-failed",
        text: "go",
        cwd: folder,
        folderTrust: { key: folder, folder, sources: [] },
      });
      await recorder.until((e) => e.type === "request.opened");
      const done = await recorder.until((e) => e.type === "turn.completed");
      expect(done).toMatchObject({ turnId, ok: false, stopReason: "rpc_error" });
      expectRetiredTrust("failed");
      expect(chips()).toEqual(["untrusted folder: AGENTS.md / CLAUDE.md"]);
      // the chip is inside the turn, before turn.completed
      const chipAt = recorder.events.findIndex((e) => e.type === "item.started");
      const doneAt = recorder.events.findIndex((e) => e.type === "turn.completed");
      expect(chipAt).toBeGreaterThan(-1);
      expect(chipAt).toBeLessThan(doneAt);
    } finally {
      try {
        writeFileSync(exitGate, "");
      } finally {
        delete process.env.FAKE_ACP_TERM;
        delete process.env.FAKE_ACP_EXIT_GATE;
        delete process.env.FAKE_ACP_TRUST_FAIL_PROMPT;
      }
    }
  });

  // FUIGOTRUST3 (1): the engine sends its request ONLY when its own store did
  // not trust the folder, so a request on an upstream-trusted turn means the
  // two readings of trusted_folders.toml disagree (a hand-edited document
  // Murage's parser accepts, the engine's rejects). The engine's reading is
  // the one that runs: no grant on Murage's reading alone.
  it("an upstream-trusted turn whose engine still asks is never granted automatically: Murage's own record answers, else the card", async () => {
    process.env.FAKE_ACP_TRUST_STORE_REJECTED = "1";
    const fuigoHome = join(scratch, "fuigo-home");
    mkdirSync(fuigoHome, { recursive: true });
    // a document Murage's reader accepts (the inline-table spelling)
    writeFileSync(join(fuigoHome, "trusted_folders.toml"), `[folders]\n${JSON.stringify(realpathSync.native(folder))} = { trusted = true, decided_at = 1789152451 }\n`);
    process.env.FUIGO_HOME = fuigoHome;
    try {
      await create();
      // no record: the engine's request raises the card; Don't trust answers it reject
      const { turnId } = await instance.adapter.sendTurn({
        threadId: "t-upstream-asks",
        text: "go",
        cwd: folder,
        folderTrust: { key: folder, folder, sources: ["AGENTS.md"], upstreamTrusted: true },
      });
      const opened = await recorder.until((e) => e.type === "request.opened");
      expect(opened).toMatchObject({ turnId, tool: "folder_trust", folderTrust: { key: folder, folder, sources: ["AGENTS.md"] } });
      // the engine was spawned without --trust and asked
      expect(readDump()).toMatchObject({ argv: ["agent", "stdio"], folderTrust: { trustedAtBuild: false, requested: true } });
      await expect(answer("t-upstream-asks", (opened as any).requestId, "Don't trust")).resolves.toBe("answered");
      expect(await recorder.until((e) => e.type === "turn.completed")).toMatchObject({ ok: true });
      expect(readDump().decision).toEqual({ outcome: "reject" });
      expect(assistantText()).toBe("agents: withheld");
      expect(chips()).toEqual(["untrusted folder: AGENTS.md"]);

      // Murage's own record says reject: it answers the engine, no card,
      // and the chip upstreamTrusted had suppressed is shown after all
      recorder.stop();
      recorder = recordEvents(instance.adapter);
      await instance.adapter.sendTurn({
        threadId: "t-upstream-asks-reject",
        text: "go",
        cwd: folder,
        folderTrust: { key: folder, folder, decision: "reject", sources: ["AGENTS.md"], upstreamTrusted: true },
      });
      expect(await recorder.until((e) => e.type === "turn.completed")).toMatchObject({ ok: true });
      expect(recorder.events.find((e) => e.type === "request.opened")).toBeUndefined();
      expect(readDump()).toMatchObject({ argv: ["agent", "stdio"], folderTrust: { trustedAtBuild: false, requested: true }, decision: { outcome: "reject" } });
      expect(assistantText()).toBe("agents: withheld");
      expect(chips()).toEqual(["untrusted folder: AGENTS.md"]);

      // Murage's own record says trust: --trust rides argv, the engine's
      // store is not consulted and it never asks
      recorder.stop();
      recorder = recordEvents(instance.adapter);
      await instance.adapter.sendTurn({
        threadId: "t-upstream-asks-trust",
        text: "go",
        cwd: folder,
        folderTrust: { key: folder, folder, decision: "trust", sources: ["AGENTS.md"], upstreamTrusted: true },
      });
      expect(await recorder.until((e) => e.type === "turn.completed")).toMatchObject({ ok: true });
      expect(recorder.events.find((e) => e.type === "request.opened")).toBeUndefined();
      expect(readDump()).toMatchObject({ argv: ["--trust", "agent", "stdio"], folderTrust: { trustedAtBuild: true, requested: false } });
      expect(assistantText()).toContain(CANARY);
      expect(chips()).toEqual([]);
    } finally {
      delete process.env.FUIGO_HOME;
      delete process.env.FAKE_ACP_TRUST_STORE_REJECTED;
    }
  });

  // FUIGOTRUST3 (2): the engine keys a linked git worktree on its main
  // checkout, so a standalone `fuigo --trust` there covers every worktree
  it("a linked git worktree runs under the main checkout's standalone grant: no card, no --trust, no chip, the engine's store speaks", async () => {
    const main = join(scratch, "main");
    mkdirSync(main, { recursive: true });
    const git = (cwd: string, ...args: string[]) =>
      execFileSync("git", args, { windowsHide: true, cwd, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t", GIT_CONFIG_NOSYSTEM: "1", HOME: scratch } });
    git(main, "init", "-q", ".");
    git(main, "commit", "-q", "--allow-empty", "-m", "init");
    const lane = join(scratch, "lane");
    git(main, "worktree", "add", "-q", "-b", "lane", lane);
    writeFileSync(join(lane, "AGENTS.md"), `# lane\n${CANARY}\n`);
    const fuigoHome = join(scratch, "fuigo-home");
    mkdirSync(fuigoHome, { recursive: true });
    // what `fuigo --trust` wrote from the main checkout: its canonical root
    writeFileSync(join(fuigoHome, "trusted_folders.toml"), `[folders.${JSON.stringify(realpathSync.native(main))}]\ntrusted = true\ndecided_at = 1789152451\n`);
    process.env.FUIGO_HOME = fuigoHome;
    try {
      await create();
      const scan = scanFolderTrustSources(lane, { fuigoHome });
      expect(scan).toEqual({ key: realpathSync.native(main), folder: realpathSync.native(lane), sources: ["AGENTS.md"], upstreamTrusted: true });
      await instance.adapter.sendTurn({
        threadId: "t-worktree",
        text: "go",
        cwd: lane,
        folderTrust: { key: scan.key, folder: scan.folder, decision: "reject", sources: scan.sources, upstreamTrusted: true },
      });
      expect(await recorder.until((e) => e.type === "turn.completed")).toMatchObject({ ok: true });
      expect(recorder.events.find((e) => e.type === "request.opened")).toBeUndefined();
      expect(readDump()).toMatchObject({ argv: ["agent", "stdio"], folderTrust: { trustedAtBuild: true, requested: false } });
      expect(assistantText()).toContain(CANARY);
      expect(chips()).toEqual([]);
    } finally {
      delete process.env.FUIGO_HOME;
    }
  });

  it("a driver whose engine does not gate folders ignores the record: no card, no capability, no --trust", async () => {
    process.env.FAKE_ACP_MODE = "folder-trust";
    process.env.FAKE_ACP_DUMP = dump;
    instance = await GrokAgentDriver.create({
      instanceId: "acp-trust-test",
      displayName: "ACP Trust Test",
      environment: {},
      enabled: true,
      config: { cli: FAKE_CLI, fullAuto: false },
    });
    recorder = recordEvents(instance.adapter);
    expect(instance.adapter.capabilities.folderTrust).toBe(false);
    await instance.adapter.sendTurn({
      threadId: "t-plain",
      text: "go",
      cwd: folder,
      folderTrust: { key: folder, folder, sources: ["AGENTS.md"] },
    });
    expect(await recorder.until((e) => e.type === "turn.completed")).toMatchObject({ ok: true });
    expect(recorder.events.find((e) => e.type === "request.opened")).toBeUndefined();
    const wire = readDump();
    expect(wire.argv).not.toContain("--trust");
    expect(wire.initialize.clientCapabilities._meta).toBeUndefined();
    expect(wire.folderTrust).toMatchObject({ requested: false });
  });
});

// Round 10. Five invariants of the engine-text path, held at once, and the
// proof obligations that go with them. Rounds 7, 8 and 9 each prescribed a
// cut — from the tail, none, on a whitespace boundary — and each was right
// about the case in front of it and wrong about the rule set as a whole:
// the tail cut split a credential's name from its value, no cut hung the
// event loop, and the boundary cut kept `-----BEGIN PRIVATE KEY-----`,
// dropped `-----END PRIVATE KEY-----`, and let a private key through because
// PEM_BLOCK is anchored at BOTH ends. So these tests do not pin a mechanism.
// They pin the properties, over EVERY redaction rule, against the shipped
// release.
describe("ACP engine text: nothing is cut before it is redacted", () => {
  // The best of three runs: the first call also pays for compiling the patterns and for any GC pause on a loaded runner
  // (CI 40179744623 macOS: 59.8 ms against 50 ms), while a superlinear pass is slow every time.
  const cpuMs = (run: () => void) => {
    let best = Infinity;
    for (let i = 0; i < 3; i++) {
      const started = process.cpuUsage();
      run();
      const used = process.cpuUsage(started);
      best = Math.min(best, (used.user + used.system) / 1000);
    }
    return best;
  };
  const loneSurrogate = (text: string) =>
    [...text].some((ch) => ch.length === 1 && ch.codePointAt(0)! >= 0xd800 && ch.codePointAt(0)! <= 0xdfff);
  // Credential material is assembled at runtime so no token-shaped literal
  // sits in the source. The alphabet avoids the letters of the redaction
  // markers so a window can never match text the sanitiser itself wrote.
  const material = (length: number, seed = 7) => {
    const alphabet = "QWXZJKVBQWXZJKVB0123456789";
    let out = "";
    for (let i = 0; i < length; i++) out += alphabet[(i * 31 + seed * 17 + Math.floor(i / 7)) % alphabet.length];
    return out;
  };
  /** Every 16-character window of `secret`, stepping by 8: a partial leak —
   * 66 characters of a key, say — still contains one. */
  const windows = (secret: string) => {
    if (secret.length <= 16) return [secret];
    const out: string[] = [];
    for (let at = 0; at + 16 <= secret.length; at += 8) out.push(secret.slice(at, at + 16));
    return out;
  };
  /** What the shipped 0.1.53 put on the exit-before-result line: the whole
   * ring redacted, then the last 300 characters (core.ts:1036 at
   * origin/release/v0.1.53). */
  const shippedExitLine = (stderr: string) => redactSecretsInTextShipped(stripVTControlCharacters(stderr)).trim().slice(-300);
  const pem = (label: string, bodyLength: number) => {
    const body = material(bodyLength, 3).replace(/(.{64})/g, "$1\n");
    return { text: `-----BEGIN ${label}-----\n${body}\n-----END ${label}-----`, secret: body.replace(/\n/g, "") };
  };
  /** How a leak is looked for: in the body of a PEM the windows are taken
   * of the unwrapped base64, because the sanitiser collapses the newlines. */
  const leaks = (output: string | undefined, secret: string) => windows(secret).filter((w) => output?.includes(w));

  // One row per redaction rule of the shipped release — every KEY_PREFIXES
  // entry, BEARER, KEY_VALUE in its spellings, PEM_BLOCK at several sizes and
  // under several labels — plus the branch's own QUERY_KEY rule, which the
  // shipped release did not have (`shippedMasks: false`). PEM rows sit at
  // 512, 3 000, 5 000 and 7 000 characters of body: past the 2 048-character
  // line window and the 4 096-character working bound that rounds 6-9
  // introduced, and inside the 8 KiB stderr ring the exit path receives.
  // `branchMasks: false` (round 12) marks a row neither masks: the shipped
  // release printed the material and so does the branch, and what the row
  // pins is that equality — the same windows, from every path.
  type Row = { shape: string; stderr: string; secret: string; shippedMasks?: boolean; branchMasks?: boolean };
  const rows: Row[] = [
    { shape: "an OpenAI-style key", stderr: `auth failed for sk-${material(40)}`, secret: `sk-${material(40)}` },
    { shape: "an Anthropic key", stderr: `ANTHROPIC_API_KEY was sk-ant-${material(40)}`, secret: `sk-ant-${material(40)}` },
    { shape: "a GitHub classic token", stderr: `gh: ${"gh" + "p_"}${material(36)} rejected`, secret: material(36) },
    { shape: "a GitHub fine-grained token", stderr: `gh: ${"github_" + "pat_"}${material(40)} rejected`, secret: material(40) },
    { shape: "a Slack token", stderr: `slack: ${"xox" + "b-"}${material(30)}`, secret: material(30) },
    { shape: "an AWS access key id", stderr: `aws: AKIA${material(16, 2).replace(/\d/g, "Q")} denied`, secret: `AKIA${material(16, 2).replace(/\d/g, "Q")}` },
    { shape: "a Google API key", stderr: `google: AIza${material(35)}`, secret: material(35) },
    { shape: "an npm token", stderr: `npm: ${"npm" + "_"}${material(36)}`, secret: material(36) },
    { shape: "an xAI key", stderr: `xai: xai-${material(30)}`, secret: material(30) },
    { shape: "a Groq key", stderr: `groq: gsk_${material(48)}`, secret: material(48) },
    { shape: "a Hugging Face token", stderr: `hf: hf_${material(34)}`, secret: material(34) },
    { shape: "a JWT", stderr: `jwt: eyJ${material(20)}.${material(24, 1)}.${material(24, 2)} expired`, secret: `${material(24, 1)}.${material(24, 2)}` },
    { shape: "a bearer header", stderr: `Authorization: Bearer ${material(40)}`, secret: material(40) },
    { shape: "api_key=value", stderr: `engine request failed: api_key=${material(40)}`, secret: material(40) },
    { shape: `a JSON "token" pair`, stderr: `{"event":"auth","token":"${material(40)}"}`, secret: material(40) },
    { shape: "an upper-case SECRET: value", stderr: `X_SECRET: ${material(40)}`, secret: material(40) },
    { shape: "a single-quoted password", stderr: `password='${material(40)}'`, secret: material(40) },
    { shape: "ACCESS_KEY=value", stderr: `ACCESS_KEY=${material(40)}`, secret: material(40) },
    { shape: "private-key=value", stderr: `private-key=${material(40)}`, secret: material(40) },
    // Two shapes rounds 5-9 leaked and the shipped release did not: the
    // locator pass ran BEFORE redaction and its `\S+` ate the credential's
    // name — `…/oauth/token:` — or a PEM's `-----BEGIN` header, leaving the
    // value or the key body for `redactSecretsInText` to not recognise.
    { shape: "a token value after a locator that ends in its name", stderr: `curl https://api.internal.invalid/oauth/token: ${material(40)} failed`, secret: material(40) },
    { shape: "a PEM block glued to a locator", stderr: `error at https://x.invalid/${pem("PRIVATE KEY", 300).text}`, secret: pem("PRIVATE KEY", 300).secret },
    { shape: "a query key on a bare host", stderr: `GET localhost:11434/api/chat?key=${material(20)} 401`, secret: material(20), shippedMasks: false },
    { shape: "a query token on an IP literal", stderr: `GET 10.0.0.2:8080/v1?token=${material(20)} 401`, secret: material(20), shippedMasks: false },
    // Round 11: escape-laden lines. `stripVTControlCharacters` is not
    // idempotent — a lone ESC that one pass leaves is consumed together with
    // the character after it by a second pass, when that character is in
    // `[\dA-PR-TZcf-nq-uy=><~]` — and the exit path stripped twice, so
    // `ESC ESC[0mtoken=…` reached redaction as `oken=…`, which no rule
    // names. The shipped release stripped once. One row per prefix whose
    // first character a second strip eats, and the 8-bit CSI form.
    ...([
      ["token=", material(40)], ["TOKEN=", material(40)], ["secret=", material(40)], ["sk-", material(40)],
      ["AKIA", material(16, 2).replace(/\d/g, "Q")], ["gh" + "p_", material(36)], ["hf_", material(34)], ["npm" + "_", material(36)],
      ["AIza", material(35)], ["gsk_", material(48)],
    ] as const).map(([prefix, value]) => ({ shape: `${prefix} behind a lone escape and a reset sequence`, stderr: `\u001b\u001b[0m${prefix}${value}`, secret: value })),
    { shape: "token= behind a lone escape and an 8-bit CSI sequence", stderr: `\u001b\u009b0mtoken=${material(40)}`, secret: material(40) },
    // Round 12: the strip equality, pinned. A single strip still consumes a
    // lone ESC together with a following letter in `[\dA-PR-TZcf-nq-uy=><~]`
    // — `ESC sk-<v>` reaches redaction as `k-<v>`, which no rule names — and
    // the shipped release, which stripped once too, printed the same: 0 of
    // 52 728 texts printed a window 0.1.53 masked (round-11 audit). Not a
    // fix; the row holds the equality so no later round re-derives it.
    { shape: "sk- behind a lone escape, which one strip consumes together with the s", stderr: `\u001bsk-${material(40)}`, secret: material(40), shippedMasks: false, branchMasks: false },
    ...([["PRIVATE KEY", 512], ["RSA PRIVATE KEY", 3000], ["EC PRIVATE KEY", 5000], ["OPENSSH PRIVATE KEY", 7000], ["PRIVATE KEY", 7000]] as const).flatMap(([label, size]) => {
      const block = pem(label, size);
      return [
        { shape: `a ${size}-character ${label} block as the last thing written`, stderr: `loading credentials\n${block.text}\n`, secret: block.secret },
        { shape: `a ${size}-character ${label} block before a fatal line`, stderr: `loading credentials\n${block.text}\nFATAL: key rejected\n`, secret: block.secret },
      ];
    }),
  ];

  // The differential itself. For each row the shipped exit line is the
  // oracle: it masked the secret (or, for QUERY_KEY, is known not to have),
  // and the branch's every output must not contain a window of it — the exit
  // line, and the error-data path from both ends. The assertion is the
  // dangerous substring's ABSENCE; a mask appearing somewhere else in the
  // line proves nothing about the material next to it.
  it.each(rows.map((row) => [row.shape, row] as const))("never prints material the shipped release masked: %s", (_shape, row) => {
    if (row.branchMasks === false) {
      const printed = leaks(shippedExitLine(row.stderr), row.secret);
      expect(printed, "the shipped release printed this row").not.toEqual([]);
      expect(leaks(acpEngineExitStderrText(row.stderr), row.secret), "exit line").toEqual(printed);
      expect(leaks(acpEngineErrorText(row.stderr), row.secret), "error data, head").toEqual(printed);
      expect(leaks(acpEngineErrorText(row.stderr, { keep: "tail" }), row.secret), "error data, tail").toEqual(printed);
      expect(leaks(acpEngineErrorText({ message: row.stderr, error_kind: "http" }), row.secret), "typed error data").toEqual(printed);
      return;
    }
    if (row.shippedMasks !== false) expect(leaks(shippedExitLine(row.stderr), row.secret), "the shipped release masked this row").toEqual([]);
    expect(leaks(acpEngineExitStderrText(row.stderr), row.secret), "exit line").toEqual([]);
    expect(leaks(acpEngineErrorText(row.stderr), row.secret), "error data, head").toEqual([]);
    expect(leaks(acpEngineErrorText(row.stderr, { keep: "tail" }), row.secret), "error data, tail").toEqual([]);
    expect(leaks(acpEngineErrorText({ message: row.stderr, error_kind: "http" }), row.secret), "typed error data").toEqual([]);
  });

  // The same both-end-anchored rule at sizes no window could hold: the
  // error-data path is bounded by the engine frame, not the stderr ring.
  it.each([
    ["a 20 000-character PEM body", 20_000],
    ["a 200 000-character PEM body", 200_000],
  ])("never prints %s from error data, from either end", (_shape, size) => {
    const block = pem("PRIVATE KEY", size);
    const message = `request failed: ${block.text} (HTTP 401)`;
    for (const keep of ["head", "tail"] as const) {
      const text = acpEngineErrorText(message, { keep });
      expect(typeof text, keep).toBe("string");
      expect(leaks(text, block.secret), keep).toEqual([]);
    }
  });

  // Bounded. The text is `error.data.message` / the JSON-RPC `error.message`
  // off a frame of up to ENGINE_FRAME_MAX_BYTES (32 MiB), sanitised
  // synchronously on the server's single event loop. Round 9 measured the
  // unbounded locator pass at 4.3 s for 128 KiB and 312 s for 1 MiB of
  // dotted text; without a cut in front of it, every regex on the path has
  // to be linear on every shape that makes a backtracking engine rescan —
  // dotted and hyphenated runs for the scheme locator and KEY_VALUE,
  // `eyJ-` runs for the JWT rule, headers without footers for PEM_BLOCK —
  // and on a mix of them. CPU time, so a loaded machine cannot fail this for
  // reasons that are not the code's; a quadratic pass is seconds of CPU.
  const hostile: Array<[string, (n: number) => string]> = [
    ["dotted labels", (n) => "a.".repeat(n / 2)],
    ["dotted labels ending in a scheme", (n) => `${"a.".repeat(n / 2 - 4)}://x.y`],
    ["hyphenated words", (n) => "a-".repeat(n / 2)],
    ["hyphenated words ending in a key name", (n) => `${"a-".repeat(n / 2)}api_key=${material(24)}`],
    ["hyphenated JWT prefixes", (n) => "eyJ-".repeat(n / 4)],
    ["PEM headers with no footer", (n) => "-----BEGIN PRIVATE KEY-----".repeat(Math.ceil(n / 27)).slice(0, n)],
    ["a mix of all of them", (n) => Array.from({ length: n / 64 }, (_, i) => ["a.a.a.a.", "a-a-a-a-", "eyJ-eyJ-", "://x.y/?", "-----BEG", "IN PRIVA", "TE KEY--", "api_key="][i % 8]).join("").slice(0, n)],
    ["one unbroken word", (n) => "x".repeat(n)],
    // Round 11. The user:pass@ rule's token class was wider than its
    // lookbehind, so every `%`, `~` and `+` was a fresh start that rescanned
    // the run (2.7-4.3 s at 64 KiB, 40-47 s at 256 KiB); the host?query rule
    // retried `\S*=` from every `?` after a path (3.2 s at 64 KiB).
    ["a run of percent signs", (n) => "%".repeat(n)],
    ["a run of tildes", (n) => "~".repeat(n)],
    ["a run of plus signs", (n) => "+".repeat(n)],
    ["a URL-encoded blob", (n) => "%41%42%2F".repeat(Math.ceil(n / 9)).slice(0, n)],
    ["a host and path, then a run of question marks", (n) => `host.com/${"?".repeat(n)}`],
    // And the shapes the fix for those two would itself have left: a rule
    // that may start at every `/` or `?` and scans to the end of the word
    // before it fails is quadratic in the number of starts, not of `?`s.
    ["dotted hosts with paths", (n) => "ab.cd/".repeat(n / 6)],
    ["dotted hosts with paths after question marks", (n) => "?ab.cd/".repeat(n / 7)],
    ["an early ?=, then dotted hosts with paths and question marks", (n) => `?=${"ab.cd/?".repeat(n / 7)}`],
    ["bare labels with paths and question marks", (n) => "ab/?".repeat(n / 4)],
    ["an early ?=, then bare labels with ports and question marks", (n) => `?=${"ab:1?".repeat(n / 5)}`],
    ["tilde-led words, then a user:pass@ with no host", (n) => `${"~a".repeat(n / 2)}:p@x`],
    ["an @, tilde-led words, then a user:pass@ with a host", (n) => `@${"~a".repeat(n / 2)}:p@h.io`],
    ["colon-separated words", (n) => "a:b:".repeat(n / 4)],
    ["hyphenated words, then a user:pass@host", (n) => `${"a-".repeat(n / 2)}:p@x.y`],
    ["a user:pass@, then a run of question marks", (n) => `u:p@x.y/${"?".repeat(n)}`],
    // Round 12. The user:pass@ rule gained a second start — the first `~`,
    // `%` or `+` after an `@host`, for the authority that directly follows
    // another — whose lookbehind walks back over host and token characters
    // to the `@`. Shapes that make that walk long, make it happen often, or
    // make the lookahead it admits fail after scanning a long run.
    ["adjacent authorities joined by tildes", (n) => "u:p@h.io~".repeat(n / 9)],
    ["adjacent authorities with ports joined by percent signs", (n) => "u:p@h.io:81%".repeat(n / 12)],
    ["adjacent IP authorities joined by plus signs", (n) => "u:p@10.0.0.1+".repeat(n / 13)],
    ["authorities each followed by a run of tildes", (n) => "u:p@h.io~~~~~~~~".repeat(n / 16)],
    ["an authority, then a run of tildes and a user:pass@ with no host", (n) => `u:p@h.io${"~".repeat(n)}v:q@x`],
    ["an authority, then tilde-led words and a user:pass@ with no host", (n) => `u:p@h.io${"~a".repeat(n / 2)}:q@x`],
    ["an @, then tilde-led words", (n) => `@${"~a".repeat(n / 2)}`],
    ["at-signs and tildes alternating", (n) => "@~".repeat(n / 2)],
    ["at-sign-led words joined by tildes, then a user:pass@ with no host", (n) => `${"@a~".repeat(n / 3)}:p@x`],
    ["an @, a run of colons, then a tilde and a user:pass@ with no host", (n) => `@${":".repeat(n)}~u:p@x`],
    ["an @, a run of brackets and colons, then a tilde and a user:pass@ with no host", (n) => `@${"[:]".repeat(n / 3)}~u:p@x`],
    ["an @, then dotted labels, a tilde, and a user:pass@ with no host", (n) => `@${"a.".repeat(n / 2)}~u:p@x`],
    // Round 12, found by the shape above: the trailing-punctuation trim,
    // anchored at `$` alone, was tried from every character of a run of its
    // own characters that did not reach the end (1.9 s at 64 KiB). One shape
    // per character of its class that `\s+` does not already collapse.
    ["a run of colons, then a word", (n) => `${":".repeat(n)}x`],
    ["a run of semicolons, then a word", (n) => `${";".repeat(n)}x`],
    ["a run of commas, then a word", (n) => `${",".repeat(n)}x`],
    ["a run of hyphens, then a word", (n) => `${"-".repeat(n)}x`],
    ["a run of en dashes, then a word", (n) => `${"–".repeat(n)}x`],
    ["a run of em dashes, then a word", (n) => `${"—".repeat(n)}x`],
  ];
  it.each([
    ["64 KiB", 64, 50],
    ["128 KiB", 128, 100],
  ])("sanitises %s of every hostile shape inside its budget, as error data and as exit stderr", (_size, kib, budgetMs) => {
    for (const [shape, make] of hostile) {
      const text = make(kib * 1024);
      expect(cpuMs(() => acpEngineErrorText(text)), `${shape}, head`).toBeLessThan(budgetMs);
      expect(cpuMs(() => acpEngineErrorText(text, { keep: "tail" })), `${shape}, tail`).toBeLessThan(budgetMs);
      expect(cpuMs(() => acpEngineExitStderrText(text)), `${shape}, exit`).toBeLessThan(budgetMs);
    }
  });
  // Same 1 MiB inputs and 800 ms per-call CPU ceiling, one shape per test so
  // cumulative work does not compete with Vitest's unchanged 20 s timeout.
  it.each(hostile)("sanitises 1 MiB hostile shape %s inside its budget, as error data and as exit stderr", (shape, make) => {
    const text = make(1024 * 1024);
    expect(cpuMs(() => acpEngineErrorText(text)), `${shape}, head`).toBeLessThan(800);
    expect(cpuMs(() => acpEngineErrorText(text, { keep: "tail" })), `${shape}, tail`).toBeLessThan(800);
    expect(cpuMs(() => acpEngineExitStderrText(text)), `${shape}, exit`).toBeLessThan(800);
  });

  // Round 11's rule: no rule is called linear without a measured number for
  // THAT rule. Round 10 clocked the path and wrote "four are as written"
  // of the locators it had not clocked; two of the four were quadratic.
  // Each locator, alone, on every hostile shape, at every size.
  it.each([
    ["64 KiB", 64, 50],
    ["128 KiB", 128, 100],
    ["1 MiB", 1024, 800],
  ])("each locator on its own sanitises %s of every hostile shape inside its budget", (_size, kib, budgetMs) => {
    for (const [shape, make] of hostile) {
      const text = make(kib * 1024);
      LOCATORS.forEach(([locator, replacement], index) => {
        expect(cpuMs(() => text.replace(locator, replacement)), `locator ${index}, ${shape}`).toBeLessThan(budgetMs);
      });
    }
  });

  // A non-empty reason always survives. Round 9's boundary cut could return
  // the empty string from its tail branch — when the only whitespace in the
  // window was the final character — so a long unbroken crash line ending in
  // a newline produced NO reason at all, and the card read `<engine> exited
  // 1 before the prompt result` with nothing after it: the bare line MU-R7-1
  // removed. Whatever cuts, the reason the engine wrote must reach the card.
  it.each([
    ["an unbroken line longer than any bound, then a newline", `${"x".repeat(5000)}\n`],
    ["an unbroken line longer than any bound, then a space", `${"x".repeat(5000)} `],
    ["a newline, then an unbroken line, then a newline", `\n${"y".repeat(4100)}\n`],
    ["an unbroken line exactly one past the old bound, then a newline", `${"z".repeat(4097)}\n`],
  ])("still quotes a reason for %s", (_shape, stderr) => {
    const exit = acpEngineExitStderrText(stderr);
    expect(typeof exit).toBe("string");
    expect(exit).toMatch(/\w/);
    for (const keep of ["head", "tail"] as const) {
      const data = acpEngineErrorText(stderr, { keep });
      expect(typeof data, keep).toBe("string");
      expect(data, keep).toMatch(/\w/);
    }
  });

  // Round 11: the display cut's floor. The cut keeps the last (or first)
  // 80-159 characters, strips punctuation from the cut edge, and asks whether
  // what is left says anything; when the kept end was a progress bar of `#`,
  // `.` or `-` — ordinary stderr before a crash — nothing was, and the card
  // showed no reason at all, though the text carried one. The floor: when
  // the preferred end carries nothing, the run of punctuation at that end is
  // what is cut, and the reason in front of (or behind) it is what is kept.
  it.each([
    ["a progress bar of hashes after a line", `Loading model ${"#".repeat(200)}`, "tail", "Loading model…"],
    ["a run of dots after a reason", `error: disk full ${".".repeat(200)}`, "tail", "error: disk full…"],
    ["a run of asterisks and spaces after a reason", `error: disk full ${"* ".repeat(100)}`, "tail", "error: disk full…"],
    ["a run of dots before a reason", `${".".repeat(200)} error: disk full`, "head", "…error: disk full"],
    ["a progress bar of hashes before a reason", `${"#".repeat(200)} FATAL: key rejected`, "head", "…FATAL: key rejected"],
  ] as const)("keeps the reason when the kept end of the display cut is only punctuation: %s", (_shape, text, keep, expected) => {
    expect(acpEngineErrorText(text, { keep })).toBe(expected);
    if (keep === "tail") expect(acpEngineExitStderrText(text)).toBe(expected);
  });

  it("cuts a long run-up from the front and a progress bar from the back, and keeps the reason between them", () => {
    const text = `${"the run-up ".repeat(30)}FATAL: key rejected ${"#".repeat(200)}`;
    for (const line of [acpEngineErrorText(text, { keep: "tail" }), acpEngineExitStderrText(text)]) {
      expect(line).toMatch(/^…(the )?run-up .*FATAL: key rejected…$/);
      expect(line).not.toContain("#");
      expect(line!.length).toBeLessThanOrEqual(ERROR_MESSAGE_MAX);
    }
  });

  // No surrogate pair is split. The boundary cut's backward scan stopped on
  // a lone low surrogate (not a token character) and sliced the text on the
  // orphaned high surrogate in front of it; from the tail that orphan was
  // the last thing on the card. An astral run longer than every bound,
  // offset by one so its pairs straddle even indices, from both ends.
  it.each([
    ["an astral run offset by one", `a${"\u{1f642}".repeat(3000)}`],
    ["an astral run", "\u{1f642}".repeat(3000)],
    ["astral words", `${"\u{1d11e}\u{1d11e}\u{1d11e} ".repeat(1500)}`],
    ["an astral run offset by one, then a newline", `a${"\u{1f642}".repeat(3000)}\n`],
  ])("never splits a surrogate pair in %s", (_shape, text) => {
    expect(loneSurrogate(acpEngineExitStderrText(text)!)).toBe(false);
    for (const keep of ["head", "tail"] as const) {
      const out = acpEngineErrorText(text, { keep })!;
      expect(typeof out, keep).toBe("string");
      expect(loneSurrogate(out), keep).toBe(false);
    }
  });

  // The scheme locator's matching is settled; only its cost may change. The
  // rule as round 9 shipped it, run against the rule as it stands, over the
  // shapes the rewrite was reasoned about on and a fixed fuzz corpus: same
  // spans, same output.
  const OLD_SCHEME = /\b[a-z][a-z0-9+.-]*:\/\/\S+/gi;
  const ATOMS = ["a", "b", "Z", "1", "-", "_", ".", ":", "/", "@", "?", "=", " ", "\n", "+", "%", "://", "http", "https", "x.y", "«redacted 8 chars»", "«redacted-8-chars»", "\u{1f642}", "É"];
  let seed = 4242;
  const next = (n: number) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % n; };
  const random = () => Array.from({ length: 1 + next(20) }, () => ATOMS[next(ATOMS.length)]).join("");
  it("removes exactly the scheme locators round 9 removed", () => {
    const [scheme, replacement] = LOCATORS[0]!;
    const shapes = ["-https://x", "2.https://x", "_https://x", "+https://x", "a.b.https://x", "Xhttps://x y", "://x", "a://", "a:// b", "git+https://x.y/z", "see https://x.y/?k=v now", "_abc://def://ghi", "a.a.a.a://b c.c.c://d"];
    for (let i = 0; i < 20_000; i++) shapes.push(random());
    for (const text of shapes) expect(text.replace(scheme, replacement), JSON.stringify(text)).toBe(text.replace(OLD_SCHEME, "[link removed]"));
  });

  // Round 11: the same settlement for the three rules it rewrote. The rules
  // as round 10 shipped them (3acbf28e), verbatim, are the oracle; the atoms
  // are the characters those rules' classes disagree about (`~`, `%`, `+`,
  // `@`, `?`, `=`), the host shapes they name, and the shapes reasoned about
  // by hand — including `x@~u:p@h.io`, where a start after a `~` inside a
  // run that an `@` precedes is the one the round-10 rule took and a wider
  // lookbehind alone would not.
  const IP = String.raw`(?:\d{1,3}(?:\.\d{1,3}){3}|\[[0-9a-f:]{2,45}\])`;
  const OLD_USER_PASS = new RegExp(
    String.raw`(?<![\w.@-])[\w.~%+-]+:[^\s:@/\\]+@(?:(?:[a-z0-9-]+\.)+[a-z]{2,24}(?::\d{1,5})?(?:[/?]\S*)?|${IP}(?::\d{1,5})?(?:[/?]\S*)?|[a-z0-9-]+(?::\d{1,5})?[/?]\S*)`,
    "gi",
  );
  const OLD_HOST_QUERY = /(?<![\w.@-])(?:[a-z0-9-]+\.)+[a-z]{2,24}(?::\d{1,5})?(?:\/\S*)?\?\S*=\S*/gi;
  const OLD_BARE_HOST_QUERY = new RegExp(
    String.raw`(?<![\w.@-])(?:${IP}(?::\d{1,5})?(?:\/[^\s?]*)?|[a-z0-9-]{2,}(?::\d{1,5}(?:\/[^\s?]*)?|\/[^\s?]*))\?\S*=\S*`,
    "gi",
  );
  const LOCATOR_ATOMS = ["a", "b", "Z", "1", "-", "_", ".", ":", "/", "@", "?", "=", "&", " ", "\n", "+", "%", "~", "\\", "x.y", "a.b.cd", "10.0.0.2", "[::1]", "localhost", ":8080", "key=v", "?k=", "user:pass@", "«redacted-8-chars»", "\u{1f642}", "É"];
  const randomLocator = () => Array.from({ length: 1 + next(20) }, () => LOCATOR_ATOMS[next(LOCATOR_ATOMS.length)]).join("");
  // Round 12: the shape round 11 broke was a second authority directly after
  // a first — `u:p@h.io~v:q@k.io` — and 32 atoms drawn 1-20 at random build
  // one about once in a million draws, so the corpus above was green while
  // the property was false. This generator builds nothing else: 17 complete
  // authorities, every ordered pair of them joined by each of the 95
  // printable ASCII characters and by nothing at all (17 × 17 × 96 = 27 744
  // texts), and 100 000 chains of two to four joined by random separators.
  // What it reaches that the atom corpus could not: a second, third or fourth
  // `user:pass@host` that begins inside the token run the previous host
  // ended in, behind every separator there is.
  const AUTHORITY_SHAPES = [
    "u:p@h.io", "u:p@h.io:81", "u:p@h.io/path", "u:p@h.io?k=v", "u:p@a.b.cd", "u:p@10.0.0.1", "u:p@10.0.0.1:8080", "u:p@10.0.0.1/x",
    "u:p@[::1]", "u:p@[::1]:80", "u:p@[fe80::1]/x", "u:p@localhost/x", "u:p@localhost:11434/api", "~u:p@h.io", "x@~u:p@h.io", "a.b:c@h.io", "u%1:p+2@h.io:1/p?q=1",
  ];
  const SEPARATORS = ["", ...Array.from({ length: 95 }, (_, i) => String.fromCharCode(0x20 + i))];
  const joinedAuthorities = () => {
    const out: string[] = [];
    for (const first of AUTHORITY_SHAPES) for (const second of AUTHORITY_SHAPES) for (const separator of SEPARATORS) out.push(first + separator + second);
    for (let i = 0; i < 100_000; i++) {
      const count = 2 + next(3);
      let text = AUTHORITY_SHAPES[next(AUTHORITY_SHAPES.length)]!;
      for (let j = 1; j < count; j++) text += SEPARATORS[next(SEPARATORS.length)]! + AUTHORITY_SHAPES[next(AUTHORITY_SHAPES.length)]!;
      out.push(text);
    }
    return out;
  };
  it.each([
    ["user:pass@", 1, OLD_USER_PASS],
    ["host?query", 3, OLD_HOST_QUERY],
    ["bare-host?query", 4, OLD_BARE_HOST_QUERY],
  ])("removes exactly the %s locators round 10 removed", (_rule, index, previous) => {
    const [locator, replacement] = LOCATORS[index]!;
    const shapes = [
      "x@~u:p@h.io", "@~a:b@x.y", "~user:pass@host.com", "%~user:pass@host.com", "a~b:c@host.com", "u:p@x.y", "a:b:c@x.y", "~:x@x.y",
      "u:p@localhost/x", "u:p@10.0.0.2", "u:p@[::1]:80", "u:p@a.bc.d/x", "\\u:p@x.y", "a-b:c@x.y",
      "?a.bc/?k=v", "a.bc/?k=v", "a.bc/x/y?z&k=v", "a.bc/?=", "?=a.bc/?", "a.bc/?a.bc/?k=v", "a.bc:1?k=v", "a.bc:99999999?k=v",
      "a.b.cd.ef?k=v", "localhost:1?k=v", "localhost?k=v", "ab/?k=v", "ab/?ab/?k=v", "10.0.0.2?k=v", "10.0.0.2:1/x?k=v", "[::1]/x?k=v",
      "x/a.bc/?k=v", "a.bc/=?", "a.bc/?k", "-a.bc/?k=v", "_a.bc/?k=v", "a.bc/x?y?k=v", "a.bc/x=?k", "a.bc?x=1?y=2", "z a.bc/?k=v z",
      // Round 12: the second authority begins in the run the first host ended
      // in — after a TLD, an IPv4 octet, a port — and a third after the second.
      "u:p@h.io~v:q@k.io", "u:p@10.0.0.1+v:q@k.io", "u:p@h.io:81%v:q@k.io/path", "u:p@h.io~v:q@k.io~w:r@m.io",
    ];
    seed = 4242;
    for (let i = 0; i < 20_000; i++) shapes.push(randomLocator());
    for (const text of joinedAuthorities()) shapes.push(text);
    for (const text of shapes) expect(text.replace(locator, replacement), JSON.stringify(text)).toBe(text.replace(previous, "[link removed]"));
  });
});

it("c11-version-route: OpenCode respects failed-probe backoff while production Droid and Grok force isolation probes", async () => {
  const { createOpenCodeDriver } = await import("./opencode-go.ts");
  const { cliSig, noteVersionProbe, resetIsolationCache } = await import("../isolation-cache.ts");
  const { invalidateCliVersions } = await import("../../cli-version-cache.ts");
  const root = mkdtempSync(join(tmpdir(), "c11-version-"));
  chmodSync(FAKE_CLI, 0o755);
  const make = async (driver: typeof GrokAgentDriver, log: string, fail: boolean) => driver.create({ instanceId: `c11-${driver.driverKind}`, displayName: "Fixture", enabled: true, config: { cli: FAKE_CLI, fullAuto: false }, environment: { HOME: root, OPENCODE_API_KEY: "fixture-only", FAKE_ACP_MODE: "cancel-ack", FAKE_ACP_VERSION_LOG: log, FAKE_ACP_VERSION_FAIL: fail ? "1" : "0", FAKE_ACP_VERSION: "1.0.62" } });
  resetIsolationCache(); invalidateCliVersions();
  const openLog = join(root, "open.log"), open = await make(createOpenCodeDriver(), openLog, true);
  try {
    await open.adapter.sendTurn({ threadId: "c11-version-a", text: "fixture", cwd: root });
    await open.adapter.sendTurn({ threadId: "c11-version-b", text: "fixture", cwd: root });
    expect(readFileSync(openLog, "utf8").trim().split("\n")).toHaveLength(1);
  } finally { await open.dispose(); }
  const { QwenAgentDriver } = await import("./qwen.ts");
  mkdirSync(join(root, ".qwen")); writeFileSync(join(root, ".qwen/oauth_creds.json"), "{}");
  for (const driver of [DroidAgentDriver, GrokAgentDriver, QwenAgentDriver]) {
    for (const fail of [false, true]) {
      resetIsolationCache(); invalidateCliVersions();
      const log = join(root, `${driver.driverKind}-${fail}.log`);
      noteVersionProbe(`${driver.driverKind}|${FAKE_CLI}`, cliSig(FAKE_CLI, process.env), false);
      const instance = await make(driver, log, fail);
      try {
        const sent = instance.adapter.sendTurn({ threadId: `c11-${driver.driverKind}-${fail}`, text: "fixture", cwd: root });
        if (fail) await expect(sent).rejects.toThrow(); else await sent;
        expect(readFileSync(log, "utf8").trim().split("\n")).toHaveLength(1);
      } finally { await instance.dispose(); }
    }
  }
});

describe("C11 bounded tool-budget recovery", () => {
  const controls = ["murage_help", "tool_result_read", "allow_for_task", "ask_user", "show_widget", "update_widget", "request_credential", "list_bots", "ask_bot", "delegate_bot", "check_delegation", "wait_delegation", "get_permission_status", "propose_outcome", "get_bot"];
  async function fixture(options: { native?: number; cached?: number; output?: object; replay?: boolean; loadNull?: boolean; limit?: number; refuseSecond?: boolean; hold?: "learn" | "margin"; failPersist?: "learn" | "margin"; ephemeral?: boolean; proposal?: boolean; renamed?: boolean; unknown?: boolean; growth?: "optional" | "agents" | "resources" | "shrink"; loadError?: object; stopAt?: "initialize" | "load" | "prompt"; holdCatalog?: boolean; optionalUnknown?: "browser" | "phoneJobs" | "localComputer" | "computer"; stopSecond?: boolean; crashReplacement?: boolean; nextTurn?: boolean; noStricter?: boolean; closeBarrier?: "stop" | "continue"; dirtyAfterOutput?: boolean; stopOnFailure?: boolean; proposalOnly?: boolean; boundedWait?: boolean; ownOpenCodeAt?: "ask" | "no-limits"; fluxMemory?: "on" | "off"; fluxFailsAt?: number; hiddenTools?: string[]; missingTool?: string } = {}) {
    const { createHash } = await import("node:crypto");
    const { ToolLimitStore } = await import("./opencode-tool-budget.ts");
    const { classifyOpenCodeError, openCodeAcpSupport } = await import("./opencode-go.ts");
    // OpenCode's own environment and launch arguments, as the product starts it
    const ownOpenCode = options.ownOpenCodeAt ? openCodeAcpSupport(async () => { throw new Error("no catalog here"); }) : undefined;
    // A Flux turn runs on OpenCode's whole support table: only the key its limit is remembered under is the fixture's
    const flux = options.fluxMemory && ownOpenCode;
    if (flux) { setFluxMemorySettings({ external: options.fluxMemory === "on" }); onTestFinished(() => setFluxMemorySettings({})); }
    let fluxApplied = 0;
    const root = mkdtempSync(join(tmpdir(), "c11-recovery-")), log = join(root, "rpc.jsonl");
    const key = createHash("sha256").update(root).digest("hex");
    const store = new ToolLimitStore(join(NATIVE_DIR, "opencode-tool-limits.json"));
    if (options.cached) await store.learn(key, options.cached, "opencode/mock");
    const agentsName = options.renamed ? "chief.proposal" : "agents";
    const catalogs = { [agentsName]: options.unknown ? null : options.proposal ? ["project_propose"] : controls.filter(name => name !== options.missingTool && !options.hiddenTools?.includes(name)), "murage-memory": Array.from({ length: options.proposalOnly ? 0 : 8 }, (_, i) => `m${i}`), murage_connectors: Array.from({ length: options.proposalOnly ? 0 : 30 }, (_, i) => `c${String(i).padStart(2, "0")}`) };
    const driver = createAcpDriver(flux ? { ...flux, toolBudget: { routeKey: () => key },
      ...(options.fluxFailsAt ? { applyFluxMemory: (env, ctx) => { if (++fluxApplied === options.fluxFailsAt) throw new Error("fixture: the Flux headers could not be written"); flux.applyFluxMemory!(env, ctx); } } : {}),
    } : { ...SELECT_MODEL_SUPPORT, driverKind: "c11BudgetFixture", mcpListedWait: true, classifyError: classifyOpenCodeError, models: { default: "opencode/mock", options: [] }, selectModel: undefined, toolBudget: { routeKey: () => options.ephemeral ? undefined : key }, transformEnv: env => { env.OPENCODE_CONFIG_CONTENT = JSON.stringify({ permission: { "*": "ask" } }); }, ...(ownOpenCode ? { transformEnv: ownOpenCode.transformEnv, spawnArgs: ownOpenCode.spawnArgs } : {}) });
    const c11Spec = { catalogs, awaitCatalogExit: !options.holdCatalog, dirtyAfterOutput: options.dirtyAfterOutput, forceReject: options.noStricter, crashReplacement: options.crashReplacement, native: options.native ?? 11, limit: options.limit ?? 40, output: options.output, replay: options.replay, loadNull: options.loadNull, loadError: options.loadError, markerGate: options.holdCatalog ? join(root, "catalog-gate") : undefined, heldMount: agentsName, skipMarker: options.optionalUnknown === "localComputer" ? "computer" : options.optionalUnknown, recoveryGate: options.stopAt === "initialize" ? join(root, "handshake-gate") : undefined, loadGate: options.stopAt === "load" ? join(root, "handshake-gate") : undefined, promptGate: options.stopAt === "prompt" ? join(root, "handshake-gate") : undefined, ...(options.growth ? { catalogVariants: [catalogs, { ...catalogs, ...(options.growth === "shrink" ? { murage_connectors: [] } : options.growth === "optional" ? { murage_connectors: [...catalogs.murage_connectors, "unseen"] } : options.growth === "agents" ? { [agentsName]: [...controls, "unseen"] } : {}) }], resourceVariants: [false, options.growth === "resources"] } : {}) };
    const instance = await driver.create({ instanceId: key, displayName: "Fixture", enabled: true, config: { cli: FAKE_CLI, fullAuto: false }, environment: { HOME: root, FAKE_ACP_MODE: "c11-budget", FAKE_C11_LOG: log, FAKE_C11_SPEC: JSON.stringify(c11Spec), ...(flux ? { OPENCODE_API_KEY: "fixture-only-not-real", FAKE_ACP_MODELS: "flux/flux-auto" } : {}) } });
    const recorder = recordEvents(instance.adapter);
    let fences = 0, writes = 0, withdrawals = 0;
    let stopDuringFence: Promise<unknown> | undefined;
    const noticesAtWrite: number[] = [];
    const source = [{ id: "old", role: "user" as const, text: "owner text" }, { id: "current", role: "user" as const, text: "owner text" }];
    const mount = { command: process.execPath, args: [IDLE_MCP], env: {} };
    const input: SendTurnInput = { threadId: key, text: "owner text", images: [{ mimeType: "image/png", data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=" }], cwd: root, ownerMessageId: "current", transcript: source, ...(options.ownOpenCodeAt === "no-limits" ? { permissionNow: () => ({ noLimits: true }) } : {}), ...(flux ? { model: "flux/flux-auto", warmIdentity: { botId: "b", audience: "owner" as const, decidedOwner: true } } : {}), integrations: c11FixtureIntegrations({ agents: { ...mount, serverName: agentsName, env: { ...(options.proposal ? { MURAGE_PROJECT_ROLE: "proposal" } : {}), ...(options.hiddenTools ? { MURAGE_TOOLS_HIDDEN: JSON.stringify(options.hiddenTools) } : {}) } }, memory: mount, composio: mount, ...(options.optionalUnknown ? { [options.optionalUnknown]: options.optionalUnknown === "computer" ? { boxId: "fixture-box", token: "fixture-only" } : mount } : {}) }, c11Spec, root), beforeSubmit: () => { fences++; if (fences === 2 && options.stopSecond) stopDuringFence = instance.adapter.interruptTurn(key); if (fences === 2 && options.refuseSecond) throw new Error("MEMORY_CONTEXT_REVOKED"); }, onEngineWrite: () => { writes++; noticesAtWrite.push(recorder.events.filter(e => e.type === "item.started" && e.itemId?.startsWith("tool-limit-")).length); }, notWritten: () => withdrawals++ };
    let release!: () => void, reached!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; }), arrived = new Promise<void>(resolve => { reached = resolve; });
    const method = options.hold === "margin" || options.failPersist === "margin" ? "increaseMargin" : "learn";
    const original = ToolLimitStore.prototype[method];
    const barrier = options.hold || options.failPersist ? vi.spyOn(ToolLimitStore.prototype, method).mockImplementation(async function(this: InstanceType<typeof ToolLimitStore>, ...args: any[]) {
      if (options.failPersist) { if (options.stopOnFailure) stopDuringFence = instance.adapter.interruptTurn(key); throw new Error("fixture durable write failure"); }
      reached(); await gate;
      return (original as any).apply(this, args);
    }) : undefined;
    const { ChildTeardown } = await import("../child-teardown.ts");
    const originalWait = ChildTeardown.prototype.wait; let closeHeld = false;
    const closeSpy = options.closeBarrier ? vi.spyOn(ChildTeardown.prototype, "wait").mockImplementation(async function(this: InstanceType<typeof ChildTeardown>, budget) {
      const closed = await originalWait.call(this, budget);
      if (!closeHeld) { closeHeld = true; reached(); await gate; }
      return closed;
    }) : undefined;
    try {
      const started = await instance.adapter.sendTurn(input);
      if (options.closeBarrier) {
        await arrived;
        expect((await store.get(key))?.limit).toBe(40);
        expect(recorder.events.some(e => e.type === "turn.completed")).toBe(false);
        const stopping = options.closeBarrier === "stop" ? instance.adapter.interruptTurn(key, started.turnId) : undefined;
        release(); await stopping;
      }
      if (options.hold) {
        await arrived;
        expect(recorder.events.some(e => e.type === "turn.completed")).toBe(false);
        const beforeRelease = readFileSync(log, "utf8").trim().split("\n").map(line => JSON.parse(line));
        expect(beforeRelease.filter(r => r.event === "prompt")).toHaveLength(options.hold === "learn" || options.noStricter ? 1 : 2);
        const stopping = instance.adapter.interruptTurn(key, started.turnId);
        release(); await stopping;
      }
      if (options.holdCatalog) {
        const catalogGate = join(root, "catalog-gate");
        await expect.poll(() => existsSync(catalogGate + ".waiting"), { timeout: 10000 }).toBe(true);
        // The fake answers session/new before the held marker in this mode, so
        // the hold under test is the driver's own marker wait: once the reply
        // has landed (and a window has passed), nothing may have gone past it.
        const answered = () => {
          const native = readFileSync(join(NATIVE_DIR, `${key}.ndjson`), "utf8").trim().split("\n").map(line => JSON.parse(line));
          const opened = native.find(row => row.dir === "out" && row.msg?.method === "session/new");
          return native.some(row => row.dir === "in" && row.msg?.id === opened?.msg.id && row.msg?.result);
        };
        await expect.poll(answered, { timeout: 10000 }).toBe(true);
        await new Promise(resolve => setTimeout(resolve, 300));
        expect(fences).toBe(0);
        expect(readFileSync(log, "utf8")).not.toContain('"event":"prompt"');
        expect(recorder.events.some(e => e.type === "runtime.error" || e.type === "turn.completed")).toBe(false);
        writeFileSync(catalogGate, "release");
      }
      if (options.stopAt) {
        const handshake = join(root, "handshake-gate");
        await Promise.race([
          fixtureFileReceipt(handshake + ".waiting"),
          recorder.until(e => e.type === "turn.completed" && e.turnId === started.turnId).then(() => {
            throw new Error(`Turn completed before the ${options.stopAt} receipt`);
          }),
        ]);
        const stopping = instance.adapter.interruptTurn(key, started.turnId);
        writeFileSync(handshake, "release"); await stopping;
      }
      const terminal = options.boundedWait
        ? await Promise.race([recorder.until(e => e.type === "turn.completed"), new Promise<undefined>(resolve => setTimeout(() => resolve(undefined), 8_000))])
        : await recorder.until(e => e.type === "turn.completed");
      await stopDuringFence;
      if (options.nextTurn) {
        const next = await instance.adapter.sendTurn(input);
        await recorder.until(e => e.type === "turn.completed" && e.turnId === next.turnId);
      }
      writeFileSync(join(root, "events.json"), JSON.stringify(recorder.events, null, 2));
      const rows = readFileSync(log, "utf8").trim().split("\n").map(line => JSON.parse(line));
      return { rows, terminal, events: recorder.events, record: await store.get(key), fences, writes, withdrawals, source, noticesAtWrite, lifecycle: readFileSync(join(NATIVE_DIR, `${key}.ndjson`), "utf8").trim().split("\n").map(line => JSON.parse(line)).filter(row => row.source === "murage.opencode-budget").map(row => row.msg) };
    } finally { release(); closeSpy?.mockRestore(); barrier?.mockRestore(); recorder.stop(); await instance.dispose(); }
  }
  it.each(["ask", "no-limits"] as const)("OpenCode's own launch keeps the shortened tool list at %s, on the resend and on the next turn", async ownOpenCodeAt => {
    const run = await fixture({ ownOpenCodeAt, nextTurn: true });
    expect(run.events.filter(e => e.type === "runtime.error")).toEqual([]);
    expect(run.terminal).toMatchObject({ ok: true });
    expect(run.rows.filter(r => r.event === "prompt").map(r => r.count)).toEqual([64, 36, 36]);
    const spawns = run.rows.filter(r => r.event === "spawn");
    expect(spawns).toHaveLength(3);
    for (const { overlay } of spawns) for (const holder of [overlay, ...Object.values(overlay.agent) as any[]]) {
      expect(holder.permission).toMatchObject({ "*": "ask", bash: "ask", webfetch: ownOpenCodeAt === "no-limits" ? "ask" : "deny" });
    }
  });
  // OPENCODEROUTINESOFF-1028: a tool the owner switched off is not in the list, and its absence is no reason to refuse the message.
  it.each([{ way: "a remembered limit", cached: 40 }, { way: "a refusal", cached: undefined }])("a bot with Routines off gets its answer after $way", async ({ cached }) => {
    const run = await fixture({ cached, hiddenTools: ["list_routines", "propose_routine", "propose_routine_action", "propose_outcome"] });
    expect(run.events.filter(e => e.type === "runtime.error")).toEqual([]);
    expect(run.terminal).toMatchObject({ ok: true });
    expect(run.rows.filter(r => r.event === "prompt").at(-1).count).toBeLessThanOrEqual(40);
  });
  it("a required tool that is missing without the owner switching it off still holds the message", async () => {
    const run = await fixture({ cached: 40, missingTool: "propose_outcome", hiddenTools: ["generate_image"] });
    expect(run.rows.filter(r => r.event === "prompt")).toEqual([]);
    expect(run.terminal).toMatchObject({ ok: false });
  });
  // The owner's Flux memory choice reaches every process this turn writes a prompt to: after a refusal, and after a remembered limit.
  it.each([
    { way: "refusal", at: "no-limits", fluxMemory: "off", cached: undefined },
    { way: "remembered limit", at: "no-limits", fluxMemory: "off", cached: 40 },
    { way: "refusal", at: "ask", fluxMemory: "off", cached: undefined },
    { way: "remembered limit", at: "ask", fluxMemory: "off", cached: 40 },
    { way: "refusal", at: "no-limits", fluxMemory: "on", cached: undefined },
  ] as const)("OpenCode's shortened tool list keeps Flux memory $fluxMemory after a $way at $at", async ({ at, fluxMemory, cached }) => {
    const run = await fixture({ ownOpenCodeAt: at, fluxMemory, cached, nextTurn: true });
    expect(run.events.filter(e => e.type === "runtime.error")).toEqual([]);
    const spawns = run.rows.filter(r => r.event === "spawn"), prompts = run.rows.filter(r => r.event === "prompt");
    // the replacement ran, and the turn after it starts on the shortened list
    expect(spawns).toHaveLength(3);
    expect(prompts).toHaveLength(cached ? 2 : 3);
    expect(prompts.slice(-2).every(r => r.count <= 40)).toBe(true);
    for (const { overlay } of spawns) {
      const headers = overlay.provider?.flux?.options?.headers ?? {};
      expect(Object.fromEntries(Object.entries(headers).filter(([name]) => name.startsWith("x-flux-memory")))).toEqual({
        "x-flux-memory-app": "murage", "x-flux-memory-capture": "off", ...(fluxMemory === "off" ? { "x-flux-memory-inject": "off" } : {}),
      });
    }
  });
  it.each([undefined, 40])("OpenCode sends nothing more when the Flux memory choice cannot be put back, remembered limit=%s", async cached => {
    const run = await fixture({ ownOpenCodeAt: "no-limits", fluxMemory: "off", fluxFailsAt: 2, cached });
    expect(run.terminal).toMatchObject({ ok: false });
    expect(run.rows.filter(r => r.event === "prompt")).toHaveLength(cached ? 0 : 1);
    expect(run.rows.filter(r => r.event === "spawn")).toHaveLength(1);
    expect(run.events.some(e => e.type === "runtime.error" && String((e as { message?: string }).message).includes("could not be written"))).toBe(true);
  });
  it("c11-review-4 retired generation markers disappear after process teardown", async () => {
    const run = await fixture({ nextTurn: true });
    const markers = run.rows.filter(r => r.event === "catalog").map(r => r.marker);
    expect(markers.length).toBeGreaterThan(3);
    expect(markers.filter(path => existsSync(path))).toEqual([]);
  });
  it.each([undefined, 40])("c11-review-8 shrinking catalog discloses only current omissions cached=%s", async cached => {
    const run = await fixture({ cached, growth: "shrink" });
    expect(run.terminal).toMatchObject({ ok: true });
    const prompts = run.rows.filter(r => r.event === "prompt");
    expect(prompts).toHaveLength(cached ? 1 : 2);
    expect(JSON.stringify(prompts.at(-1).prompt)).not.toContain("Murage left out some tools");
    expect(JSON.stringify(prompts.at(-1).prompt).includes("Murage is sending the previous message again")).toBe(!cached);
    expect(run.events.filter(e => e.type === "item.started" && e.itemId?.startsWith("tool-limit-"))).toHaveLength(0);
  });
  it("c11-known-route reuses the hint but verifies a fresh generation on the next turn", async () => {
    const run = await fixture({ nextTurn: true });
    expect(run.rows.filter(r => r.event === "spawn")).toHaveLength(3);
    const prompts = run.rows.filter(r => r.event === "prompt");
    expect(prompts.map(r => r.count)).toEqual([64, 36, 36]);
    expect(JSON.stringify(prompts[2].prompt)).toContain("Murage left out some tools");
    expect(JSON.stringify(prompts[2].prompt)).not.toContain("Murage is sending the previous message again");
    const markers = run.rows.filter(r => r.event === "catalog").map(r => r.marker);
    expect(new Set(markers).size).toBe(markers.length);
  });
  it("c11-no-room-known refuses ordinary controls before a prompt", async () => {
    const run = await fixture({ cached: 16 });
    expect(run.rows.filter(r => r.event === "prompt")).toHaveLength(0);
    expect(run.record).toMatchObject({ limit: 16, margin: 4 });
    expect(run.events.some(e => e.type === "runtime.error")).toBe(true);
  });
  it.each([false, true])("c11-no-stricter-reduction persists margin with Stop=%s", async stop => {
    const run = await fixture({ cached: 40, noStricter: true, ...(stop ? { hold: "margin" as const } : {}) });
    expect(run.rows.filter(r => r.event === "prompt")).toHaveLength(1);
    expect(run.rows.filter(r => r.event === "spawn")).toHaveLength(2);
    expect(run.record).toMatchObject({ limit: 40, margin: 12 });
    if (stop) expect(run.terminal).toMatchObject({ stopReason: "cancelled" });
    else expect(run.events.some(e => e.type === "runtime.error")).toBe(true);
  });
  it.each(["stop", "continue"] as const)("c11-close-is-not-stop at confirmed old close: %s", async closeBarrier => {
    const run = await fixture({ closeBarrier });
    expect(run.rows.filter(r => r.event === "prompt")).toHaveLength(closeBarrier === "stop" ? 1 : 2);
    expect(run.rows.filter(r => r.event === "spawn")).toHaveLength(closeBarrier === "stop" ? 1 : 2);
    expect(run.withdrawals).toBe(0);
    expect(run.record?.limit).toBe(40);
    expect(run.terminal).toMatchObject(closeBarrier === "stop" ? { stopReason: "cancelled" } : { ok: true });
  });
  it("c11-learn-before-fence persists after output and a real list_changed", async () => {
    const run = await fixture({ dirtyAfterOutput: true, output: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Already answering" } } });
    expect(run.record?.limit).toBe(40);
    expect(run.rows.filter(r => r.event === "prompt")).toHaveLength(1);
    expect(run.rows.filter(r => r.event === "spawn")).toHaveLength(1);
    expect(run.terminal).toMatchObject({ ok: false });
    expect(run.events.filter(e => e.type === "item.started" && e.itemId?.startsWith("tool-limit-"))).toHaveLength(0);
  });
  it.each(["learn", "margin"] as const)("c11-stop has precedence over persistence failure in %s", async failPersist => {
    const run = await fixture({ failPersist, stopOnFailure: true, native: failPersist === "margin" ? 20 : 11 });
    expect(run.terminal).toMatchObject({ stopReason: "cancelled" });
    expect(run.rows.filter(r => r.event === "prompt")).toHaveLength(failPersist === "margin" ? 2 : 1);
    if (failPersist === "margin") expect(run.record).toMatchObject({ limit: 40, margin: 4 });
    else expect(run.record).toBeUndefined();
  });
  it.each([15, 16])("c11-proposal learns scripted limit %s with only its required control", async limit => {
    const run = await fixture({ proposal: true, proposalOnly: true, renamed: true, limit, noStricter: true });
    expect(run.rows.filter(r => r.event === "prompt")).toHaveLength(1);
    expect(run.rows.filter(r => r.event === "spawn")).toHaveLength(1);
    expect(run.record).toMatchObject({ limit, margin: limit === 15 ? 4 : 12 });
    expect(run.rows.find(r => r.event === "prompt").visible).toEqual(["chief_proposal_project_propose"]);
    expect(run.terminal).toMatchObject({ ok: false });
  });
  it("c11-crash-replacement retains learning and original write", async () => {
    const run = await fixture({ crashReplacement: true });
    expect(run.rows.filter(r => r.event === "replacement-crash")).toHaveLength(1);
    expect(run.rows.filter(r => r.event === "prompt")).toHaveLength(1);
    expect(run.rows.filter(r => r.event === "spawn")).toHaveLength(1);
    expect(run.record?.limit).toBe(40);
    expect(run.withdrawals).toBe(0);
    expect(run.events.some(e => e.type === "runtime.error")).toBe(true);
  });
  it("c11-recovers-once", async () => {
    const run = await fixture();
    const prompts = run.rows.filter(r => r.event === "prompt");
    expect(prompts.map(r => r.count)).toEqual([64, 36]);
    expect(run.rows.filter(r => r.event === "spawn")).toHaveLength(2);
    expect(prompts[1].prompt.filter((p: any) => p.type === "image")).toEqual(prompts[0].prompt.filter((p: any) => p.type === "image"));
    expect(prompts[1].visible.filter((s: string) => s.startsWith("agents_"))).toHaveLength(15);
    expect(prompts[1].visible.filter((s: string) => s.startsWith("murage-memory_"))).toHaveLength(8);
    expect(JSON.stringify(prompts[1].prompt)).toContain("Murage is sending the previous message again");
    expect(run.terminal).toMatchObject({ ok: true });
    expect(run.writes).toBe(2);
    expect(run.record).toMatchObject({ limit: 40, margin: 4 });
  });
  // O1M2-EXTRACT RETRY edge: the budget rebuild reruns setup through the boundary's ACP_SETUP_RETRY (the loop's former
  // `continue`). Without it no second process is spawned and no prompt is written. boundedWait lets the fixture return what
  // the fake CLI actually logged, so the assertions below name the missing rebuilt process and prompt (not a timer).
  it("c11-retry-edge: the rebuilt process runs setup again and gets the prompt", async () => {
    const run = await fixture({ cached: 40, boundedWait: true });
    expect(run.rows.filter(r => r.event === "spawn")).toHaveLength(2);
    expect(run.rows.filter(r => r.event === "prompt").map(r => r.count)).toEqual([36]);
    expect(run.terminal).toMatchObject({ ok: true });
  }, 60_000);
  it("c11-known-route and c11-notice-order disclose before the only write", async () => {
    const run = await fixture({ cached: 40 });
    const prompts = run.rows.filter(r => r.event === "prompt");
    expect(prompts.map(r => r.count)).toEqual([36]);
    expect(JSON.stringify(prompts[0].prompt)).toContain("Murage left out some tools");
    expect(JSON.stringify(prompts[0].prompt)).not.toContain("sending the previous message again");
    expect(run.events.filter(e => e.type === "item.started" && e.itemId?.startsWith("tool-limit-"))).toHaveLength(1);
    expect(run.noticesAtWrite).toEqual([1]);
  });
  it("c11-session-lost filters only the current owner identity", async () => {
    const run = await fixture({ loadNull: true });
    const prompts = run.rows.filter(r => r.event === "prompt");
    expect(run.rows.filter(r => r.event === "session/new")).toHaveLength(2);
    const text = prompts[1].prompt.filter((p: any) => p.type === "text").map((p: any) => p.text).join("\n");
    expect(text.match(/owner text/g)).toHaveLength(2);
    expect(text.match(/Murage is sending the previous message again/g)).toHaveLength(1);
    expect(prompts[1].prompt.filter((p: any) => p.type === "image")).toHaveLength(1);
    expect(run.source).toEqual([{ id: "old", role: "user", text: "owner text" }, { id: "current", role: "user", text: "owner text" }]);
  });
  it("c11-replay-output does not fence recovery", async () => {
    const run = await fixture({ replay: true, output: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "old thought" } } });
    expect(run.rows.filter(r => r.event === "prompt")).toHaveLength(2);
    expect(run.terminal).toMatchObject({ ok: true });
  });
  it.each(["learn", "margin"] as const)("c11-stop-learning and c11-stop-second-margin %s", async hold => {
    const run = await fixture({ hold, native: hold === "margin" ? 20 : 11 });
    expect(run.terminal).toMatchObject({ stopReason: "cancelled" });
    expect(run.rows.filter(r => r.event === "prompt")).toHaveLength(hold === "margin" ? 2 : 1);
    expect(run.record).toMatchObject({ limit: 40, margin: hold === "margin" ? 12 : 4 });
  });
  it.each(["learn", "margin"] as const)("c11-crash-store rejects failed durable %s", async failPersist => {
    const run = await fixture({ failPersist, native: 20 });
    expect(run.rows.filter(r => r.event === "prompt")).toHaveLength(failPersist === "learn" ? 1 : 2);
    expect(run.terminal).toMatchObject({ ok: false });
    if (failPersist === "learn") expect(run.record).toBeUndefined();
    else expect(run.record).toMatchObject({ margin: 4 });
  });
  it("c11-ephemeral-version does not persist an unidentified route", async () => {
    const run = await fixture({ ephemeral: true });
    expect(run.rows.filter(r => r.event === "prompt").map(r => r.count)).toEqual([64, 36]);
    expect(run.record).toBeUndefined();
  });
  it("c11-renamed-controls retain their actual prefix", async () => {
    const run = await fixture({ renamed: true });
    const prompts = run.rows.filter(r => r.event === "prompt");
    expect(prompts).toHaveLength(2);
    for (const control of controls) expect(prompts[1].visible).toContain(`chief_proposal_${control}`);
  });
  it.each([15, 16])("c11-proposal budget at limit %s", async limit => {
    const run = await fixture({ proposal: true, renamed: true, limit });
    const prompts = run.rows.filter(r => r.event === "prompt");
    expect(prompts).toHaveLength(limit === 15 ? 1 : 2);
    expect(run.record).toMatchObject({ limit });
    if (limit === 16) { expect(prompts[1].visible).toEqual(["chief_proposal_project_propose"]); expect(run.terminal).toMatchObject({ ok: true }); }
  });
  it("c11-review-9 recovery unknown catalog logs no-room with its reason", async () => {
    const run = await fixture({ unknown: true, noStricter: true });
    expect(run.rows.filter(r => r.event === "prompt")).toHaveLength(1);
    expect(run.rows.filter(r => r.event === "spawn")).toHaveLength(1);
    expect(run.terminal).toMatchObject({ ok: false });
    expect(run.lifecycle).toContainEqual(expect.objectContaining({ stage: "recovery", outcome: "no-room", reason: "unknown-catalog" }));
    expect(run.lifecycle.some(row => row.outcome === "unknown-catalog")).toBe(false);
  });
  it("c11-unknown-catalog refuses required nameless catalogs before a learned prompt", async () => {
    const run = await fixture({ cached: 40, unknown: true });
    expect(run.rows.filter(r => r.event === "prompt")).toHaveLength(0);
    expect(run.terminal).toMatchObject({ ok: false });
    expect(run.events).toContainEqual(expect.objectContaining({ type: "runtime.error", message: "Murage could not confirm this AI's tool list or the maximum number of tools it accepts. Your message was not sent." }));
  });
  it.each([undefined, 40])("c11-catalog-growth keeps unseen optional names hidden, cached=%s", async cached => {
    const run = await fixture({ growth: "optional", cached });
    expect(run.terminal).toMatchObject({ ok: true });
    const prompts = run.rows.filter(r => r.event === "prompt");
    expect(prompts.at(-1).visible).not.toContain("murage_connectors_unseen");
    expect(prompts.at(-1).count).toBe(36);
  });
  it.each(["agents", "resources"] as const)("c11-catalog-growth refuses a second unsafe %s change", async growth => {
    const run = await fixture({ growth, cached: 40 });
    expect(run.rows.filter(r => r.event === "spawn")).toHaveLength(2);
    expect(run.rows.filter(r => r.event === "prompt")).toHaveLength(0);
    expect(run.events.some(e => e.type === "runtime.error" && e.message.includes("tool list changed"))).toBe(true);
  });
  it("c11-catalog-growth revalidates a recovery replacement", async () => {
    const run = await fixture({ growth: "agents" });
    expect(run.rows.filter(r => r.event === "spawn")).toHaveLength(2);
    expect(run.rows.filter(r => r.event === "prompt")).toHaveLength(1);
    expect(run.terminal).toMatchObject({ ok: false });
  });
  it("c11-session-lost explicit missing identity starts fresh", async () => {
    const run = await fixture({ loadError: { code: -32602, message: "Session not found", data: "c11-session" } });
    expect(run.rows.filter(r => r.event === "session/new")).toHaveLength(2);
    expect(run.rows.filter(r => r.event === "prompt")).toHaveLength(2);
    expect(run.terminal).toMatchObject({ ok: true });
  });
  it("c11-session-lost auth refusal never falls back", async () => {
    const run = await fixture({ loadError: { code: -32000, message: "Authentication required" } });
    expect(run.rows.filter(r => r.event === "session/new")).toHaveLength(1);
    expect(run.rows.filter(r => r.event === "prompt")).toHaveLength(1);
    expect(run.terminal).toMatchObject({ ok: false });
  });
  it.each([
    { stopAt: "initialize" as const },
    { stopAt: "load" as const },
    { stopAt: "load" as const, loadNull: true },
    { stopAt: "load" as const, loadError: { code: -32602, message: "Session not found", data: "c11-session" } },
  ])("c11-stop-in-handshake %j", async options => {
    const run = await fixture(options);
    expect(run.terminal).toMatchObject({ stopReason: "cancelled" });
    expect(run.rows.filter(r => r.event === "prompt")).toHaveLength(1);
    expect(run.rows.filter(r => r.event === "session/new")).toHaveLength(1);
    expect(run.rows.filter(r => r.event === "session/load")).toHaveLength(0);
    expect(run.withdrawals).toBe(0);
    expect(run.record).toMatchObject({ limit: 40 });
  });
  it("c11-fresh-markers waits for the renamed required role", async () => {
    const run = await fixture({ renamed: true, holdCatalog: true, cached: 40 });
    expect(run.terminal).toMatchObject({ ok: true });
    expect(run.rows.filter(r => r.event === "prompt")).toHaveLength(1);
    expect(run.rows.filter(r => r.event === "spawn")).toHaveLength(2);
  });
  it.each(["browser", "phoneJobs", "localComputer", "computer"] as const)("c11-optional-unknown drops %s without waiting for its marker", async optionalUnknown => {
    const run = await fixture({ optionalUnknown, cached: 40 });
    expect(run.terminal).toMatchObject({ ok: true });
    const prompts = run.rows.filter(r => r.event === "prompt");
    expect(prompts).toHaveLength(1);
    expect(JSON.stringify(prompts[0].prompt)).toContain("count unknown");
    expect(run.rows.filter(r => r.event === "spawn").at(-1).overlay.permission[`${optionalUnknown === "localComputer" ? "computer" : optionalUnknown}_*`]).toBe("deny");
  });
  it("c11-stop-second-prompt after its actual write keeps one notice", async () => {
    const run = await fixture({ stopAt: "prompt" });
    expect(run.rows.filter(r => r.event === "prompt")).toHaveLength(2);
    expect(run.rows.filter(r => r.event === "spawn")).toHaveLength(2);
    expect(run.withdrawals).toBe(0);
    expect(run.terminal).toMatchObject({ stopReason: "cancelled" });
    expect(run.events.filter(e => e.type === "item.started" && e.itemId?.startsWith("tool-limit-"))).toHaveLength(1);
    expect(run.events.filter(e => e.type === "turn.completed")).toHaveLength(1);
    expect(run.events.filter(e => e.type === "content.delta")).toHaveLength(0);
  });
  it("c11-stop-second-prompt never withdraws the original write", async () => {
    const run = await fixture({ stopSecond: true });
    expect(run.rows.filter(r => r.event === "prompt")).toHaveLength(1);
    expect(run.withdrawals).toBe(0);
    expect(run.terminal).toMatchObject({ stopReason: "cancelled" });
    expect(run.events.filter(e => e.type === "item.started" && e.itemId?.startsWith("tool-limit-"))).toHaveLength(1);
  });
  it("c11-no-loop", async () => {
    const run = await fixture({ native: 20 });
    expect(run.rows.filter(r => r.event === "prompt").map(r => r.count)).toEqual([73, 45]);
    expect(run.rows.filter(r => r.event === "spawn")).toHaveLength(2);
    expect(run.record).toMatchObject({ limit: 40, margin: 12 });
    expect(run.terminal).toMatchObject({ ok: false });
  });
  it("c11-preprompt-then-reject", async () => {
    const run = await fixture({ cached: 48, native: 14 });
    expect(run.rows.filter(r => r.event === "spawn"), JSON.stringify({ terminal: run.terminal, rows: run.rows, lifecycle: run.lifecycle })).toHaveLength(3);
    expect(run.rows.filter(r => r.event === "prompt").map(r => r.count)).toEqual([47, 39]);
    expect(run.terminal).toMatchObject({ ok: true });
  });
  it.each([
    { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "live" } },
    { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "thinking" } },
    { sessionUpdate: "plan", entries: [{ content: "step", priority: "high", status: "pending" }] },
    { sessionUpdate: "agent_message_chunk", content: { type: "image", mimeType: "image/png", data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=" } },
    { sessionUpdate: "tool_call", toolCallId: "fixture-call", title: "Fixture tool", kind: "read", status: "in_progress" },
  ])("c11-learn-before-fence %j", async output => {
    const run = await fixture({ output });
    expect(run.rows.filter(r => r.event === "prompt")).toHaveLength(1);
    expect(run.rows.filter(r => r.event === "spawn")).toHaveLength(1);
    expect(run.record).toMatchObject({ limit: 40 });
    expect(run.events.some(e => e.type === "item.started" && e.itemId?.startsWith("tool-limit-"))).toBe(false);
  });
  it("c11-no-room-learned", async () => {
    const run = await fixture({ limit: 20 });
    expect(run.rows.filter(r => r.event === "prompt")).toHaveLength(1);
    expect(run.record).toMatchObject({ limit: 20 });
    expect(run.terminal).toMatchObject({ ok: false });
  });
  it("c11-refused-resend preserves the first actual write", async () => {
    const run = await fixture({ refuseSecond: true });
    expect(run.rows.filter(r => r.event === "spawn")).toHaveLength(2);
    expect(run.rows.filter(r => r.event === "prompt")).toHaveLength(1);
    expect(run.withdrawals).toBe(0);
    expect(run.terminal).toMatchObject({ stopReason: "submission_refused" });
  });
});

beforeEach(() => { vi.stubEnv("FAKE_ACP_MCP_READY", "1"); vi.stubEnv("FAKE_ACP_MCP_LIST", "all:ready"); });
afterEach(() => { vi.unstubAllEnvs(); });
