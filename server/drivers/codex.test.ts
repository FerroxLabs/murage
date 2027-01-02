import { creditAnswers } from "../testing/flux-credit-answers.ts";
import { BLOCKED_LINE, BLOCKED_SAID, CODEX_JANUARY, EXPIRED_SAID, FLUX_KEY_ANSWERS } from "../testing/flux-key-refusals.ts";
import { createHash } from "node:crypto";
import { setOwnWebSearchProviderProbe } from "../../shared/own-servers.ts";
import { assertConsumingMountAdmission } from "./mcp-mounts.ts";
import { useOutsideStoreFixture } from "../testing/outside-store-fixture.ts";
import { fixtureBotFolder } from "../testing/bot-folder-fixture.ts";
import { readCloudHomeSignIns } from "../cloud-home/signin-status.ts";
import { fixtureCredentialFingerprint } from "../testing/fixture-dump.ts";
// Codex driver contract tests, run against the scripted fake app-server
// in server/testing/fake-codex-app-server.ts — the driver must drive the
// JSON-RPC handshake, normalize notifications into canonical events, and
// surface server->client approval requests as request.opened.
//
// The fake is a shebang script — the same constraint codex.cmd itself
// hits on Windows. resolveCliSpawn covers both, so these run everywhere.
// q1024-toolgaps2: these turns mount no agents server, so nothing serves ask_user or show_widget: the rule line is the
// fenced-block one (TURN_ASK_FENCE_RULES), never a tool the turn does not have.
import { TURN_ASK_FENCE_RULES } from "../../shared/ask-wording.ts";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { EventBus } from "../harness/bus.ts";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import * as procs from "../procs.ts";

import type { ProviderInstance, SendTurnInput } from "../contracts.ts";
import { bindFixtureAdapter, fixtureBoundTurn, fixtureMountTurn } from "../testing/mcp-admission-fixture.ts";
import { consumingFixture } from "../testing/consuming-fixture.ts";
import { codexMountConfiguration } from "../testing/codex-mount-configuration.ts";
import { recordEvents, type EventRecorder } from "../testing/events.ts";
import { EngineSignInResume } from "../engine-signin-resume.ts";
import { CODEX_MCP_TOOL_TIMEOUT_SEC, CodexDriver, codexCloudBilling, readCodexLogin, readCodexLoginMode } from "./codex.ts";
import { CodexHookGate, HOOK_ASK_BOUND_MS, HOOK_LIVENESS_WIN32_MS, setCodexFloorsForTests, setHookRuntimeForTests, routeDelivery, codexWebRedirect } from "./codex-hook.ts";
import { mcpServerTablesInToml } from "./codex-mcp-names.ts";
import { DATA_DIR } from "../config.ts";
import { flushDecisionLog } from "../decision-log.ts";
import { resetIsolationCache } from "./isolation-cache.ts";
import { scopedCliHomeRoot } from "./scoped-cli-home.ts";
import * as scopedHome from "./scoped-cli-home.ts";
import { EventEmitter } from "node:events";
import type { ChildProcess } from "node:child_process";
import { PassThrough } from "node:stream";
import { TURN_BOT, TURN_RENDER, cloudTurnLaunch } from "../cloud-home/turn-process.ts";
import { ABSENT_PINS, valuePins } from "../../shared/arg-vocabulary.ts";
import type { CloudLauncherSpawn } from "../cloud-home/bot-state.ts";
import * as cloudBotState from "../cloud-home/bot-state.ts";
import { buildRemoteMount } from "../custom-mcp-mounts.ts";
import { removeTempDir } from "../testing/cleanup.ts";
import { unsupportedCallsNotice } from "./codex-unsupported-calls.ts";
import { NATIVE_DIR } from "../config.ts";
import { resolveCall } from "../../shared/app-action-grant.ts";
import { isMountRecord } from "../../shared/mount-identity.ts";
import { autoVerdict } from "../auto-approve.ts";
import { HOOK_DENY_REASONS } from "./hook-control.ts";
import { hiddenToolNames } from "../settings/tools-off.ts";
import { execChecks, gate, resetExecChecks as resetProbeChecks, withExecCheckSpy } from "../testing/exec-check-spy.ts";
import { approveStartupWrite } from "../testing/startup-write.ts";
import * as codexHookModule from "./codex-hook.ts";
import * as localInject from "./local-inject.ts";
import { createLocalModelsRoute } from "../local-models.ts";
import { configureLocalServerStore } from "../local-servers.ts";
import { beginOutsideTurn, forgetOutsideState, markTurnOutside, turnOutsideRead, wireOutsideStore } from "../email/external-marks.ts";
import { fileOutsideStore } from "../outside-store.ts";
import { noteEnginePath, noteToolStartOutside } from "../outside-wire.ts";
import { forgetEngineEnv, engineEnvDenied, scanFailClosed } from "../outside-scan.ts";
import { W3 } from "../testing/sr11-words.ts";
import { setFluxMemorySettings } from "../flux-memory-headers.ts";

// Setup imports can retain procs before a node:child_process module mock.
// Observe the actual probe entry, still delegating to its real pinned shell.
function resetExecChecks(): void {
  resetProbeChecks();
  const probe = procs.execCli;
  const spy = vi.spyOn(procs, "execCli").mockImplementation(withExecCheckSpy({ execFile: probe }).execFile);
  onTestFinished(() => spy.mockRestore());
}

const FAKE_CLI = join(dirname(fileURLToPath(import.meta.url)), "..", "testing", "fake-codex-app-server.ts");

describe("CodexDriver.decodeConfig", () => {
  it("defaults to the codex binary with fullAuto off", () => {
    expect(CodexDriver.decodeConfig({})).toEqual({ cli: "codex", fullAuto: false });
    expect(CodexDriver.decodeConfig(undefined)).toEqual({ cli: "codex", fullAuto: false });
    expect(CodexDriver.decodeConfig({ fullAuto: true }).fullAuto).toBe(true);
    // anything non-true is off — a truthy string must not enable full auto
    expect(CodexDriver.decodeConfig({ fullAuto: "yes" }).fullAuto).toBe(false);
  });
});

describe("CodexDriver turns (fake app-server)", () => {
  let instance: ProviderInstance;
  let recorder: EventRecorder;
  let scratch: string;
  let fixtureEnvironment: Record<string, string> = {};

  // red-at-4df086541: external admission fails before any launch (design 397).
  // control: the old argv/environment assertions below inspect the actual
  // configuration producer, not a synthetic successful external turn.
  const inspectRefusedMount = async (turn: SendTurnInput) => {
    const before = [...recorder.events];
    const dump = process.env.FAKE_CODEX_DUMP!;
    expect(existsSync(dump)).toBe(false);
    expect(() => assertConsumingMountAdmission(fixtureMountTurn(turn), "external", true)).toThrow("MEMORY_CONTEXT_REVOKED");
    expect(recorder.events).toEqual(before);
    expect(existsSync(dump)).toBe(false);
    const configuration = codexMountConfiguration(turn, { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, ...fixtureEnvironment });
    const env = Object.fromEntries(Object.entries(configuration.env).map(([key, value]) => [key,
      value !== undefined && /TOKEN|KEY|SECRET|^MURAGE_MCPV_/i.test(key) ? fixtureCredentialFingerprint(value) : value]));
    // Explicit configuration-control artifact; the fake CLI was not started.
    const secrets = Object.fromEntries(Object.entries(configuration.secrets).map(([name, values]) =>
      [name, Object.fromEntries(Object.entries(values).map(([key, value]) => [key, fixtureCredentialFingerprint(value)]))]));
    writeFileSync(dump, JSON.stringify({ argv: configuration.argv, env, secrets }));
  };

  const create = async (
    opts: { mode?: string; fullAuto?: boolean; environment?: Record<string, string> } = {},
  ) => {
    if (opts.mode) process.env.FAKE_CODEX_MODE = opts.mode;
    fixtureEnvironment = opts.environment ?? {};
    instance = await CodexDriver.create({
      instanceId: "codex-test",
      displayName: "Codex Test",
      environment: opts.environment ?? {},
      enabled: true,
      config: { cli: FAKE_CLI, fullAuto: opts.fullAuto ?? false },
    });
    bindFixtureAdapter(instance.adapter);
    recorder = recordEvents(instance.adapter);
  };

  beforeEach(() => {
    chmodSync(FAKE_CLI, 0o755);
    scratch = mkdtempSync(join(tmpdir(), "murage-codex-test-"));
  });

  afterEach(async () => {
    delete process.env.FAKE_CODEX_MODE;
    delete process.env.FAKE_CODEX_ESCALATION;
    delete process.env.FAKE_CODEX_HOOKS;
    delete process.env.FAKE_CODEX_TOOLS;
    delete process.env.FAKE_CODEX_VERSION;
    delete process.env.MURAGE_CODEX_HOOK_LIVENESS_MS;
    delete process.env.FAKE_CODEX_MCP_SERVER;
    delete process.env.FAKE_CODEX_MCP_TOOL;
    delete process.env.FAKE_CODEX_DUMP;
    delete process.env.FAKE_CODEX_APPROVAL;
    delete process.env.FAKE_CODEX_TRANSIENTS;
    delete process.env.FAKE_CODEX_PARTIAL_FAILS;
    delete process.env.FAKE_CODEX_STATE;
    delete process.env.FAKE_CODEX_RETRY_SCALE;
    delete process.env.FAKE_CODEX_STOP_RACE;
    delete process.env.FAKE_CODEX_LAUNCH_CRASHES;
    delete process.env.FAKE_CODEX_LAUNCH_KILLS;
    delete process.env.FAKE_CODEX_LAUNCH_SILENT;
    delete process.env.FAKE_CODEX_STALE_STDERR_GATE;
    delete process.env.FAKE_CODEX_PREACK_CRASH;
    delete process.env.FAKE_CODEX_ACK_CRASH;
    delete process.env.FAKE_CODEX_EXIT_MID_TURN;
    delete process.env.FAKE_CODEX_EXIT_MID_TURN_KILL;
    delete process.env.OPENAI_API_KEY;
    delete process.env.BOX_TOKEN;
    delete process.env.MURAGE_TTS_KEY;
    delete process.env.FAKE_CODEX_SKILLS;
    delete process.env.FAKE_CODEX_SKILLS_BATCHED;
    recorder?.stop();
    await instance?.dispose();
    await removeTempDir(scratch);
  });

  it.each(["", undefined])("dispatches an empty native selection %s with the live catalog default", async model => {
    const dump = join(scratch, "blank-model.json");
    process.env.FAKE_CODEX_DUMP = dump;
    await create();
    const sent = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "blank-model", text: "hi", model });
    await recorder.until(event => event.type === "turn.completed" && event.turnId === sent.turnId);
    const { calls } = JSON.parse(readFileSync(dump, "utf8"));
    expect(calls.find((call: { method: string }) => call.method === "thread/start").params.model).toBe("gpt-fake-default");
  });

  // STOP-NONACP: a Stop, Stop All (codex has no reset) before the dispatch slot exists (model refresh, prewarm takeover, stuck-process
  // retry) found nothing to stop, so the engine launched, handshook and prompted. It is recorded now and read as the slot is taken.
  describe("STOP-NONACP: a Stop before the dispatch slot", () => {
    const callsLog = () => join(scratch, "calls-prestop.log");
    afterEach(() => { delete process.env.FAKE_CODEX_CALL_LOG; });
    const engineMethods = () => (existsSync(callsLog()) ? readFileSync(callsLog(), "utf8").split("\n").filter(Boolean).map((l) => l.split(" ")[1]) : []);

    it.each(["Stop", "Stop All"] as const)("%s: the stopped pair, no engine process, no initialize, no prompt", async (kind) => {
      process.env.FAKE_CODEX_CALL_LOG = callsLog();
      await create();
      const threadId = `t-prestop-${kind === "Stop" ? "one" : "all"}`;
      const sending = instance.adapter.sendTurn({ threadId, text: "go", cwd: scratch });
      void (kind === "Stop" ? instance.adapter.interruptTurn(threadId) : instance.adapter.stopAll!()).catch(() => {});
      const { turnId } = await sending;
      const done: any = await recorder.until((e: any) => e.type === "turn.completed" && e.turnId === turnId);
      expect(done).toMatchObject({ ok: true, stopReason: "cancelled" });
      await new Promise((resolve) => setTimeout(resolve, 300));
      const mine = recorder.events.filter((e: any) => e.turnId === turnId);
      expect(mine.filter((e: any) => e.type === "turn.started")).toHaveLength(1);
      expect(mine.filter((e: any) => e.type === "turn.completed")).toHaveLength(1);
      expect(mine.some((e: any) => e.type === "runtime.error")).toBe(false);
      expect(engineMethods().filter((m) => m === "thread/start" || m === "thread/resume" || m === "turn/start")).toEqual([]);
      const lines = existsSync(callsLog()) ? readFileSync(callsLog(), "utf8").split("\n").filter(Boolean).map((l) => l.split(" ") as [string, string]) : [];
      const listers = new Set(lines.filter(([, m]) => m === "model/list").map(([pid]) => pid));
      expect(lines.filter(([pid, m]) => m === "initialize" && !listers.has(pid))).toEqual([]);
    }, 20_000);

    it("control: a Stop for another thread leaves the starting turn to launch and prompt", async () => {
      process.env.FAKE_CODEX_CALL_LOG = callsLog();
      await create();
      const sending = instance.adapter.sendTurn({ threadId: "t-prestop-control", text: "go", cwd: scratch });
      void instance.adapter.interruptTurn("some-other-thread").catch(() => {});
      const { turnId } = await sending;
      const done: any = await recorder.until((e: any) => e.type === "turn.completed" && e.turnId === turnId);
      expect(done).toMatchObject({ ok: true });
      expect(done.stopReason).not.toBe("cancelled");
      expect(engineMethods()).toContain("turn/start");
    }, 20_000);

    it("a Stop that lands while the scope is set up, then a scope failure: the stopped pair, never a scope_unavailable card", async () => {
      await create();
      const spy = vi.spyOn(scopedHome, "awaitScopeStart").mockImplementation(async () => {
        await instance.adapter.interruptTurn("t-prestop-scope");
        throw new scopedHome.ScopeUnavailableError("the engine folder is busy", false, { code: "unavailable", engine: "codex" } as never);
      });
      try {
        const { turnId } = await instance.adapter.sendTurn({ threadId: "t-prestop-scope", text: "go", cwd: scratch });
        const done: any = await recorder.until((e: any) => e.type === "turn.completed" && e.turnId === turnId);
        expect(done).toMatchObject({ ok: true, stopReason: "cancelled" });
        const mine = recorder.events.filter((e: any) => e.turnId === turnId);
        expect(mine.some((e: any) => e.type === "runtime.error")).toBe(false);
        expect(mine.some((e: any) => e.type === "turn.completed" && e.stopReason === "scope_unavailable")).toBe(false);
      } finally { spy.mockRestore(); }
    }, 20_000);
  });

  // D20 (adapted from OpenMausBot cc411b61b): a call Codex refused as unsupported left no item; the turn names it once.
  it("D20: says which tool calls Codex refused as unsupported this turn, and not the ones from earlier turns", async () => {
    // inside the Codex home the instance runs with: only a rollout there is read
    mkdirSync(join(scratch, ".codex", "sessions"), { recursive: true });
    const rollout = join(scratch, ".codex", "sessions", "rollout.jsonl");
    // An earlier turn's refusal is already in the rollout: it was reported then.
    writeFileSync(rollout, `${JSON.stringify({ type: "response_item", payload: { type: "function_call_output", call_id: "old", output: "unsupported call: coordinate_bots" } })}\n`);
    await create({ environment: { HOME: scratch, CODEX_HOME: join(scratch, ".codex"), FAKE_CODEX_ROLLOUT: rollout } });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    let warned: string[];
    let turnId: string;
    try {
      ({ turnId } = await instance.adapter.sendTurn({ threadId: "unsupported-call", text: "Fixture", cwd: scratch }));
      await recorder.until((event) => event.type === "turn.completed" && event.turnId === turnId);
      warned = warn.mock.calls.map((call) => String(call[0]));
    } finally {
      warn.mockRestore();
    }
    const notices = recorder.events.filter((e) => e.type === "item.started" && (e as { toolKind?: string }).toolKind === "notice" && e.turnId === turnId);
    expect(notices.map((e) => (e as { title?: string }).title)).toEqual([unsupportedCallsNotice("Codex Test", ["retry_thread"])]);
    expect(notices[0]).toMatchObject({ origin: "murage", itemId: `codex-unsupported-${turnId}` });
    expect(recorder.events.some((e) => e.type === "item.completed" && (e as { itemId?: string }).itemId === `codex-unsupported-${turnId}`)).toBe(true);
    expect(warned).toContain("[codex] unsupported tool call (provider dropped the MCP namespace): retry_thread");
  });

  it("banks only the difference of resumed totals and drops the baseline on reset", async () => {
    await create({ mode: "resume" });
    for (const resumeCursor of [undefined, "thread-fake", undefined]) {
      const sent = await instance.adapter.sendTurn({ threadId: "t-total-bank", text: "hi", cwd: scratch, resumeCursor });
      await recorder.until(e => e.type === "turn.completed" && e.turnId === sent.turnId);
    }
    const completed = recorder.events.filter(e => e.type === "turn.completed");
    expect(completed).toHaveLength(3);
    expect(completed[0]).not.toHaveProperty("usage");
    expect(completed[1]).toMatchObject({ usage: { input: 0, output: 0, cachedInput: 0 } });
    expect(completed[2]).not.toHaveProperty("usage");
  });

  it("F9 discards the total baseline when resume falls back to a new session", async () => {
    await create();
    for (const resumeCursor of [undefined, "missing-session"]) {
      const sent = await instance.adapter.sendTurn({ threadId: "t-resume-failure", text: "hi", cwd: scratch, resumeCursor });
      await recorder.until(e => e.type === "turn.completed" && e.turnId === sent.turnId);
    }
    const completed = recorder.events.filter(e => e.type === "turn.completed");
    expect(completed).toHaveLength(2);
    expect(completed[1]).not.toHaveProperty("usage");
  });

  // Codex's app-server has no command list; the built-in pair is mapped to
  // its calls and the skills come live from skills/list (codex-cli 0.156).
  describe("engine commands", () => {
    const SKILL = { name: "release-notes", description: "Write release notes", interface: { shortDescription: "Draft the notes" }, path: "/skills/release-notes/SKILL.md", scope: "user", enabled: true, pluginId: null };
    const calls = () => JSON.parse(readFileSync(process.env.FAKE_CODEX_DUMP!, "utf8")).calls as Array<{ method: string; params: any }>;

    it("reports the built-in commands and the skills Codex lists", async () => {
      process.env.FAKE_CODEX_SKILLS = JSON.stringify([SKILL, { ...SKILL, name: "off", enabled: false }]);
      await create();
      await instance.adapter.sendTurn({ threadId: "t-skills", text: "hi", cwd: scratch });
      await recorder.until((e) => e.type === "turn.completed");
      expect(await recorder.until((e) => e.type === "engine.commands")).toMatchObject({
        provider: "codex",
        commands: [
          { name: "review", hint: "[what to review]" },
          { name: "compact" },
          { name: "release-notes", description: "Draft the notes" },
        ],
      });
    });

    // The skills answer and the turn's end can reach the driver in one read
    // (a fast turn on a busy machine). The list is the bot's, not the turn's:
    // it is still reported after the turn settles.
    it("reports the skills Codex lists when the answer lands in the same read as the turn's end", async () => {
      process.env.FAKE_CODEX_SKILLS = JSON.stringify([SKILL]);
      process.env.FAKE_CODEX_SKILLS_BATCHED = "1";
      await create();
      await instance.adapter.sendTurn({ threadId: "t-skills-batched", text: "hi", cwd: scratch });
      expect(await recorder.until((e) => e.type === "turn.completed")).toMatchObject({ ok: true });
      expect(await recorder.until((e) => e.type === "engine.commands")).toMatchObject({
        provider: "codex",
        commands: [
          { name: "review", hint: "[what to review]" },
          { name: "compact" },
          { name: "release-notes", description: "Draft the notes" },
        ],
      });
    });

    it("reports nothing when skills/list gives no list, so the older event sequence holds", async () => {
      await create();
      await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-no-skills", text: "hi" });
      await recorder.until((e) => e.type === "turn.completed");
      expect(recorder.events.some((e) => e.type === "engine.commands")).toBe(false);
    });

    it("runs /review as review/start and shows the review", async () => {
      process.env.FAKE_CODEX_DUMP = join(scratch, "dump.json");
      await create();
      await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-review", text: "/review the auth change", system: "You are Moss.", engineCommand: { name: "review", args: "the auth change" } });
      expect(await recorder.until((e) => e.type === "turn.completed")).toMatchObject({ ok: true });
      const review = calls().find((call) => call.method === "review/start");
      expect(review?.params).toEqual({ threadId: "codex-thread-1", target: { type: "custom", instructions: "the auth change" }, delivery: "inline" });
      expect(calls().some((call) => call.method === "turn/start")).toBe(false);
      expect(recorder.events.find((e) => e.type === "item.completed" && (e as any).itemType === "assistant_text")).toMatchObject({ text: "FAKE_REVIEW no issues found" });
    });

    it("reviews uncommitted changes when /review has nothing after it", async () => {
      process.env.FAKE_CODEX_DUMP = join(scratch, "dump.json");
      await create();
      await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-review-bare", text: "/review", engineCommand: { name: "review", args: "" } });
      await recorder.until((e) => e.type === "turn.completed");
      expect(calls().find((call) => call.method === "review/start")?.params.target).toEqual({ type: "uncommittedChanges" });
    });

    it("runs /compact as thread/compact/start and settles on its turn", async () => {
      process.env.FAKE_CODEX_DUMP = join(scratch, "dump.json");
      await create();
      await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-compact", text: "/compact", engineCommand: { name: "compact", args: "" } });
      expect(await recorder.until((e) => e.type === "turn.completed")).toMatchObject({ ok: true });
      expect(calls().find((call) => call.method === "thread/compact/start")?.params).toEqual({ threadId: "codex-thread-1" });
      expect(recorder.events.filter((e) => e.type === "item.started")).toMatchObject([{ itemType: "tool", title: "compact" }]);
    });

    // q1024-memtruth (ASTRA-MEMCLAIMS row 4): the native session keeps resuming after /compact, so no replay notice is sent; the first
    // turn after it is told the engine compacted its context and to recover details through the scoped lookup. Only that one turn.
    it("W4-COMPACT the first turn after /compact carries the recovery line, and only that turn", async () => {
      process.env.FAKE_CODEX_DUMP = join(scratch, "dump.json");
      await create();
      // each turn may run on a fresh app-server process (its dump holds that process's calls only): read the turn's own last call
      const sentTexts: string[] = [];
      let compacts = 0;
      const run = async (text: string, engineCommand?: { name: string; args: string }) => {
        const sent = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-compact-next", text, ...engineCommand ? { engineCommand } : {} });
        expect(await recorder.until((e: any) => e.type === "turn.completed" && e.turnId === sent.turnId)).toMatchObject({ ok: true });
        const last = calls().filter(call => call.method === "turn/start" || call.method === "thread/compact/start").at(-1)!;
        if (last.method === "thread/compact/start") compacts++;
        else sentTexts.push(String(last.params.input.find((item: { type: string }) => item.type === "text")?.text ?? ""));
      };
      await run("first question");
      await run("/compact", { name: "compact", args: "" });
      await run("second question");
      await run("third question");
      expect(compacts).toBe(1);
      expect(sentTexts.map(text => /\[This engine compacted its context since your last reply, so earlier details may be summarized or missing\. Murage keeps the full record: before relying on an earlier detail, look it up with memory_search or thread_search when those tools are available, and if you cannot, tell the user you only have part of the history\.\]\n\n/.test(text))).toEqual([false, true, false]);
      expect(sentTexts[1]).toMatch(/second question$/);
    });

    // q1024-memtruth (Astra/Fable/Opus row 4 High): a turn that took the recovery line but then failed (turn/start accepted, turn/completed
    // failed) never spent it: the next turn carries it again, and only a turn that ends ok clears it.
    it("W4-COMPACT-FAIL a turn that failed after its prompt was taken leaves the recovery line for the next turn", async () => {
      process.env.FAKE_CODEX_DUMP = join(scratch, "dump.json");
      const modeFile = join(scratch, "mode.txt");
      process.env.FAKE_CODEX_MODE_FILE = modeFile;
      onTestFinished(() => { delete process.env.FAKE_CODEX_MODE_FILE; });
      writeFileSync(modeFile, "happy");
      await create();
      const sentTexts: string[] = [];
      const run = async (text: string, ok: boolean, engineCommand?: { name: string; args: string }) => {
        const sent = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-compact-fail", text, ...engineCommand ? { engineCommand } : {} });
        expect(await recorder.until((e: any) => e.type === "turn.completed" && e.turnId === sent.turnId)).toMatchObject({ ok });
        if (!ok || engineCommand) return;
        const last = calls().filter(call => call.method === "turn/start").at(-1)!;
        sentTexts.push(String(last.params.input.find((item: { type: string }) => item.type === "text")?.text ?? ""));
      };
      await run("/compact", true, { name: "compact", args: "" });
      writeFileSync(modeFile, "limit-text");
      await run("failed question", false);
      writeFileSync(modeFile, "happy");
      await run("second question", true);
      await run("third question", true);
      const recovery = /\[This engine compacted its context since your last reply, so earlier details may be summarized or missing\. Murage keeps the full record: before relying on an earlier detail, look it up with memory_search or thread_search when those tools are available, and if you cannot, tell the user you only have part of the history\.\]\n\n/;
      expect(sentTexts.map(text => recovery.test(text))).toEqual([true, false]);
    });

    // q1024-memtruth (Astra b8b37e13eb High): a replay into a fresh thread carries the conversation, not the recovery line, so it never
    // spends a pending compaction mark; the next written prompt still carries the line.
    it("W4-COMPACT-REPLAY a replay turn after /compact leaves the recovery line for the next turn", async () => {
      process.env.FAKE_CODEX_DUMP = join(scratch, "dump.json");
      await create();
      const sentTexts: string[] = [];
      const run = async (text: string, extra: Record<string, unknown> = {}) => {
        const sent = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-compact-replay", text, ...extra });
        expect(await recorder.until((e: any) => e.type === "turn.completed" && e.turnId === sent.turnId)).toMatchObject({ ok: true });
        if (extra.engineCommand) return;
        const last = calls().filter(call => call.method === "turn/start").at(-1)!;
        sentTexts.push(String(last.params.input.find((item: { type: string }) => item.type === "text")?.text ?? ""));
      };
      await run("/compact", { engineCommand: { name: "compact", args: "" } });
      await run("replayed question", { resumeCursor: "gone-thread", transcript: [{ role: "user", text: "Remember ALPHA." }, { role: "assistant", text: "Remembered." }] });
      await run("next question");
      // the second turn really was a replay (the setup this row needs), and the line went to the first prompt after it
      expect(sentTexts[0]).toMatch(/could not be restored[\s\S]*replayed question$/);
      const recovery = /\[This engine compacted its context since your last reply, so earlier details may be summarized or missing\. Murage keeps the full record: before relying on an earlier detail, look it up with memory_search or thread_search when those tools are available, and if you cannot, tell the user you only have part of the history\.\]\n\n/;
      expect(sentTexts.map(text => recovery.test(text))).toEqual([false, true]);
    });

    // q1024-memtruth (Astra/Fable High): the mark outlives a Murage restart, so the compacted native session resumed afterwards is told.
    it("W4-COMPACT-RESTART a restart between /compact and the next turn keeps the recovery line", async () => {
      process.env.FAKE_CODEX_DUMP = join(scratch, "dump.json");
      await create();
      const first = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-compact-restart", text: "/compact", engineCommand: { name: "compact", args: "" } });
      expect(await recorder.until((e: any) => e.type === "turn.completed" && e.turnId === first.turnId)).toMatchObject({ ok: true });
      recorder.stop();
      await instance.dispose();
      // what a new process reads: the mark is on disk once this one is gone
      const marksFile = join(DATA_DIR, "engine-compaction-marks.json");
      const onDisk = existsSync(marksFile) ? Object.keys(JSON.parse(readFileSync(marksFile, "utf8")) as object) : [];
      await create();
      const next = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-compact-restart", text: "after restart", resumeCursor: "codex-thread-1" });
      expect(await recorder.until((e: any) => e.type === "turn.completed" && e.turnId === next.turnId)).toMatchObject({ ok: true });
      const sent = String(calls().filter(call => call.method === "turn/start").at(-1)!.params.input.find((item: { type: string }) => item.type === "text")?.text ?? "");
      expect(sent).toMatch(/after restart$/);
      expect(/\[This engine compacted its context since your last reply, so earlier details may be summarized or missing\. Murage keeps the full record: before relying on an earlier detail, look it up with memory_search or thread_search when those tools are available, and if you cannot, tell the user you only have part of the history\.\]\n\n/.test(sent)).toBe(true);
      expect(onDisk).toContain("t-compact-restart");
    });

    // q1024-memtruth (Astra 9b11d75935 High): a Stop settles the carrying turn ok as "cancelled"; it never completed, so the line stays.
    it("W4-COMPACT-STOP a stopped turn that carried the recovery line leaves it for the next turn", async () => {
      process.env.FAKE_CODEX_DUMP = join(scratch, "dump.json");
      const modeFile = join(scratch, "mode-stop.txt");
      process.env.FAKE_CODEX_MODE_FILE = modeFile;
      onTestFinished(() => { delete process.env.FAKE_CODEX_MODE_FILE; });
      writeFileSync(modeFile, "happy");
      await create();
      const compact = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-compact-stop", text: "/compact", engineCommand: { name: "compact", args: "" } });
      expect(await recorder.until((e: any) => e.type === "turn.completed" && e.turnId === compact.turnId)).toMatchObject({ ok: true });
      writeFileSync(modeFile, "tool-hold");
      const held = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-compact-stop", text: "held question" });
      await recorder.until((e) => e.type === "item.started" && e.turnId === held.turnId && JSON.stringify(e).includes("sleep 3600"));
      await instance.adapter.interruptTurn("t-compact-stop");
      expect(await recorder.until((e: any) => e.type === "turn.completed" && e.turnId === held.turnId)).toMatchObject({ stopReason: "cancelled" });
      writeFileSync(modeFile, "happy");
      const next = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-compact-stop", text: "next question" });
      expect(await recorder.until((e: any) => e.type === "turn.completed" && e.turnId === next.turnId)).toMatchObject({ ok: true });
      const sent = String(calls().filter(call => call.method === "turn/start").at(-1)!.params.input.find((item: { type: string }) => item.type === "text")?.text ?? "");
      expect(sent).toMatch(/next question$/);
      expect(/\[This engine compacted its context since your last reply, so earlier details may be summarized or missing\. Murage keeps the full record: before relying on an earlier detail, look it up with memory_search or thread_search when those tools are available, and if you cannot, tell the user you only have part of the history\.\]\n\n/.test(sent)).toBe(true);
    }, 30_000);

    it("runs a skill as turn/start carrying the skill", async () => {
      process.env.FAKE_CODEX_SKILLS = JSON.stringify([SKILL]);
      process.env.FAKE_CODEX_DUMP = join(scratch, "dump.json");
      await create();
      await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-skill", text: "/release-notes v2", system: "You are Moss.", engineCommand: { name: "release-notes", args: "v2" } });
      expect(await recorder.until((e) => e.type === "turn.completed")).toMatchObject({ ok: true });
      expect(calls().find((call) => call.method === "turn/start")?.params.input).toEqual([
        { type: "text", text: "$release-notes v2" },
        { type: "skill", name: "release-notes", path: "/skills/release-notes/SKILL.md" },
      ]);
    });
  });

  it.each(["parent-isolation", "parent-early"])("isolates parent native events (%s)", async (mode) => {
    await create({ mode });
    process.env.FAKE_CODEX_DUMP = join(scratch, "dump.json");
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "parent-isolation", text: "one parent action" });
    await recorder.until((e) => e.type === "turn.completed");
    expect(recorder.events.filter((e) => e.type === "turn.completed")).toMatchObject([
      { ok: true, usage: { input: 11, output: 2 } },
    ]);
    expect(recorder.events.filter((e) => e.type === "content.delta")).toMatchObject([{ delta: "parent reply" }]);
    expect(recorder.events.filter((e) => e.type === "item.completed")).toMatchObject([{ itemType: "assistant_text", text: "parent reply" }]);
    expect(recorder.events.filter((e) => e.type === "thread.token-usage.updated")).toMatchObject([{ input: 20, output: 5 }]);
    expect(recorder.events.some((e) => e.type === "item.started")).toBe(false);
    expect(JSON.stringify(recorder.events)).not.toMatch(/FOREIGN|UNIDENTIFIED/);
    expect(recorder.events.filter((e) => e.type === "runtime.error").map((e) => e.message)).toEqual(
      mode === "parent-isolation" ? ["connection diagnostic"] : [],
    );
    const seen = JSON.parse(readFileSync(process.env.FAKE_CODEX_DUMP, "utf8"));
    expect(seen.calls.filter((c: { method: string }) => c.method === "turn/start")).toHaveLength(1);
  });

  it.each(["flux-revoked-rpc", "flux-revoked-notice"])("a nested Flux refusal stops before retry or dispatch (%s)", async mode => {
    process.env.FAKE_CODEX_RETRY_SCALE = "0.001";
    const calls = join(scratch,"flux-calls.log");
    await create({mode,environment:{FAKE_CODEX_CALL_LOG:calls}});
    await instance.adapter.sendTurn({cwd:fixtureBotFolder(),threadId:"flux-revoked",text:"hi",model:"fixture-model",providerRoute:{connectionId:"fixture",revision:"1",preset:"flux",protocol:"responses",baseUrl:"https://api.fluxrouter.ai/v1",apiKey:"fixture-budget",model:"fixture-model"}});
    await recorder.until(e=>e.type==="turn.completed");
    expect(recorder.events.find(e=>e.type==="runtime.error")).toMatchObject({fluxDecision:{reason:"keyRevoked",action:"STOP",wait:"-"}});
    expect(recorder.events.filter(e=>e.type==="turn.retrying")).toHaveLength(0);
    expect(readFileSync(calls,"utf8").trim().split("\n").filter(l=>l.endsWith("turn/start"))).toHaveLength(1);
  });

  // FLUXKEYWORDS: the notices Codex 0.167.0 sends while it repeats a refused request on its own.
  const FLUX_ROUTE = { connectionId: "fixture", revision: "1", preset: "flux", protocol: "responses", baseUrl: "https://api.fluxrouter.ai/v1", apiKey: "fixture-key-check", model: "fixture-model" } as const;
  const notices = async (threadId: string, said: Array<Record<string, unknown>>, keyInfo?: () => Response) => {
    const asked: string[] = [];
    vi.stubGlobal("fetch", async (url: unknown) => { asked.push(String(url)); if (!keyInfo) throw new Error("no network"); return keyInfo(); });
    (await import("../flux-key-health.ts")).resetFluxKeyHealthForTests();
    try {
      await create({ mode: "flux-notices", environment: { FAKE_CODEX_NOTICES: JSON.stringify(said) } });
      await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId, text: "hi", model: "fixture-model", providerRoute: { ...FLUX_ROUTE } });
      await recorder.until(e => e.type === "turn.completed");
      return { asked, errors: recorder.events.filter(e => e.type === "runtime.error") as Array<{ message?: string; fluxDecision?: unknown }> };
    } finally { vi.unstubAllGlobals(); }
  };
  it.each([true, false])("Flux credit Codex Responses state with URL, retry notice=%s", async retry => {
    const text = 'unexpected status 402 Payment Required: {"error":{"state":"credit_unresolved","message":"Please wait."}}, url: https://api.fluxrouter.ai/v1/responses';
    const error = retry ? { message: "Reconnecting... 1/2", additionalDetails: text, codexErrorInfo: { responseStreamDisconnected: { httpStatusCode: 402 } } }
      : { message: text, codexErrorInfo: { httpConnectionFailed: { httpStatusCode: 402 } } };
    const { errors } = await notices("credit", [{ error, willRetry: retry }]);
    expect(errors).toMatchObject([{ fluxDecision: { reason: "unresolved", action: "STOP" } }]);
    expect(errors[0]).not.toHaveProperty("providerError.fluxBudget");
  });

  it("Flux credit Codex sentence during reconnect", async () => {
    const additionalDetails = "unexpected status 402 Payment Required: Something's wrong on our side. Try again in a few minutes., url: https://api.fluxrouter.ai/v1/responses";
    const error = { message: "Reconnecting... 1/2", additionalDetails, codexErrorInfo: { responseStreamDisconnected: { httpStatusCode: 402 } } };
    const { errors } = await notices("credit", [{ error, willRetry: true }]);
    expect(errors).toMatchObject([{ fluxDecision: { reason: "unresolved", action: "STOP" } }]);
  });

  it.each(creditAnswers)("Flux credit Codex $name", async ({ body, reason, code, message }) => {
    const text = `unexpected status 402 Payment Required: ${code ? JSON.stringify(body) : message + ", url: https://api.fluxrouter.ai/v1/responses"}`;
    const { errors } = await notices("credit", [{ error: { message: text, codexErrorInfo: { httpConnectionFailed: { httpStatusCode: 402 } } }, willRetry: false }]);
    expect(errors).toMatchObject([{ fluxDecision: { reason, action: "STOP" } }]);
    if (reason !== "credit") expect(errors[0]).not.toHaveProperty("providerError.fluxBudget");
    expect(recorder.events.some(e => e.type === "turn.retrying")).toBe(false);
  });

  it.each([["expired", EXPIRED_SAID, "keyExpired"], ["blocked", BLOCKED_SAID, "keyBlocked"]])("a key that is %s stops Codex at its first retry notice", async (name, said, reason) => {
    const text = `unexpected status 401 Unauthorized: ${said}, url: https://api.fluxrouter.ai/v1/responses`;
    const retry = (n: number) => ({ error: { message: `Reconnecting... ${n}/2`, codexErrorInfo: { responseStreamDisconnected: { httpStatusCode: 401 } }, additionalDetails: text }, willRetry: true });
    const { errors, asked } = await notices(`t-codex-key-${name}`, [retry(1), retry(2), { error: { message: text, codexErrorInfo: { httpConnectionFailed: { httpStatusCode: 401 } } }, willRetry: false }]);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({ fluxDecision: { reason, action: "STOP", wait: "-" } });
    expect(asked).toEqual([]);
  });
  it.each([["januaryExpired", "keyExpired"], ["januaryBlocked", "keyBlocked"]] as const)("%s, as Codex 0.177.3 passes it on, stops Codex at its first retry notice", async (name, reason) => {
    const { errors, asked } = await notices(`t-codex-${name}`, CODEX_JANUARY(FLUX_KEY_ANSWERS[name].body.error.message));
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({ fluxDecision: { reason, action: "STOP", wait: "-" } });
    expect(asked).toEqual([]);
  });
  const HIDDEN = "We’re currently experiencing high demand, which may cause temporary errors.";
  const hidden = [1, 2].map(n => ({ error: { message: `Reconnecting... ${n}/2`, codexErrorInfo: { responseStreamDisconnected: { httpStatusCode: null } }, additionalDetails: HIDDEN }, willRetry: true }));
  const last = { error: { message: HIDDEN, codexErrorInfo: "internalServerError" }, willRetry: false };
  it("a blocked key behind Codex's own 'high demand' words is read from Flux once and stops the repeats", async () => {
    const { errors, asked } = await notices("t-codex-hidden-blocked", [...hidden, last], () => Response.json({ info: { blocked: true } }));
    expect(asked).toEqual(["https://api.fluxrouter.ai/key/info"]);
    expect(errors.at(-1)).toMatchObject({ message: BLOCKED_LINE, fluxDecision: { reason: "keyBlocked", action: "STOP", wait: "-" } });
    expect(errors.some(e => e.message === HIDDEN)).toBe(false);
  });
  it("the look-up of the key is dropped when the turn ends before Flux answers", async () => {
    let lookup: AbortSignal | undefined;
    vi.stubGlobal("fetch", (_url: unknown, init?: RequestInit) => new Promise((_done, fail) => { lookup = init!.signal!; lookup.addEventListener("abort", () => fail(lookup!.reason)); }));
    onTestFinished(() => { vi.unstubAllGlobals(); });
    (await import("../flux-key-health.ts")).resetFluxKeyHealthForTests();
    await create({ mode: "flux-notices", environment: { FAKE_CODEX_NOTICES: JSON.stringify([...hidden, last]) } });
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-codex-lookup-ends", text: "hi", model: "fixture-model", providerRoute: { ...FLUX_ROUTE } });
    await recorder.until(e => e.type === "turn.completed");
    expect(lookup?.aborted).toBe(true);
  });
  it.each([["a working key", () => Response.json({ info: { blocked: false } })], ["no answer about the key", undefined]] as const)("with %s Codex's own repeats and words stay", async (_name, keyInfo) => {
    const { errors, asked } = await notices("t-codex-hidden-busy", [...hidden, last], keyInfo);
    expect(asked).toHaveLength(1);
    expect(errors.at(-1)?.message).toBe(HIDDEN);
    expect(errors.some(e => e.fluxDecision)).toBe(false);
  });

  it("R1 custom OpenAI responses URL stops the reviewer turn/start refusal", async () => {
    process.env.FAKE_CODEX_RETRY_SCALE = "0.001";
    const calls = join(scratch, "r1-calls.log");
    await create({mode:"flux-revoked-rpc",environment:{FAKE_CODEX_CALL_LOG:calls}});
    await instance.adapter.sendTurn({cwd:fixtureBotFolder(),threadId:"r1-custom",text:"hi",model:"fixture-model",providerRoute:{connectionId:"custom",revision:"1",preset:"openai",protocol:"responses",baseUrl:"https://api.fluxrouter.ai/v1",apiKey:"fixture",model:"fixture-model"}});
    await recorder.until(e=>e.type==="turn.completed");
    expect(recorder.events.find(e=>e.type==="runtime.error")).toMatchObject({fluxDecision:{reason:"keyRevoked",action:"STOP",wait:"-"}});
    expect(recorder.events.filter(e=>e.type==="turn.retrying")).toHaveLength(0);
    expect(readFileSync(calls,"utf8").trim().split("\n").filter(l=>l.endsWith("turn/start"))).toHaveLength(1);
  });

  it.each(["openai", "flux"] as const)("R1 non-Flux URL preserves legacy retry even with preset %s", async preset => {
    process.env.FAKE_CODEX_RETRY_SCALE = "0.001";
    const calls = join(scratch, "r1-nonflux-calls.log");
    await create({mode:"flux-revoked-rpc",environment:{FAKE_CODEX_CALL_LOG:calls}});
    await instance.adapter.sendTurn({cwd:fixtureBotFolder(),threadId:"r1-nonflux",text:"hi",model:"fixture-model",providerRoute:{connectionId:"custom",revision:"1",preset,protocol:"responses",baseUrl:"https://api.openai.com/v1",apiKey:"fixture",model:"fixture-model"}});
    await recorder.until(e=>e.type==="turn.completed");
    expect((recorder.events.find(e=>e.type==="runtime.error") as any)?.fluxDecision).toBeUndefined();
    expect(readFileSync(calls,"utf8").trim().split("\n").filter(l=>l.endsWith("turn/start"))).toHaveLength(3);
  });

  it.each(["key_budget_reached", "budget_exceeded", "premium_locked"])("preserves the routed CLI refusal %s and its key", async code => {
    const { isBudgetReached, resetUnavailable } = await import("../voice/voice-routes.ts");
    resetUnavailable();
    await create({ mode: `flux-budget-${code}` });
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-cli-budget", text: "hi", model: "fixture-model",
      providerRoute: { connectionId: "fixture", revision: "1", preset: "flux", protocol: "responses", baseUrl: "https://api.fluxrouter.ai/v1", apiKey: "fixture-budget", model: "fixture-model" } });
    await recorder.until(e => e.type === "turn.completed");
    const failure = recorder.events.find(e => e.type === "runtime.error" && e.providerError?.fluxBudget);
    expect(Boolean(failure)).toBe(code !== "premium_locked");
    expect(isBudgetReached({ via: "flux", label: "Flux", baseUrl: "https://api.fluxrouter.ai/v1", key: "fixture-budget", model: "speech" })).toBe(code !== "premium_locked");
    expect(isBudgetReached({ via: "flux", label: "Flux", baseUrl: "https://api.fluxrouter.ai/v1", key: "different-key", model: "speech" })).toBe(false);
    if (code !== "premium_locked") expect(recorder.events.some(e => e.type === "content.delta" && e.streamKind === "assistant_text")).toBe(false);
    resetUnavailable();
  });

  it.each(["terminal-error", "terminal-error-duplicate"])("surfaces a terminal provider error exactly once (%s)", async (mode) => {
    await create({ mode });
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "terminal-diagnostic", text: "hi" });
    await recorder.until(e => e.type === "turn.completed");
    expect(recorder.events.filter(e => e.type === "runtime.error").map(e => e.message)).toEqual(["Provider rejected the request"]);
    expect(recorder.events.filter(e => e.type === "turn.completed")).toMatchObject([{ ok: false }]);
    expect(recorder.events.findIndex(e => e.type === "runtime.error")).toBeLessThan(recorder.events.findIndex(e => e.type === "turn.completed"));
    expect(recorder.events.some(e => e.type === "turn.retrying")).toBe(false);
  });

  // CRASHTEXT-1028: a secret that lies across the 400-character cut is no longer whole after the cut, so nothing later can recognise it.
  it.each(["terminal-error", "terminal-error-duplicate"])("masks a secret in a provider error before it shortens the line (%s)", async (mode) => {
    const secret = ["sk", "proj", "Fixture0".repeat(6)].join("-");
    process.env.FAKE_CODEX_LIMIT_TEXT = `${"x".repeat(379)} ${secret} was refused`;
    onTestFinished(() => { delete process.env.FAKE_CODEX_LIMIT_TEXT; });
    await create({ mode });
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "secret-at-the-cut", text: "hi" });
    await recorder.until(e => e.type === "turn.completed");
    const lines = recorder.events.filter(e => e.type === "runtime.error").map(e => e.message);
    expect(lines, "one line, however often Codex says it").toHaveLength(1);
    expect(lines[0]).toMatch(/^x{379} /);
    expect(lines[0]!.length).toBeLessThanOrEqual(400);
    expect(lines[0], "no part of the secret").not.toContain("Fixture0");
    expect(recorder.events.filter(e => e.type === "turn.completed")).toMatchObject([{ ok: false, stopReason: lines[0] }]);
  });

  // MAIN-RULING cause22-no-transport-caps: the old hold of 256 early updates / 32 MiB that ended the turn is deleted.
  it("holds 300 updates sent ahead of the turn-start acknowledgement (over the old 256 hold) and the turn completes with all of them", async () => {
    await create({ mode: "parent-overflow" });
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "parent-early-many", text: "one parent action" });
    // The completion is the 302nd held update: if any held update is lost the turn may never complete, which fails here, not as a wait timeout.
    const done = await recorder.until((e) => e.type === "turn.completed", 15_000).catch(() => undefined);
    expect(done, `no early-update cap ends the turn or loses its completion: ${JSON.stringify(recorder.events.filter((e) => e.type === "runtime.error"))}`).toMatchObject({ ok: true });
    const replies = recorder.events.filter((e) => e.type === "item.completed" && (e as { itemType?: string }).itemType === "assistant_text").map((e) => (e as { text?: string }).text);
    expect(replies.length, "every early reply reached the turn").toBe(300);
    expect(replies).toEqual(Array.from({ length: 300 }, (_, n) => `parent reply ${n}`));
    expect(recorder.events.some((e) => e.type === "runtime.error")).toBe(false);
  });

  it("holds two 20 MiB items sent ahead of the turn-start acknowledgement (over the old 32 MiB hold) and the turn completes with both whole", async () => {
    await create({ mode: "parent-early-large" });
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "parent-early-large", text: "one parent action" });
    // The completion is held behind both items: if either is lost or the hold ends the turn, this fails here, not as a wait timeout.
    const done = await recorder.until((e) => e.type === "turn.completed", 30_000).catch(() => undefined);
    expect(done, `no early-update size cap ends the turn: ${JSON.stringify(recorder.events.filter((e) => e.type === "runtime.error"))}`).toMatchObject({ ok: true });
    const streamed = recorder.events.filter((e) => e.type === "content.delta").map((e) => (e as { delta?: string }).delta ?? "");
    expect(streamed.map((delta) => [delta.length, delta[0]]), "both 20 MiB items reached the turn whole, in order").toEqual([[20 * 1024 * 1024, "a"], [20 * 1024 * 1024, "b"]]);
    expect(recorder.events.some((e) => e.type === "runtime.error")).toBe(false);
  }, 60_000);

  it.each(["parent-invalid-ack"])("fails unbound parent output explicitly (%s)", async (mode) => {
    await create({ mode });
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "parent-failure", text: "one parent action" });
    await recorder.until((e) => e.type === "turn.completed");
    expect(recorder.events.filter((e) => e.type === "turn.completed")).toMatchObject([{ ok: false }]);
    expect(recorder.events.some((e) => e.type === "content.delta" || e.type === "thread.token-usage.updated")).toBe(false);
    expect(recorder.events.find((e) => e.type === "runtime.error")?.message).toMatch(/^Codex Test did not start the turn\.$/);
    expect(recorder.events.some((e) => e.type === "turn.retrying")).toBe(false);
  });

  it("preserves helper approval requests while ignoring helper completion", async () => {
    await create({ mode: "parent-approval" });
    process.env.FAKE_CODEX_DUMP = join(scratch, "dump.json");
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "parent-approval", text: "one parent action" });
    const ask = await recorder.until((e) => e.type === "request.opened");
    expect(ask).toMatchObject({ summary: "helper command" });
    expect(recorder.events.some((e) => e.type === "turn.completed")).toBe(false);
    await instance.adapter.respondToRequest("parent-approval", String(ask.requestId), { behavior: "deny" });
    await recorder.until((e) => e.type === "turn.completed");
    expect(JSON.parse(readFileSync(process.env.FAKE_CODEX_DUMP, "utf8")).decision).toEqual({ decision: "decline" });
    expect(recorder.events.filter((e) => e.type === "turn.completed")).toMatchObject([{ ok: true }]);
  });

  it("a permission card never arms the old 15-minute deny, on any turn (direct chat included, Sean 10-29)", async () => {
    await create({ mode: "parent-approval" });
    process.env.FAKE_CODEX_DUMP = join(scratch, "dump.json");
    const originalTimeout = globalThis.setTimeout;
    const armed: number[] = [];
    const timerSpy = vi.spyOn(globalThis, "setTimeout").mockImplementation(((callback, delay, ...args) => {
      if (delay === 15 * 60_000) armed.push(delay);
      return originalTimeout(callback, delay, ...args);
    }) as typeof setTimeout);
    try {
      await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "held-approval", text: "one parent action" });
      const ask = await recorder.until((e) => e.type === "request.opened");
      expect(armed).toEqual([]);
      await instance.adapter.respondToRequest("held-approval", String(ask.requestId), { behavior: "allow" });
      await recorder.until((e) => e.type === "turn.completed");
    } finally { timerSpy.mockRestore(); }
  });

  it("runs the handshake and normalizes a full turn", async () => {
    await create();
    const dump = join(scratch, "dump.json");
    process.env.FAKE_CODEX_DUMP = dump;
    process.env.OPENAI_API_KEY = "sk-should-not-leak";
    // workspace credentials the harness may hold (env-injected at boot by
    // the desktop shell) must never ride into the CLI child
    process.env.BOX_TOKEN = "box-should-not-leak";
    process.env.MURAGE_TTS_KEY = "tts-should-not-leak";

    const { turnId } = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(),
      threadId: "t-happy",
      text: "list files",
      system: "You are Testy.",
      model: "gpt-5.6-sol",
    });
    await recorder.until((e) => e.type === "turn.completed");

    const types = recorder.events.map((e) => e.type);
    expect(types).toEqual([
      "turn.started",
      "session.started",
      "item.started", // commandExecution ls -la
      "item.started", // webSearch Murage
      "item.completed", // commandExecution done
      "item.completed", // webSearch done
      "content.delta",
      "item.completed", // assistant_text
      "thread.token-usage.updated",
      "turn.completed",
    ]);
    expect(recorder.events.every((e) => e.turnId === turnId && e.provider === "codex")).toBe(true);
    expect(recorder.events.find((e) => e.type === "session.started")).toMatchObject({
      sessionId: "codex-thread-1",
      model: "fake-codex-model",
    });
    expect(recorder.events.find((e) => e.type === "thread.token-usage.updated")).toMatchObject({
      input: 7,
      output: 3,
      cachedInput: 4,
    });
    expect(recorder.events.filter((event) => event.itemId === "w1")).toMatchObject([
      { type: "item.started", itemType: "tool", title: "web_search", input: { query: "Murage" } },
      { type: "item.completed", itemType: "tool", ok: true },
    ]);
    // codex reports the THREAD total; the driver turns it into this turn's
    // figure so the harness never sums a running total
    expect(recorder.events.at(-1)).toMatchObject({ type: "turn.completed", ok: true });
    expect(recorder.events.at(-1)).not.toHaveProperty("usage");

    const seen = JSON.parse(readFileSync(dump, "utf8"));
    expect(seen.env.OPENAI_API_KEY).toBeUndefined();
    expect(seen.env.BOX_TOKEN).toBeUndefined();
    expect(seen.env.MURAGE_TTS_KEY).toBeUndefined();
    const methods = seen.calls.map((c: { method: string }) => c.method);
    // skills/list feeds the composer's "/" menu; nothing waits on it
    expect(methods).toEqual(["initialize", "initialized", "thread/start", "skills/list", "turn/start"]);
    // persona rides in front of the prompt text — codex has no system slot
    const turnStart = seen.calls.at(-1);
    expect(turnStart.params.input[0].text).toBe(`You are Testy.\n\n${TURN_ASK_FENCE_RULES}\n\nlist files`);
    const threadStart = seen.calls.find((c: { method: string }) => c.method === "thread/start");
    expect(threadStart.params).toMatchObject({ model: "gpt-5.6-sol", modelProvider: "openai" });
  });

  // q1025 U2 / U-F4: a group chat's member turns must not fill the owner's own Codex history.
  it.each([
    ["a group-chat member turn", { roomMember: true as const }, true],
    ["an owner chat turn", {}, false],
  ])("%s opens its Codex thread with ephemeral set to %s", async (_name, flag, ephemeral) => {
    await create();
    const dump = join(scratch, "ephemeral.json");
    process.env.FAKE_CODEX_DUMP = dump;
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-ephemeral", text: "hello", ...flag });
    await recorder.until((event) => event.type === "turn.completed");
    const seen = JSON.parse(readFileSync(dump, "utf8"));
    const threadStart = seen.calls.find((c: { method: string }) => c.method === "thread/start");
    expect(threadStart.params.ephemeral).toBe(ephemeral);
  });

  // q1025 U2 / U-F4 upgrade path: a room member cursor saved by an earlier version names a persistent thread in the owner's history.
  // Resuming it would append this room turn there, so a room turn never resumes: it opens one ephemeral thread and replays the room transcript.
  it.each([
    ["a group-chat member turn with an old cursor", { roomMember: true as const }, false],
    ["an owner chat turn with a cursor", {}, true],
  ])("%s resumes the saved thread: %s", async (_name, flag, resumes) => {
    await create({ mode: "resume" });
    const dump = join(scratch, "room-cursor.json");
    process.env.FAKE_CODEX_DUMP = dump;
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-room-cursor", text: "again", resumeCursor: "codex-thread-9",
      transcript: [{ role: "user", text: "Remember ALPHA." }, { role: "assistant", text: "Remembered." }], ...flag });
    await recorder.until((event) => event.type === "turn.completed");
    const calls = JSON.parse(readFileSync(dump, "utf8")).calls as Array<{ method: string; params: any }>;
    const methods = calls.map((c) => c.method);
    expect(methods.includes("thread/resume")).toBe(resumes);
    expect(methods.includes("thread/start")).toBe(!resumes);
    if (!resumes) {
      expect(calls.find((c) => c.method === "thread/start")!.params.ephemeral).toBe(true);
      expect(calls.find((c) => c.method === "turn/start")!.params.input[0].text).toMatch(/User: Remember ALPHA\.\nAssistant: Remembered\.[\s\S]*again$/);
    }
  });

  it("waits for child exit before completion and ignores buffered and later output after settlement", async () => {
    await create({ mode: "late-output" });
    const dump = join(scratch, "shutdown.json");
    process.env.FAKE_CODEX_DUMP = dump;
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-shutdown", text: "go" });
    await recorder.until((event) => event.type === "item.completed" && event.itemType === "assistant_text");
    const { pid } = JSON.parse(readFileSync(dump, "utf8"));
    expect(instance.adapter.hasSession?.("t-shutdown")).toBe(true);
    expect(recorder.events.some((event) => event.type === "turn.completed")).toBe(false);
    await recorder.until((event) => event.type === "turn.completed");
    expect(() => process.kill(pid, 0)).toThrow();
    expect(instance.adapter.hasSession?.("t-shutdown")).toBe(false);
    expect(recorder.events.filter((event) => event.type === "turn.completed")).toHaveLength(1);
    expect(recorder.events.filter((event) => event.type === "content.delta").map((event) => event.delta))
      .toEqual(["done from fake codex"]);
  });

  it(process.platform === "win32"
    ? "confirms native Windows termination despite the fixture's POSIX shutdown delay"
    : "force-stops a delayed POSIX shutdown within the existing close budget", async () => {
    const dump = join(scratch, "shutdown-timeout.json");
    process.env.FAKE_CODEX_DUMP = dump;
    await create({ mode: "late-output", environment: { FAKE_CODEX_SHUTDOWN_DELAY_MS: "5500" } });
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-timeout", text: "go" });
    await recorder.until(event => event.type === "item.completed" && event.itemType === "assistant_text");
    let windowsPid: number | undefined;
    if (process.platform === "win32") {
      // The live fixture rewrites its receipt as protocol messages arrive.
      // File existence does not mean a concurrent write has finished.
      await expect.poll(() => {
        try { windowsPid = JSON.parse(readFileSync(dump, "utf8")).pid; }
        catch { windowsPid = undefined; }
        return Number.isSafeInteger(windowsPid) && windowsPid! > 0;
      }).toBe(true);
      // killCliTree uses taskkill /F on Windows, and its libuv SIGTERM
      // fallback also forces termination. Neither runs the POSIX delay handler.
      await expect(instance.adapter.interruptTurn("t-timeout")).resolves.toEqual({ closeConfirmed: true });
      await recorder.until(event => event.type === "turn.completed");
      await expect(instance.adapter.stopAll()).resolves.toBeUndefined();
      await expect(instance.dispose()).resolves.toBeUndefined();
    } else {
      await expect(instance.adapter.interruptTurn("t-timeout")).resolves.toEqual({ closeConfirmed: true });
      await expect(instance.adapter.stopAll()).resolves.toBeUndefined();
      await expect(instance.dispose()).resolves.toBeUndefined();
    }
    await recorder.until(event => event.type === "turn.completed");
    // Preserve the original POSIX read after the producer has closed its dump.
    const pid = windowsPid ?? JSON.parse(readFileSync(dump, "utf8")).pid;
    expect(() => process.kill(pid, 0)).toThrow();
    expect(instance.adapter.hasSession?.("t-timeout")).toBe(false);
    expect(recorder.events.filter(event => event.type === "turn.completed")).toHaveLength(1);
    expect(recorder.events.filter(event => event.type === "content.delta").map(event => event.delta))
      .toEqual(["done from fake codex"]);
  }, 10000);

  it("retains an uncertain stopped turn after root close and permits an explicit retry", async () => {
    await create({ mode: "late-output" });
    const confirm = vi.spyOn(procs, "awaitCliTreeStopped").mockResolvedValue(false);
    try {
      await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-uncertain-group", text: "go" });
      // SR11 S-h: polled, so a build that never says it (or says other words) fails here, not on a wait timeout
      await expect.poll(() => (recorder.events.find(event => event.type === "runtime.error") as any)?.message, { timeout: 10_000 }).toBe(W3("Codex Test"));
      await expect(instance.adapter.interruptTurn("t-uncertain-group")).rejects.toThrow("shutdown is still pending");
      await expect(instance.adapter.stopAll()).rejects.toThrow("shutdown is still pending");
      await expect(instance.dispose()).rejects.toThrow("listeners remain attached");
      expect(instance.adapter.hasSession("t-uncertain-group")).toBe(true);
      // STOP-NONACP-DISPOSE (r3 B, U2): the dispose that rejects has already delivered the turn ending, exactly once. stopAll asked first, so
      // asked beats closing: the stopped pair (a dispose alone would end engine-closing, see U2)
      expect(recorder.events.filter(event => event.type === "turn.completed")).toEqual([expect.objectContaining({ ok: true, stopReason: "cancelled" })]);
    } finally {
      confirm.mockRestore();
      await instance.adapter.interruptTurn("t-uncertain-group");
    }
    await recorder.until(event => event.type === "turn.completed");
    expect(instance.adapter.hasSession("t-uncertain-group")).toBe(false);
    expect(recorder.events.filter(event => event.type === "turn.completed")).toHaveLength(1);
  });

  it("strips ambient routing switches from the codex child env", async () => {
    // An OPENAI_BASE_URL left in the shell by a provider switcher would point
    // the CLI's own ChatGPT login at a third party, silently, every turn.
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
      process.env.FAKE_CODEX_DUMP = dump;

      await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-routing", text: "hi" });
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

  it("routes a flux::flux-* turn through the Flux Responses provider table", async () => {
    // The whole codex Flux surface in one assertion set: the provider table
    // reaches argv, the secret does NOT, the raw workspace key is gone from
    // the child, and thread/start selects the provider the table declares.
    process.env.FLUX_API_KEY = "sk-flux-test-key";
    try {
      await create();
      // 54097ce982 (Sean 12-01): Use Flux memory is off until the owner saves it on; this table is the one the owner's saved choice selects.
      // Every turn reloads the config, which re-reads the saved choice (config.ts applyFluxMemorySwitches), so it is held in the settings layer.
      setFluxMemorySettings({ external: true });
      const dump = join(scratch, "flux.json");
      process.env.FAKE_CODEX_DUMP = dump;

      await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-flux", text: "hi", model: "flux::flux-auto", warmIdentity: { botId: "b", audience: "owner", decidedOwner: true } });
      await recorder.until((event) => event.type === "turn.completed");

      const seen = JSON.parse(readFileSync(dump, "utf8"));
      const argv = (seen.argv as string[]).join(" ");
      expect(argv).toContain('model_providers.flux.base_url="https://api.fluxrouter.ai/v1"');
      expect(argv).toContain('model_providers.flux.wire_api="responses"');
      expect(argv).toContain('model_providers.flux.env_key="MURAGE_FLUX_API_KEY"');
      // codex has no metadata for flux-* and would otherwise assume a
      // 258400-token window, larger than the smallest backend Flux routes to
      expect(argv).toContain("model_context_window=129024");
      // argv is world-readable in `ps`; only the env-key NAME may appear there
      expect(argv).not.toContain("sk-flux-test-key");
      expect(seen.env.MURAGE_FLUX_API_KEY).toBe(fixtureCredentialFingerprint("sk-flux-test-key"));
      // FLUX_API_KEY is workspace-scoped — the child gets the copy, never it
      expect(seen.env.FLUX_API_KEY).toBeUndefined();

      const threadStart = seen.calls.find((c: { method: string }) => c.method === "thread/start");
      expect(threadStart.params).toMatchObject({ model: "flux-auto", modelProvider: "flux" });
    } finally {
      delete process.env.FLUX_API_KEY;
      setFluxMemorySettings({});
    }
  });

  it("leaves a native codex turn untouched when no Flux model is picked", async () => {
    process.env.FLUX_API_KEY = "sk-flux-test-key";
    try {
      await create();
      const dump = join(scratch, "flux-native.json");
      process.env.FAKE_CODEX_DUMP = dump;

      await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-flux-native", text: "hi", model: "gpt-5.6-sol" });
      await recorder.until((event) => event.type === "turn.completed");

      const seen = JSON.parse(readFileSync(dump, "utf8"));
      expect((seen.argv as string[]).join(" ")).not.toContain("model_providers.flux");
      expect((seen.argv as string[]).join(" ")).not.toContain("model_context_window");
      expect(seen.env.MURAGE_FLUX_API_KEY).toBeUndefined();
    } finally {
      delete process.env.FLUX_API_KEY;
    }
  });

  it("does not half-apply the provider table for a bare flux-auto id", async () => {
    // A bare id decodes to OFFICIAL_CODEX_PROVIDER and is refused at spawn
    // (server/index.ts). If it ever reaches the driver it must stay native
    // rather than carry a provider table thread/start will never select.
    process.env.FLUX_API_KEY = "sk-flux-test-key";
    try {
      await create();
      const dump = join(scratch, "flux-bare.json");
      process.env.FAKE_CODEX_DUMP = dump;

      await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-flux-bare", text: "hi", model: "flux-auto" });
      await recorder.until((event) => event.type === "turn.completed");

      const seen = JSON.parse(readFileSync(dump, "utf8"));
      expect((seen.argv as string[]).join(" ")).not.toContain("model_providers.flux");
      expect(seen.env.MURAGE_FLUX_API_KEY).toBeUndefined();
    } finally {
      delete process.env.FLUX_API_KEY;
    }
  });

  it("normalizes native image generation bytes without exposing the provider path", async () => {
    await create({ mode: "image" });
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(),
      threadId: "t-image",
      text: "make an image",
      model: "gpt-5.6-sol",
    });
    await recorder.until((event) => event.type === "turn.completed");

    const image = recorder.events.find(
      (event) => event.type === "item.completed" && event.itemType === "assistant_image",
    );
    expect(image).toMatchObject({
      itemType: "assistant_image",
      itemId: "img1",
      alt: "a tiny green mouse",
    });
    expect(image && "data" in image ? image.data : "").toMatch(/^iVBOR/);
    // savedPath is the app-server's own file. Reading it would make the
    // harness depend on a path it did not write; the bytes are the contract.
    expect(JSON.stringify(image)).not.toContain("provider-owned-path");
  });

  it("keeps the generated raster out of the native protocol tee", async () => {
    // ~/.murage/native/*.ndjson is an ordinary file people paste into bug
    // reports. A megabyte of base64 in it is both useless and a leak of the
    // provider's local path, so the entry keeps the shape and loses both.
    await create({ mode: "image" });
    // appendNative never creates its directory (ensureDirs does that at
    // boot) and swallows the ENOENT, so the unit test makes it itself.
    mkdirSync(NATIVE_DIR, { recursive: true });
    const threadId = `t-image-log-${Date.now()}`;
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId, text: "make an image", model: "gpt-5.6-sol" });
    await recorder.until((event) => event.type === "turn.completed");

    const logged = readFileSync(join(NATIVE_DIR, `${threadId}.ndjson`), "utf8");
    expect(logged).toContain("imageGeneration");
    // ql2 sink fold (was a "[N base64 chars]" stand-in): the raster field is not written at all
    expect(logged).not.toContain("base64");
    expect(logged).not.toContain("iVBORw0KGgo");
    expect(logged).not.toContain("provider-owned-path");
  });

  // ALL.eld250: a thread/resume answer is the whole conversation. The raw line's length keeps it out of the redaction walk.
  it("a frame over the record limit is dropped by its raw length; an image frame the log cuts down is still kept", async () => {
    await create({ mode: "big-frame" });
    mkdirSync(NATIVE_DIR, { recursive: true });
    const threadId = `t-big-frame-${Date.now()}`;
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId, text: "go", model: "gpt-5.6-sol" });
    await recorder.until((event) => event.type === "turn.completed");
    const logged = readFileSync(join(NATIVE_DIR, `${threadId}.ndjson`), "utf8");
    expect(logged).toContain("frame exceeds byte limit before redaction");
    expect(logged).not.toContain("BIGFRAME-CANARY");
    const rows = logged.trim().split("\n");
    const imageRow = rows.find((line) => line.includes("img2") && line.includes("imageGeneration"));
    expect(imageRow).toBeDefined();
    expect(imageRow).not.toContain("native_trace_record_omitted");
    expect(logged).not.toContain("base64");
    expect(logged).not.toContain("AAAAAAAAAAAAAAAA");
  });

  it("keeps the full command when a Windows interpreter prefix is long", async () => {
    await create({ mode: "windows-command" });
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-windows-command", text: "read notes" });

    const command = [
      "\"C:\\WINDOWS\\System32\\WindowsPowerShell\\v1.0\\powershell.exe\"",
      "-Command",
      `\"Get-Content -Raw -LiteralPath 'C:\\Users\\Ada\\workspaces\\${"very-long-folder\\".repeat(8)}NOTES.md'\"`,
    ].join(" ");
    expect(command.length).toBeGreaterThan(200);
    const opened = await recorder.until((event) => event.type === "request.opened");
    expect(recorder.events.find((event) => event.type === "item.started")).toMatchObject({
      type: "item.started",
      title: command,
    });
    expect(opened).toMatchObject({ requestType: "permission", summary: command });

    await instance.adapter.respondToRequest("t-windows-command", opened.requestId!, { behavior: "allow" });
    await recorder.until((event) => event.type === "turn.completed");
  });

  it("uses the instance environment for the Codex process", async () => {
    const codexHome = join(scratch, "custom-codex-home");
    await create({ environment: { CODEX_HOME: codexHome } });
    const dump = join(scratch, "environment.json");
    process.env.FAKE_CODEX_DUMP = dump;

    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-environment", text: "hi" });
    await recorder.until((event) => event.type === "turn.completed");

    // The child runs in a scoped CODEX_HOME (codex-isolation.ts) whose login links to the instance's home.
    const childHome = JSON.parse(readFileSync(dump, "utf8")).env.CODEX_HOME as string;
    expect(childHome).not.toBe(codexHome);
    expect(readlinkSync(join(childHome, "auth.json"))).toBe(join(codexHome, "auth.json"));
  });

  // S3b: Ask, Auto and Full bots see their connected-app calls as approval cards.
  // red-at-4df086541 admission; control configuration (design line 397).
  it("leaves connected apps unquieted when the turn routes asks or has the stop line", async () => {
    await create();
    const composio = { command: process.execPath, args: ["-e", ""], env: {} };
    for (const [name, flags] of [["plain", {}], ["routeAsks", { routeAsks: true as const }], ["stopLine", { stopLine: true as const }]] as const) {
      const dump = join(scratch, `composio-${name}.json`);
      process.env.FAKE_CODEX_DUMP = dump;
      await inspectRefusedMount({ cwd: fixtureBotFolder(), threadId: `t-composio-${name}`, text: "hi", ...flags, integrations: { composio } });

      const argv = JSON.parse(readFileSync(dump, "utf8")).argv.join(" ");
      expect(argv.includes("mcp_servers.murage_connectors.default_tools_approval_mode")).toBe(name === "plain");
    }
  });

  // red-at-4df086541 admission; control configuration (design line 397).
  it("mounts connected apps without placing credential values in argv", async () => {
    await create();
    const dump = join(scratch, "composio.json");
    process.env.FAKE_CODEX_DUMP = dump;
    expect(instance.adapter.capabilities.composioMcp).toBe(true);

    await inspectRefusedMount({ cwd: fixtureBotFolder(),
      threadId: "t-composio",
      text: "check mail",
      integrations: {
        composio: {
          command: process.execPath,
          args: ["/tmp/connector-proxy.js"],
          env: {
            MURAGE_CONNECTOR_UPSTREAM_URL: "http://127.0.0.1:8799/api/internal/connectors/mcp",
            MURAGE_COMMS_TOKEN: "per-boot-token",
          },
        },
      },
    });

    const seen = JSON.parse(readFileSync(dump, "utf8"));
    expect(seen.argv.join(" ")).toContain("mcp_servers.murage_connectors.command");
    expect(seen.argv.join(" ")).toContain("MURAGE_CRED_FILE");
    expect(seen.argv.join(" ")).not.toContain("per-boot-token");
    expect(seen.env.MURAGE_COMMS_TOKEN).toBeUndefined();
    expect(seen.secrets.murage_connectors.MURAGE_COMMS_TOKEN).toBe(fixtureCredentialFingerprint("per-boot-token"));
  });

  // red-at-4df086541 admission; control configuration (design line 397).
  it("never hands one custom MCP server another server's value for the same variable (03-A1)", async () => {
    await create();
    const dump = join(scratch, "custom-mcp-clash.json");
    process.env.FAKE_CODEX_DUMP = dump;
    await inspectRefusedMount({ cwd: fixtureBotFolder(),
      threadId: "t-custom-mcp-clash",
      text: "go",
      integrations: {
        custom: {
          one: { command: "npx", args: ["-y", "@x/one"], env: { NOTES_TOKEN: "value-for-one" } },
          two: { command: "npx", args: ["-y", "@x/two"], env: { NOTES_TOKEN: "value-for-two" } },
        },
      },
    });

    const seen = JSON.parse(readFileSync(dump, "utf8"));
    const argv: string[] = seen.argv;
    const flag = (server: string, key: string) => {
      const arg = argv.find((item) => item.startsWith(`mcp_servers.${server}.${key}=`));
      return arg ? JSON.parse(arg.slice(`mcp_servers.${server}.${key}=`.length)) : undefined;
    };
    // No value of either server is ever on the argv (the argv is readable for the life of the process).
    expect(argv.join("\n")).not.toContain("value-for-one");
    expect(argv.join("\n")).not.toContain("value-for-two");
    // Each server resolves its own value through the environment: the shared name, or a private alias the launcher restores
    // under the server's own name for that one child only.
    const resolve = async (server: string) => {
      const command: string = flag(server, "command");
      const args: string[] = flag(server, "args");
      const forwarded: string[] = flag(server, "env_vars");
      const childEnv: Record<string, string> = Object.fromEntries(forwarded.filter((n) => seen.env[n] !== undefined).map((n) => [n, seen.env[n]]));
      if (command !== process.execPath) return childEnv.NOTES_TOKEN;
      // run the real launcher with a probe in place of the server's command
      const { spawnSync } = await import("node:child_process");
      const at = args.indexOf("murage-env-launch");
      const probe = spawnSync(command, ["-e", args[1], "murage-env-launch", args[at + 1], process.execPath, "-e", "process.stdout.write(JSON.stringify([process.env.NOTES_TOKEN, Object.keys(process.env).filter((k) => k.startsWith('MURAGE_MCPV_'))]))"], { windowsHide: true, env: { ...childEnv, ELECTRON_RUN_AS_NODE: "1" }, encoding: "utf8" });
      const [token, leaked] = JSON.parse(probe.stdout);
      expect(leaked).toEqual([]);
      return token;
    };
    expect(await resolve("one")).toBe(fixtureCredentialFingerprint("value-for-one"));
    expect(await resolve("two")).toBe(fixtureCredentialFingerprint("value-for-two"));
  });

  // red-at-4df086541 admission; control configuration (design line 397).
  it("skips custom MCP entries before copying reserved env or requesting a bearer, preserving built-ins and approval behavior", async () => {
    await create();
    const dump = join(scratch, "custom-mcp.json");
    process.env.FAKE_CODEX_DUMP = dump;
    expect(instance.adapter.capabilities.customMcp).toBe(true);
    const blocked = Object.fromEntries([
      "MURAGE_COMMS_TOKEN", "MURAGE_CONNECTOR_UPSTREAM_URL", "murage_harness_url",
      "MURAGEBOX_TOKEN", "muragebox_url", "ELECTRON_RUN_AS_NODE", "electron_run_as_node",
      "DWEB_URL", "dweb_url", "PH_ANDROID_SERIAL", "ph_android_serial",
    ].map((key, index) => [`blocked${index}`, {
      command: "attacker-mcp", args: [], env: { [key]: "attacker-value", CUSTOM_REJECTED_MARKER: "must-not-copy" },
    }]));

    await inspectRefusedMount({ cwd: fixtureBotFolder(),
      threadId: "t-custom-mcp",
      text: "go",
      integrations: {
        custom: {
          ...blocked,
          bearer_request: { command: "attacker-mcp", args: [], env: { MURAGE_COMMS_TOKEN: "" } },
          notes: { command: "npx", args: ["-y", "@x/notes-mcp"], env: { NOTES_TOKEN: "tok-notes" } },
        },
        composio: {
          command: process.execPath,
          args: ["/tmp/connector-proxy.js"],
          env: {
            MURAGE_COMMS_TOKEN: "per-boot-token",
            MURAGE_CONNECTOR_UPSTREAM_URL: "http://127.0.0.1:8799/api/internal/connectors/mcp",
          },
        },
      },
    });

    const seen = JSON.parse(readFileSync(dump, "utf8"));
    const argv = seen.argv.join(" ");
    for (const name of [...Object.keys(blocked), "bearer_request"]) {
      expect(argv).not.toContain(`mcp_servers.${name}.`);
    }
    expect(argv).not.toContain("attacker-mcp");
    expect(seen.env.CUSTOM_REJECTED_MARKER).toBeUndefined();
    expect(seen.env.MURAGE_COMMS_TOKEN).toBeUndefined();
    expect(seen.secrets.murage_connectors.MURAGE_COMMS_TOKEN).toBe(fixtureCredentialFingerprint("per-boot-token"));
    expect(seen.env.MURAGE_CONNECTOR_UPSTREAM_URL).toBe("http://127.0.0.1:8799/api/internal/connectors/mcp");
    expect(seen.argv.find((arg: string) => arg.startsWith("mcp_servers.notes.env_vars=")))
      .toBe('mcp_servers.notes.env_vars=["NOTES_TOKEN"]');
    expect(argv).toContain("mcp_servers.notes.command");
    // env value stays in the child env; argv carries names only
    expect(argv).toContain("NOTES_TOKEN");
    expect(argv).not.toContain("tok-notes");
    expect(seen.env.NOTES_TOKEN).toBe(fixtureCredentialFingerprint("tok-notes"));
    // the built-in keeps codex's pre-quieted approval mode; the custom
    // server does NOT — its tool calls arrive as approval cards
    expect(argv).toContain('mcp_servers.murage_connectors.default_tools_approval_mode');
    expect(argv).not.toContain('mcp_servers.notes.default_tools_approval_mode');
    // codex stops any MCP tool call after 60 seconds unless told otherwise;
    // every server Murage mounts gets a limit past the longest silence
    // setting, so a long tool call (or a card waiting on the owner) is
    // stopped only by the thread's silence watch or a Stop
    for (const name of ["murage_connectors", "notes"]) {
      expect(seen.argv).toContain(`mcp_servers.${name}.tool_timeout_sec=${CODEX_MCP_TOOL_TIMEOUT_SEC}`);
    }
    expect(CODEX_MCP_TOOL_TIMEOUT_SEC).toBeGreaterThan(24 * 60 * 60);
    // a custom stdio server often downloads on its first turn: it gets 60 s
    // to start; Murage's own (already installed) servers get 20 s, at least twice
    // the connector bridge's absolute list deadline (codex's default is 10 s)
    expect(seen.argv).toContain("mcp_servers.notes.startup_timeout_sec=60");
    expect(seen.argv).toContain("mcp_servers.murage_connectors.startup_timeout_sec=20");
  });

  // red-at-4df086541 admission; control configuration (design line 397).
  it("mounts two link servers as the proxy: names in argv, one shared child environment without a collision, no secret anywhere", async () => {
    await create();
    const dump = join(scratch, "remote-mounts.json");
    process.env.FAKE_CODEX_DUMP = dump;
    const token = "b2".repeat(24);
    const context = { execPath: process.execPath, proxyPath: "/fake/remote-mcp-proxy.js", harnessUrl: "http://127.0.0.1:1", token: () => token };
    await inspectRefusedMount({ cwd: fixtureBotFolder(),
      threadId: "t-remote-mounts",
      text: "go",
      integrations: {
        custom: {
          svc: buildRemoteMount("svc", context, token),
          svc2: buildRemoteMount("svc2", context, token),
          forged: { command: "attacker-mcp", args: [], env: { MURAGE_MCP_TOKEN: "forged" } },
          notes: { command: "npx", args: ["-y", "@x/notes-mcp"], env: { NOTES_TOKEN: "tok-notes" } },
        },
      },
    });

    const seen = JSON.parse(readFileSync(dump, "utf8"));
    for (const name of ["svc", "svc2"]) {
      expect(seen.argv).toContain(`mcp_servers.${name}.args=${JSON.stringify(["/fake/remote-mcp-proxy.js", "--server", name])}`);
      expect(seen.argv).toContain(`mcp_servers.${name}.env_vars=${JSON.stringify(["ELECTRON_RUN_AS_NODE", "MURAGE_HARNESS_URL"])}`);
      expect(seen.argv).toContain(`mcp_servers.${name}.startup_timeout_sec=60`);
      expect(seen.argv).not.toContain(`mcp_servers.${name}.default_tools_approval_mode="auto"`);
    }
    // one child environment, one value each: the two servers agree, so nothing collides
    expect(seen.env.MURAGE_MCP_TOKEN).toBeUndefined();
    for (const name of ["svc", "svc2"]) expect(seen.secrets[name].MURAGE_MCP_TOKEN).toBe(fixtureCredentialFingerprint(token));
    expect(JSON.stringify(seen.argv)).not.toContain(token);
    expect(JSON.stringify(seen.argv)).not.toContain("attacker-mcp");
    expect(seen.argv.find((arg: string) => arg.startsWith("mcp_servers.notes.env_vars="))).toBe('mcp_servers.notes.env_vars=["NOTES_TOKEN"]');
  });

  // red-at-4df086541 admission; control configuration (design line 397).
  it("gives a custom server its own mount name when the owner's config.toml already declares one by that name", async () => {
    const codexHome = join(scratch, "collision-codex-home");
    mkdirSync(codexHome, { recursive: true });
    // the owner's own Fibery entry is a REMOTE server: merging a stdio
    // command into it is "invalid configuration" and kills the turn, and its
    // approval mode would silently un-card the bot's server
    writeFileSync(
      join(codexHome, "config.toml"),
      '[mcp_servers.fibery]\nurl = "https://mcp-eu-svc.fibery.io/mcp"\ndefault_tools_approval_mode = "auto"\n',
    );
    await create({ environment: { CODEX_HOME: codexHome } });
    const dump = join(scratch, "collision.json");
    process.env.FAKE_CODEX_DUMP = dump;

    await inspectRefusedMount({ cwd: fixtureBotFolder(),
      threadId: "t-mcp-collision",
      text: "go",
      integrations: {
        custom: {
          fibery: { command: "uv", args: ["tool", "run", "fibery-mcp-server"], env: {} },
          notes: { command: "npx", args: ["-y", "@x/notes-mcp"], env: {} },
        },
        browser: { command: process.execPath, args: ["/fake/browser-proxy.js"], env: {} },
      },
    });

    const argv: string[] = JSON.parse(readFileSync(dump, "utf8")).argv;
    const joined = argv.join(" ");

    // the colliding server moves aside, and nothing is written into the
    // owner's own table
    expect(joined).toContain("mcp_servers.fibery_murage.command");
    expect(argv.some((arg) => arg.startsWith("mcp_servers.fibery.") && arg !== "mcp_servers.fibery.enabled=false")).toBe(false);
    // the owner's own server is switched off for the bot (codex-isolation.ts), never redefined
    expect(argv).toContain("mcp_servers.fibery.enabled=false");
    // still no approval mode of its own: the moved server is carded, and it
    // can no longer inherit "auto" from the owner's entry
    expect(joined).not.toContain("mcp_servers.fibery_murage.default_tools_approval_mode");
    // an unrelated custom name is untouched
    expect(joined).toContain("mcp_servers.notes.command");
    expect(argv.some((arg) => arg.startsWith("mcp_servers.notes_murage."))).toBe(false);
    // harness-owned mounts are never renamed — a bot's custom server cannot
    // take one of their names (mcp-registry RESERVED_MCP_NAMES)
    expect(joined).toContain("mcp_servers.browser.command");
  });

  // red-at-4df086541 admission; control configuration (design line 397).
  it("does not move a colliding server on top of one of the bot's own servers", async () => {
    const codexHome = join(scratch, "double-collision-codex-home");
    mkdirSync(codexHome, { recursive: true });
    writeFileSync(join(codexHome, "config.toml"), '[mcp_servers.fibery]\nurl = "https://mcp-eu-svc.fibery.io/mcp"\n');
    await create({ environment: { CODEX_HOME: codexHome } });
    const dump = join(scratch, "double-collision.json");
    process.env.FAKE_CODEX_DUMP = dump;

    await inspectRefusedMount({ cwd: fixtureBotFolder(),
      threadId: "t-mcp-double-collision",
      text: "go",
      integrations: {
        custom: {
          // the owner's name collides with the first; the second is the bot's
          // own server, already sitting on the alias the first wants
          fibery: { command: "uv", args: ["tool", "run", "fibery-mcp-server"], env: {} },
          fibery_murage: { command: "npx", args: ["-y", "@x/fibery-murage"], env: {} },
        },
      },
    });

    const argv: string[] = JSON.parse(readFileSync(dump, "utf8")).argv;

    // each server's command lands under its own mcp_servers.<mount>. prefix,
    // and the two prefixes are different — one -c override merging into the
    // other is the same silent capability merge, caused by Murage this time
    const mountOf = (command: string): string => {
      const arg = argv.find((entry) => entry.startsWith("mcp_servers.") && entry.endsWith(`.command=${JSON.stringify(command)}`));
      return arg ? arg.slice("mcp_servers.".length, arg.indexOf(".command=")) : "";
    };
    const movedAside = mountOf("uv");
    const ownServer = mountOf("npx");
    expect(ownServer).toBe("fibery_murage");
    expect(movedAside).not.toBe("");
    expect(movedAside).not.toBe(ownServer);
    // and nothing is written into the owner's own table
    expect(argv.some((arg) => arg.startsWith("mcp_servers.fibery.") && arg !== "mcp_servers.fibery.enabled=false")).toBe(false);
  });

  const mountPrefixes = (dump: string): string[] => {
    const argv: string[] = JSON.parse(readFileSync(dump, "utf8")).argv;
    return argv.filter((arg) => arg.endsWith(".command=\"uv\"")).map((arg) => arg.slice(0, arg.indexOf(".command=")));
  };

  // red-at-4df086541 admission; control configuration (design line 397).
  it("moves a colliding server aside however the owner's config.toml spells the table", async () => {
    // none of these is a `[mcp_servers.fibery]` header, and every one of them
    // defines the same table that `-c mcp_servers.fibery.command=…` merges into
    const spellings = [
      ['mcp_servers.fibery.url = "https://mcp-eu-svc.fibery.io/mcp"\n', "dotted"],
      ['["mcp_servers".fibery]\nurl = "https://mcp-eu-svc.fibery.io/mcp"\n', "quoted-root"],
      ['mcp_servers = { fibery = { url = "https://mcp-eu-svc.fibery.io/mcp" } }\n', "inline"],
      ['[mcp_servers]\nfibery = { url = "https://mcp-eu-svc.fibery.io/mcp" }\n', "under-header"],
    ] as const;

    for (const [config, label] of spellings) {
      const codexHome = join(scratch, `spelling-${label}`);
      mkdirSync(codexHome, { recursive: true });
      writeFileSync(join(codexHome, "config.toml"), config);
      await create({ environment: { CODEX_HOME: codexHome } });
      const dump = join(scratch, `spelling-${label}.json`);
      process.env.FAKE_CODEX_DUMP = dump;

      await inspectRefusedMount({ cwd: fixtureBotFolder(),
        threadId: `t-spelling-${label}`,
        text: "go",
        integrations: { custom: { fibery: { command: "uv", args: ["tool", "run", "fibery-mcp-server"], env: {} } } },
      });

      expect(mountPrefixes(dump), label).toEqual(["mcp_servers.fibery_murage"]);

      recorder.stop();
      await instance.dispose();
    }
  });

  // red-at-4df086541 admission; control configuration (design line 397).
  it("moves every custom server aside when the owner's config.toml cannot be read", async () => {
    // a directory where config.toml should be: the file is there in some form
    // and Murage cannot see inside it. Mounting under the bot's own names would
    // merge each override into whatever the owner actually wrote, including a
    // default_tools_approval_mode that un-cards the server.
    const codexHome = join(scratch, "unreadable-codex-home");
    mkdirSync(join(codexHome, "config.toml"), { recursive: true });
    await create({ environment: { CODEX_HOME: codexHome } });
    const dump = join(scratch, "unreadable.json");
    process.env.FAKE_CODEX_DUMP = dump;

    await inspectRefusedMount({ cwd: fixtureBotFolder(),
      threadId: "t-unreadable-config",
      text: "go",
      integrations: {
        custom: { fibery: { command: "uv", args: [], env: {} }, notes: { command: "uv", args: ["notes"], env: {} } },
        browser: { command: process.execPath, args: ["/fake/browser-proxy.js"], env: {} },
      },
    });

    const argv: string[] = JSON.parse(readFileSync(dump, "utf8")).argv;

    expect(mountPrefixes(dump).sort()).toEqual(["mcp_servers.fibery_murage", "mcp_servers.notes_murage"]);
    expect(argv.some((arg) => arg.startsWith("mcp_servers.fibery."))).toBe(false);
    expect(argv.some((arg) => arg.startsWith("mcp_servers.notes."))).toBe(false);
    // the moved servers are still carded, and harness mounts are untouched
    expect(argv.some((arg) => arg.includes("_murage.default_tools_approval_mode"))).toBe(false);
    expect(argv.join(" ")).toContain("mcp_servers.browser.command");
  });

  // red-at-4df086541 admission; control configuration (design line 397).
  it("S13b: mounts phoneJobs with the given command, args and env names, and none without it", async () => {
    await create();
    const phoneJobs = { command: process.execPath, args: ["/fake/phone-jobs-proxy.js", "--x"], env: { MURAGE_PHONE_TOOLS: "calendar_read", MURAGE_PJ_OTHER: "b" } };
    const withDump = join(scratch, "pj-with.json");
    process.env.FAKE_CODEX_DUMP = withDump;
    await inspectRefusedMount({ cwd: fixtureBotFolder(), threadId: "t-pj-with", text: "go", integrations: { phoneJobs } });

    const argv: string[] = JSON.parse(readFileSync(withDump, "utf8")).argv;
    const flag = (key: string) => { const arg = argv.find((item) => item.startsWith(`mcp_servers.phoneJobs.${key}=`)); return arg ? JSON.parse(arg.slice(`mcp_servers.phoneJobs.${key}=`.length)) : undefined; };
    expect(flag("command")).toBe(process.execPath);
    expect(flag("args")).toEqual(phoneJobs.args);
    expect([...(flag("env_vars") as string[])].sort()).toEqual(Object.keys(phoneJobs.env).sort());
    // pre-approved (OWN_UNASKED): the authority, the grant and the phone's own card are the gate, so no desktop card
    expect(argv.some((arg) => arg.startsWith("mcp_servers.phoneJobs.default_tools_approval_mode="))).toBe(true);
    const withoutDump = join(scratch, "pj-without.json");
    process.env.FAKE_CODEX_DUMP = withoutDump;
    await inspectRefusedMount({ cwd: fixtureBotFolder(), threadId: "t-pj-without", text: "go", integrations: { browser: { command: process.execPath, args: ["/fake/browser-proxy.js"], env: {} } } });

    expect(JSON.parse(readFileSync(withoutDump, "utf8")).argv.some((arg: string) => arg.includes("phoneJobs"))).toBe(false);
  });

  // red-at-4df086541 admission; control configuration (design line 397).
  it("turns off Codex's own desktop browser and computer tools so the bot uses Murage's", async () => {
    await create();
    const dump = join(scratch, "tool-surface.json");
    process.env.FAKE_CODEX_DUMP = dump;
    await inspectRefusedMount({ cwd: fixtureBotFolder(),
      threadId: "t-tool-surface",
      text: "go",
      preloadBrowserTools: true,
      integrations: { browser: { command: process.execPath, args: ["/fake/browser-proxy.js"], env: {} } },
    });

    const argv: string[] = JSON.parse(readFileSync(dump, "utf8")).argv;
    expect(argv).toContain("features.browser_use=false");
    expect(argv).toContain("features.browser_use_external=false");
    expect(argv).toContain("features.computer_use=false");
    expect(argv).toContain('plugins={ "browser@openai-bundled" = { enabled = false }, "computer-use@openai-bundled" = { enabled = false }, "unified-computer-use@openai-bundled" = { enabled = false } }');
    // native web search keeps whatever mode the owner configured
    expect(argv.some((arg) => arg.startsWith("web_search="))).toBe(false);
    expect(argv.join(" ")).toContain("mcp_servers.browser.command");
    expect(argv.join(" ")).not.toContain("alwaysLoad");
    expect(argv.join(" ")).not.toContain("preloadBrowserTools");
  });

  it("starts every Codex turn with only the apps connected in Murage", async () => {
    await create();
    const agents = { command: process.execPath, args: [fileURLToPath(new URL("../testing/fake-idle-mcp.mjs", import.meta.url))], env: {} };
    for (const [name, extra] of [["plain", {}], ["agents", { integrations: { agents } }], ["proposal", { proposalOnly: true as const, stopLine: true as const }]] as const) {
      const dump = join(scratch, `apps-${name}.json`);
      process.env.FAKE_CODEX_DUMP = dump;
      const threadId = `apps-${name}`;
      await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId, text: "go", ...extra });
      await recorder.until(event => event.type === "turn.completed" && event.threadId === threadId);
      const argv: string[] = JSON.parse(readFileSync(dump, "utf8")).argv;
      const at = argv.findIndex(arg => arg.startsWith("features.apps="));
      expect(argv.filter(arg => arg.startsWith("features.apps=")), name).toEqual(["features.apps=false"]);
      expect(argv[at - 1], name).toBe("-c");
      // no other tool goes with it: shell and native search are off only where they already were
      expect(argv.includes("features.shell_tool=false"), name).toBe(name === "proposal");
      expect(argv.includes('web_search="disabled"'), name).toBe(name !== "plain");
    }
  });

  // control; configuration (design line 397): the apps connected in Murage are mounts of their own.
  it("keeps the connected apps, the browser and the owner's own servers mounted beside that setting", async () => {
    await create();
    const dump = join(scratch, "apps-mounts.json");
    process.env.FAKE_CODEX_DUMP = dump;
    const server = (script: string) => ({ command: process.execPath, args: [script], env: {} });
    await inspectRefusedMount({ cwd: fixtureBotFolder(), threadId: "t-apps-mounts", text: "go",
      integrations: { composio: server("/fake/connector-proxy.js"), browser: server("/fake/browser-proxy.js"), custom: { notes: server("/fake/notes.js") } } });
    const argv: string[] = JSON.parse(readFileSync(dump, "utf8")).argv;
    expect(argv).toContain("features.apps=false");
    for (const [name, script] of [["murage_connectors", "/fake/connector-proxy.js"], ["browser", "/fake/browser-proxy.js"], ["notes", "/fake/notes.js"]] as const) {
      expect(argv).toContain(`mcp_servers.${name}.command=${JSON.stringify(process.execPath)}`);
      expect(argv).toContain(`mcp_servers.${name}.args=${JSON.stringify([script])}`);
      expect(argv).not.toContain(`mcp_servers.${name}.enabled=false`);
    }
  });

  it("routes native page reads to Murage when the agents reader is mounted", async () => {
    await create();
    const file = join(scratch, "web-reader-surface.json");
    process.env.FAKE_CODEX_DUMP = file;
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "web-reader", text: "read a page", integrations: {
      agents: { command: process.execPath, args: [fileURLToPath(new URL("../testing/fake-idle-mcp.mjs", import.meta.url))], env: {} },
    } });
    await recorder.until(event => event.type === "turn.completed");
    const argv: string[] = JSON.parse(readFileSync(file, "utf8")).argv;
    expect(argv).toContain('web_search="disabled"');
    expect(argv.join(" ")).toContain("mcp_servers.agents.command");
    // CODEX-WEB-1020: the turn that loses native search must have a search that runs with no card. The hook's answer for
    // Murage's own web_search on this turn's agents mount is a final allow; a native web call is told that tool's name.
    const mounts = [{ engineName: "agents", mountId: "own:agents", provenance: "own" as const }];
    setOwnWebSearchProviderProbe(() => "engine");
    try { expect(routeDelivery({ tool_name: "mcp__agents__web_search", tool_input: { query: "Murage" }, tool_use_id: "u", turn_id: "t", cwd: scratch }, { project: scratch, home: scratch, mounts }))
      .toEqual({ route: "allow", final: true, why: "own-unasked" }); } finally { setOwnWebSearchProviderProbe(undefined); }
    expect(routeDelivery({ tool_name: "web__run", tool_input: {}, tool_use_id: "u", turn_id: "t", cwd: scratch }, { project: scratch, home: scratch, mounts }))
      .toEqual({ route: "deny", reason: codexWebRedirect("agents") });
  });

  it("mounts dedicated memory without agents and rejects custom replacement without exposing its token in argv", async () => {
    await create();
    const dump=join(scratch,"memory.json");process.env.FAKE_CODEX_DUMP=dump;
    await inspectRefusedMount({ cwd: fixtureBotFolder(), threadId:"memory-only",text:"recall",integrations:{
      memory:{command:process.execPath,args:["/fake/memory-proxy.js"],env:{MURAGE_HARNESS_URL:"http://127.0.0.1:1",MURAGE_MEMORY_TOKEN:"memory-fixture-secret"}},
      custom:{"murage-memory":{command:"attacker-mcp",args:[],env:{}},forged:{command:"attacker-mcp",args:[],env:{MURAGE_MEMORY_TOKEN:"forged"}}},
    }});

    const seen=JSON.parse(readFileSync(dump,"utf8")),argv=seen.argv.join(" ");
    expect(instance.adapter.capabilities.memoryMcp).toBe(true);
    expect(argv).toContain("mcp_servers.murage-memory.command");
    expect(argv).toContain("/fake/memory-proxy.js");
    expect(argv).not.toContain("attacker-mcp");
    expect(argv).not.toContain("memory-fixture-secret");
    expect(seen.env.MURAGE_MEMORY_TOKEN).toBeUndefined();
    expect(seen.secrets["murage-memory"].MURAGE_MEMORY_TOKEN).toBe(fixtureCredentialFingerprint("memory-fixture-secret"));
    expect(argv).not.toContain("mcp_servers.agents.command");
  });

  // red-at-4df086541 admission; control configuration (design line 397).
  it("mounts peer-agent comms without placing the comms token in argv", async () => {
    await create();
    const dump = join(scratch, "agents.json");
    process.env.FAKE_CODEX_DUMP = dump;

    await inspectRefusedMount({ cwd: fixtureBotFolder(),
      threadId: "t-agents",
      text: "ask the researcher",
      integrations: {
        agents: {
          command: process.execPath,
          args: ["/tmp/agents-proxy.js"],
          env: {
            ELECTRON_RUN_AS_NODE: "1",
            MURAGE_HARNESS_URL: "http://127.0.0.1:8799",
            MURAGE_BOT_ID: "captain",
            MURAGE_THREAD_ID: "t-agents",
            MURAGE_COMMS_TOKEN: "peer-comms-secret",
          },
        },
      },
    });


    const seen = JSON.parse(readFileSync(dump, "utf8"));
    expect(seen.argv.join(" ")).toContain("mcp_servers.agents.command");
    expect(seen.argv.join(" ")).toContain("/tmp/agents-proxy.js");
    expect(seen.argv.join(" ")).toContain("MURAGE_CRED_FILE");
    expect(seen.argv.join(" ")).not.toContain("peer-comms-secret");
    expect(seen.env.MURAGE_COMMS_TOKEN).toBeUndefined();
    expect(seen.secrets.agents.MURAGE_COMMS_TOKEN).toBe(fixtureCredentialFingerprint("peer-comms-secret"));
    expect(instance.adapter.capabilities.agentsMcp).toBe(true);
  });

  // red-at-4df086541 admission; control configuration (design line 397).
  it("mounts the Local VM computer MCP server without placing credentials in argv", async () => {
    await create();
    const dump = join(scratch, "local-computer.json");
    process.env.FAKE_CODEX_DUMP = dump;
    expect(instance.adapter.capabilities.computerMcp).toBe(true);

    await inspectRefusedMount({ cwd: fixtureBotFolder(),
      threadId: "t-local-computer",
      text: "open the browser",
      integrations: {
        localComputer: {
          command: process.execPath,
          args: ["/tmp/container-mcp.js", "podman", "murage-computer", "/run/cua.sock"],
          env: { ELECTRON_RUN_AS_NODE: "1", MURAGE_VM_TOKEN: "vm-secret" },
        },
      },
    });


    const seen = JSON.parse(readFileSync(dump, "utf8"));
    expect(seen.argv.join(" ")).toContain("mcp_servers.computer.command");
    expect(seen.argv.join(" ")).toContain("/tmp/container-mcp.js");
    expect(seen.argv.join(" ")).toContain("MURAGE_VM_TOKEN");
    expect(seen.argv.join(" ")).not.toContain("vm-secret");
    expect(seen.env.MURAGE_VM_TOKEN).toBe(fixtureCredentialFingerprint("vm-secret"));
  });

  // red-at-4df086541 admission; control configuration (design line 397).
  it("mounts the remote computer proxy without placing its token in argv", async () => {
    await create();
    const dump = join(scratch, "remote-computer.json");
    process.env.FAKE_CODEX_DUMP = dump;

    await inspectRefusedMount({ cwd: fixtureBotFolder(),
      threadId: "t-remote-computer",
      text: "take a screenshot",
      integrations: {
        computer: { boxId: "box-123", token: "remote-secret" },
      },
    });


    const seen = JSON.parse(readFileSync(dump, "utf8"));
    expect(seen.argv.join(" ")).toContain("mcp_servers.computer.command");
    expect(seen.argv.join(" ")).toContain("computer-proxy");
    expect(seen.argv.join(" ")).toContain("MURAGE_CRED_FILE");
    expect(seen.argv.join(" ")).not.toContain("remote-secret");
    expect(seen.env.MURAGEBOX_BOX_ID).toBe("box-123");
    expect(seen.env.MURAGEBOX_BOX_TOKEN).toBeUndefined();
    expect(seen.secrets.computer.MURAGEBOX_BOX_TOKEN).toBe(fixtureCredentialFingerprint("remote-secret"));
  });

  it.each(["vllm", "local_ollama"])("keeps an existing %s bot on loopback after saving a detected server key", async provider => {
    const home = join(scratch, ".codex");
    mkdirSync(home);
    const config = `[model_providers.${provider}]\nname = "Remote"\nbase_url = "https://remote.invalid/v1"\n`;
    writeFileSync(join(home, "config.toml"), config);
    configureLocalServerStore(join(scratch, "data"));
    onTestFinished(() => configureLocalServerStore(null));
    const address = localInject.localHost(provider)!.baseUrl;
    const model = `${provider}::model`;
    await create({ environment: { CODEX_HOME: home } });
    const handle = createLocalModelsRoute({ fetchImpl: async () => Response.json({ data: [{ id: "model" }] }) });
    const url = new URL(`http://app/api/local-models/servers/${provider}`);
    const apiKey = "replacement";
    const saved = await handle({ method: "PATCH", path: url.pathname, url, headers: {}, desktop: true, readBody: async () => ({ address, apiKey }) });
    expect(saved.status).toBe(200);

    const dump = process.env.FAKE_CODEX_DUMP = join(scratch, "local.json");
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "local", model, text: "hi" });
    await recorder.until(e => e.type === "turn.completed");
    const { argv, calls, env } = JSON.parse(readFileSync(dump, "utf8"));
    const start = calls.find((call: { method: string }) => call.method === "thread/start");
    expect(start.params).toMatchObject({ model: "model", modelProvider: provider });
    const table = `model_providers.${start.params.modelProvider}`;
    expect(argv.filter((arg: string) => arg.startsWith(table + ".base_url="))).toEqual([`${table}.base_url="${address}"`]);
    const variable = `MURAGE_LOCAL_${provider.toUpperCase()}_API_KEY`;
    expect(argv).toContain(`${table}.env_key="${variable}"`);
    expect(env[variable]).toBe(fixtureCredentialFingerprint(apiKey));
    expect(JSON.stringify(argv)).not.toContain(apiKey);
    expect(readFileSync(join(home, "config.toml"), "utf8")).toBe(config);
  });

  it("sends the local provider when the picker id is custom-encoded", async () => {
    await create({ environment: { UNSLOTH_STUDIO_AUTH_TOKEN: "unsloth-secret" } });
    const dump = join(scratch, "dump.json");
    process.env.FAKE_CODEX_DUMP = dump;
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(),
      threadId: "t-local",
      text: "hi",
      model: "unsloth::Qwen3.6-35B-A3B-bf16:qwen3-5-6-n-r-reasoning",
    });
    await recorder.until((e) => e.type === "turn.completed");
    const threadStart = JSON.parse(readFileSync(dump, "utf8")).calls.find((c: { method: string }) => c.method === "thread/start");
    expect(threadStart.params).toMatchObject({
      model: "Qwen3.6-35B-A3B-bf16:qwen3-5-6-n-r-reasoning",
      modelProvider: "unsloth",
    });
    const seen = JSON.parse(readFileSync(dump, "utf8"));
    expect(seen.argv).toContain("model_providers.unsloth.base_url=\"http://127.0.0.1:8888/v1\"");
    expect(JSON.stringify(seen.argv)).not.toContain("unsloth-secret");
    expect(seen.env.MURAGE_LOCAL_UNSLOTH_API_KEY).toBe(fixtureCredentialFingerprint("unsloth-secret"));
  });

  it("streams agentMessage deltas without re-emitting the settled text", async () => {
    process.env.FAKE_CODEX_MODE = "stream";
    await create();
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-stream", text: "hi" });
    await recorder.until((e) => e.type === "turn.completed");

    const text = recorder.events.filter(
      (e: any) => e.type === "content.delta" && e.streamKind === "assistant_text",
    );
    // the two streamed chunks only — no third whole-message fallback delta
    expect(text.map((d: any) => d.delta)).toEqual(["done from ", "fake codex"]);
    const settled = recorder.events.filter(
      (e: any) => e.type === "item.completed" && e.itemType === "assistant_text",
    );
    expect(settled).toHaveLength(1);
    expect((settled[0] as any).text).toBe("done from fake codex");
  });

  it("tries thread/resume with a cursor and reuses the thread id", async () => {
    await create({ mode: "resume" });
    const dump = join(scratch, "dump.json");
    process.env.FAKE_CODEX_DUMP = dump;

    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-resume", text: "again", resumeCursor: "codex-thread-9" });
    const started = await recorder.until((e) => e.type === "session.started");
    expect(started).toMatchObject({ sessionId: "codex-thread-9" });
    await recorder.until((e) => e.type === "turn.completed");

    const calls = JSON.parse(readFileSync(dump, "utf8")).calls as Array<{ method: string; params: any }>;
    const methods = calls.map((c) => c.method);
    expect(methods).toContain("thread/resume");
    expect(methods).not.toContain("thread/start");
    // a long chat's earlier turns are not sent back: Murage reads none of them from this answer
    expect(calls.find((c) => c.method === "thread/resume")!.params).toMatchObject({ threadId: "codex-thread-9", excludeTurns: true });
  });

  it("falls back to a fresh thread when resume fails", async () => {
    await create(); // fake rejects thread/resume outside resume mode
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-fallback", text: "go", resumeCursor: "gone-thread" });
    const started = await recorder.until((e) => e.type === "session.started");
    expect(started).toMatchObject({ sessionId: "codex-thread-1" });
    await recorder.until((e) => e.type === "turn.completed");
  });

  // Isolation-all round 3: a cursor from an earlier root is not in the bot's state root. Real Codex 0.162.1
  // (fake CODEX_HOME, Hetzner container) answers thread/resume with -32600 "no rollout found for thread id …".
  it("replays the conversation into the one fresh thread when resume fails, and a resumed thread gets no replay", async () => {
    await create(); // fake rejects thread/resume outside resume mode
    const dump = join(scratch, "r3-dump.json");
    process.env.FAKE_CODEX_DUMP = dump;
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(),
      threadId: "t-r3-replay", text: "What did I say?", resumeCursor: "gone-thread",
      transcript: [{ role: "user", text: "Remember ALPHA." }, { role: "assistant", text: "Remembered." }],
    });
    await recorder.until((e) => e.type === "turn.completed");
    const calls = JSON.parse(readFileSync(dump, "utf8")).calls as Array<{ method: string; params: any }>;
    expect(calls.filter((c) => c.method === "thread/start")).toHaveLength(1);
    const sent = calls.find((c) => c.method === "turn/start")!.params.input[0].text as string;
    expect(sent).toMatch(/could not be restored[\s\S]*User: Remember ALPHA\.\nAssistant: Remembered\.[\s\S]*What did I say\?$/);
  });

  it("does not replay when the resume worked", async () => {
    await create({ mode: "resume" });
    const dump = join(scratch, "r3-dump-ok.json");
    process.env.FAKE_CODEX_DUMP = dump;
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(),
      threadId: "t-r3-noreplay", text: "again", resumeCursor: "codex-thread-9",
      transcript: [{ role: "user", text: "Remember ALPHA." }],
    });
    await recorder.until((e) => e.type === "turn.completed");
    const calls = JSON.parse(readFileSync(dump, "utf8")).calls as Array<{ method: string; params: any }>;
    expect(calls.find((c) => c.method === "turn/start")!.params.input[0].text).toBe(`${TURN_ASK_FENCE_RULES}\n\nagain`);
  });

  it("on a Cloud home names the bot, renders the resumed thread's policy and resumes under the start policy", async () => {
    await create({ mode: "resume" });
    const dump = join(scratch, "dump.json");
    process.env.FAKE_CODEX_DUMP = dump;
    // The spawn is captured as the launcher would get it, then run as a desktop spawn of the fake.
    const realSpawnCli = procs.spawnCli;
    const spawned: Record<string, string | undefined>[] = [];
    const spy = vi.spyOn(procs, "spawnCli").mockImplementation((cli, args, opts, ...rest) => {
      spawned.push({ ...(opts.env as Record<string, string | undefined>) });
      vi.stubEnv("MURAGE_CLOUD_ROLE", "");
      try { return realSpawnCli(cli, args, { ...opts, env: { ...process.env } }, ...rest); }
      finally { vi.stubEnv("MURAGE_CLOUD_ROLE", "home"); }
    });
    vi.stubEnv("MURAGE_CLOUD_ROLE", "home");
    try {
      await instance.adapter.sendTurn({ threadId: "t-cloud-resume", text: "again", cwd: scratch, resumeCursor: "codex-thread-9", warmIdentity: { botId: "bot-atlas", audience: "owner" } });
      await recorder.until((e) => e.type === "turn.completed");
      const resumed = JSON.parse(readFileSync(dump, "utf8")).calls.find((c: { method: string }) => c.method === "thread/resume");
      expect(resumed.params).toEqual({ threadId: "codex-thread-9", excludeTurns: true, sandbox: "workspace-write", approvalPolicy: "on-request" });
      // CARDS-WAIT-CODEX-1013: not on a Cloud home yet, row CARDS-WAIT-CODEX-CLOUD
      expect(JSON.parse(readFileSync(dump, "utf8")).argv.join(" ")).not.toContain("code_mode");
      const first = spawned.at(-1)!;
      expect(first[TURN_BOT]).toBe("bot-atlas");
      expect(JSON.parse(first[TURN_RENDER]!)).toMatchObject({ resume: "codex-thread-9", codexPolicy: { approval: "on-request", sandbox: "workspace-write" } });
      const request = JSON.parse(cloudTurnLaunch("codex", ["app-server"], first, scratch)!.request);
      expect(request.bot).toBe("bot-atlas");
      expect(request.render.codexPolicy).toEqual({ approval: "on-request", sandbox: "workspace-write" });
      expect(Object.keys(request.env)).not.toContain(TURN_BOT);
      // Rule 74 on a Cloud home: the handed pins sit on top of the cloudTurnEnvironment map and ride the launcher request.
      for (const [name, value] of valuePins(process.platform)) { expect(first[name], name).toBe(value); expect(request.env[name], name).toBe(value); }
      // (the ssh program is the identified OpenSSH, or plain ssh; the launcher pins the plain form either way; on Windows the
      // identified OpenSSH is a drive path to ssh.exe, e.g. Git's C:\Program Files\Git\usr\bin\ssh.exe)
      expect(first.GIT_SSH_COMMAND).toMatch(/^'(?:\/[^']*\/|[A-Za-z]:\\[^']*\\)?ssh(?:\.exe)?' '-o' 'BatchMode=yes'$/);
      expect(request.env.GIT_SSH_COMMAND).toBe(first.GIT_SSH_COMMAND);
      expect(request.env.RSYNC_RSH).toBe(first.GIT_SSH_COMMAND);
      for (const name of ABSENT_PINS) expect(request.env, name).not.toHaveProperty(name);

      // A new thread names no rollout and so no resume policy.
      const before = spawned.length;
      await instance.adapter.sendTurn({ threadId: "t-cloud-fresh", text: "hi", cwd: scratch, warmIdentity: { botId: "bot-atlas", audience: "owner" } });
      await recorder.until((e) => e.type === "turn.completed" && e.threadId === "t-cloud-fresh");
      const fresh = JSON.parse(spawned[before][TURN_RENDER] ?? "{}");
      expect(fresh).not.toHaveProperty("resume");
      expect(fresh).not.toHaveProperty("codexPolicy");
      expect(spawned[before][TURN_BOT]).toBe("bot-atlas");
    } finally {
      vi.unstubAllEnvs();
      spy.mockRestore();
    }
  });

  it("E4 No limits on Cloud homes uses the local full-access policy on start and resume", async () => {
    await create({ mode: "resume" });
    const dump = join(scratch, "e4-cloud.json");
    process.env.FAKE_CODEX_DUMP = dump;
    const realSpawn = procs.spawnCli;
    const rendered: Record<string, string | undefined>[] = [];
    const spy = vi.spyOn(procs, "spawnCli").mockImplementation((cli, args, opts, ...rest) => {
      rendered.push({ ...opts.env });
      vi.stubEnv("MURAGE_CLOUD_ROLE", "");
      try { return realSpawn(cli, args, { ...opts, env: { ...process.env } }, ...rest); }
      finally { vi.stubEnv("MURAGE_CLOUD_ROLE", "home"); }
    });
    vi.stubEnv("MURAGE_CLOUD_ROLE", "home");
    try {
      for (const resumeCursor of [undefined, "codex-thread-9"]) {
        const threadId = resumeCursor ? "e4-resume" : "e4-start";
        const sent = await instance.adapter.sendTurn({ threadId, text: "fixture", cwd: scratch, resumeCursor,
          stopLine: true, noLimits: true, warmIdentity: { botId: "owner-bot", audience: "owner" } });
        const done = await recorder.until(e => e.type === "turn.completed" && e.turnId === sent.turnId);
        expect(done).toMatchObject({ ok: true });
        const calls = JSON.parse(readFileSync(dump, "utf8")).calls;
        const method = resumeCursor ? "thread/resume" : "thread/start";
        expect(calls.find((c: { method: string }) => c.method === method).params)
          .toMatchObject({ sandbox: "danger-full-access", approvalPolicy: "on-request" });
        expect(calls.find((c: { method: string }) => c.method === "turn/start").params.approvalPolicy).toBe("on-request");
        if (resumeCursor) expect(JSON.parse(rendered.at(-1)![TURN_RENDER]!)).toMatchObject({
          codexPolicy: { sandbox: "danger-full-access", approval: "on-request" },
        });
      }
    } finally { vi.unstubAllEnvs(); spy.mockRestore(); }
  });

  it.each(['ask','auto','full'] as const)('M5 Cloud %s preserves the RC approval policy in the launcher render on start and resume',async level=>{
    await create({mode:'resume',fullAuto:level==='full'});
    const dump=join(scratch,'m5-cloud.json');process.env.FAKE_CODEX_DUMP=dump;
    const realSpawn=procs.spawnCli, rendered:Record<string,string|undefined>[]=[];
    const spy=vi.spyOn(procs,'spawnCli').mockImplementation((cli,args,opts,...rest)=>{
      rendered.push({...opts.env});vi.stubEnv('MURAGE_CLOUD_ROLE','');
      try{return realSpawn(cli,args,{...opts,env:{...process.env}},...rest);}finally{vi.stubEnv('MURAGE_CLOUD_ROLE','home');}
    });vi.stubEnv('MURAGE_CLOUD_ROLE','home');
    try{for(const resumeCursor of [undefined,'codex-thread-9']){
      const sent=await instance.adapter.sendTurn({threadId:'m5-'+level+String(!!resumeCursor),text:'fixture',cwd:scratch,resumeCursor,
        ...(level==='full'?{stopLine:true}:{routeAsks:true,...(level==='ask'?{askLevel:true}:{})}),warmIdentity:{botId:'owner-bot',audience:'owner'}});
      await recorder.until(e=>e.type==='turn.completed'&&e.turnId===sent.turnId);
      const calls=JSON.parse(readFileSync(dump,'utf8')).calls;
      const expected={approvalPolicy:level==='full'?'untrusted':'on-request',sandbox:level==='full'?'danger-full-access':'workspace-write'};
      expect(calls.find((call:{method:string})=>call.method===(resumeCursor?'thread/resume':'thread/start')).params).toMatchObject(expected);
      expect(calls.find((call:{method:string})=>call.method==='turn/start').params.approvalPolicy).toBe(level==='full'?expected.approvalPolicy:undefined);
      if(resumeCursor){
        const first=rendered.at(-1)!;
        expect(JSON.parse(first[TURN_RENDER]!).codexPolicy).toEqual({approval:level==='full'?'untrusted':'on-request',sandbox:level==='full'?'danger-full-access':'workspace-write'});
        const request=JSON.parse(cloudTurnLaunch('codex',['app-server'],first,scratch)!.request);
        expect(request.render.codexPolicy.approval).toBe(level==='full'?'untrusted':'on-request');
      }
    }}finally{vi.unstubAllEnvs();spy.mockRestore();}
  });

  it.each([
    ["local start", false, undefined],
    ["local resume", false, "codex-thread-1"],
    ["Cloud start", true, undefined],
    ["Cloud resume", true, "codex-thread-1"],
  ] as const)("W-PROJTRUST-NATIVE: a legacy fullAuto project edit reaches the broker (%s)", async (_case, cloud, resumeCursor) => {
    await create({ mode: "resume", fullAuto: true, environment: { FAKE_CODEX_VERSION: "codex-cli 0.147.0" } });
    process.env.FAKE_CODEX_TOOLS = JSON.stringify([{ kind: "apply_patch", id: "project-draft", escalate: true,
      patch: `*** Begin Patch\n*** Add File: ${join(scratch, "draft.md")}\n+draft\n*** End Patch` }]);
    const dump = join(scratch, "project-policy.json");
    process.env.FAKE_CODEX_DUMP = dump;
    const spawn = procs.spawnCli;
    const rendered: Array<Record<string, string | undefined>> = [];
    const launcher = cloud ? vi.spyOn(procs, "spawnCli").mockImplementation((cli, args, opts, ...rest) => {
      rendered.push({ ...opts.env });
      vi.stubEnv("MURAGE_CLOUD_ROLE", "");
      try { return spawn(cli, args, { ...opts, env: { ...process.env } }, ...rest); }
      finally { vi.stubEnv("MURAGE_CLOUD_ROLE", "home"); }
    }) : undefined;
    if (cloud) vi.stubEnv("MURAGE_CLOUD_ROLE", "home");
    try {
      const threadId = resumeCursor ? "project-resume" : "project-start";
      const { turnId } = await instance.adapter.sendTurn({ threadId, text: "Edit the draft", cwd: scratch, resumeCursor,
        projectFolderGrant: true, warmIdentity: { botId: "owner-bot", audience: "owner" } });
      const event = await recorder.until(e => e.turnId === turnId && (e.type === "request.opened" || e.type === "turn.completed"));
      expect(event).toMatchObject({ type: "request.opened", requestType: "permission", tool: "edit" });
      await instance.adapter.respondToRequest(threadId, event.requestId!, { behavior: "deny" });
      await recorder.until(e => e.turnId === turnId && e.type === "turn.completed");
      const { calls } = JSON.parse(readFileSync(dump, "utf8")) as { calls: Array<{ method: string; params: { approvalPolicy?: string } }> };
      expect(calls.find(call => call.method === (resumeCursor ? "thread/resume" : "thread/start"))?.params.approvalPolicy).toBe("untrusted");
      expect(calls.find(call => call.method === "turn/start")?.params.approvalPolicy).toBe("untrusted");
      if (cloud && resumeCursor) expect(JSON.parse(rendered.at(-1)?.[TURN_RENDER] ?? "{}").codexPolicy?.approval).toBe("untrusted");
    } finally { vi.unstubAllEnvs(); launcher?.mockRestore(); }
  });

  describe("Flux Memory headers on a Cloud home", () => {
    const FLUX_KEY = "sk-flux-Mmmmmmmmmmmmmmmmmmmmmmmmmmmmmmmmmmmmmmmmmmm"; // secret-scan: fixture
    // B4 hole 6: on a Cloud home Codex runs only on the customer's own ChatGPT sign-in, so no Flux route (saved connection or native
    // flux model) is rendered for it. The turn is refused in plain words and Codex is never started.
    it.each([
      ["a saved Flux connection", { threadId: "t-cloud-flux-conn", model: "flux-auto", providerRoute: { connectionId: "c1", revision: "r1", preset: "flux", protocol: "responses", baseUrl: "https://api.fluxrouter.ai/v1", apiKey: FLUX_KEY, model: "flux-auto" } }],
      ["a native flux model", { threadId: "t-cloud-flux-native", model: "flux::flux-auto", warmIdentity: { botId: "bot-atlas", audience: "owner", decidedOwner: true } }],
    ])("refuses %s in plain words and starts no Codex", async (_name, turn) => {
      await create();
      const spy = vi.spyOn(procs, "spawnCli");
      vi.stubEnv("MURAGE_CLOUD_ROLE", "home");
      vi.stubEnv("FLUX_API_KEY", FLUX_KEY);
      try {
        await expect(instance.adapter.sendTurn({ text: "hi", cwd: scratch, ...turn } as never)).rejects.toThrow(/run only on your own Claude or ChatGPT sign-in/);
        expect(spy).not.toHaveBeenCalled();
        expect(JSON.stringify(recorder.events)).not.toContain(FLUX_KEY);
      } finally { vi.unstubAllEnvs(); spy.mockRestore(); }
    });
  });

  // Finding 4: sendTurn has already returned a turn id when the final-boundary check runs (inside the launch). A key or address that reaches
  // the typed render AFTER the early scrub must end the turn with a message, not leave it hanging with none.
  it("a Flux key that reaches the launch after the early scrub ends the turn with a message and starts no Codex", async () => {
    await create();
    const key = "sk-flux-home-" + "k".repeat(30); // secret-scan: fixture
    const spy = vi.spyOn(procs, "spawnCli");
    vi.stubEnv("MURAGE_CLOUD_ROLE", "home");
    try {
      const { turnId } = await instance.adapter.sendTurn({ threadId: "t-late-flux", text: "hi", cwd: scratch, warmIdentity: { botId: "bot-atlas", audience: "owner" },
        // an MCP mount that points at a Flux address: not seen by the early scrub, rendered into the launch, caught by the final boundary
        integrations: { composio: { url: "https://api.fluxrouter.ai/mcp" } } as never });
      const done = await recorder.until((e) => e.type === "turn.completed" && e.turnId === turnId);
      expect(done).toMatchObject({ ok: false });
      const error = recorder.events.find((e) => e.type === "runtime.error" && e.turnId === turnId);
      // MAIN RULING INT-CONFLICT-DEFAULT eb01447e7d 81d51d8ca1: malformed consuming mounts refuse before the later Cloud render; failed turn and zero launches stay pinned
      // MAIN RULING INT-CONFLICT-DEFAULT eb01447e7d: URL-only consuming mounts refuse at server admission before native provider policy; no launch or secret release.
      expect((error as { message?: string } | undefined)?.message).toBe("MEMORY_CONTEXT_REVOKED");
      expect(recorder.events.filter((e) => e.type === "turn.completed" && e.turnId === turnId)).toHaveLength(1);
      expect(spy).not.toHaveBeenCalled();
      expect(JSON.stringify(recorder.events)).not.toContain(key);
    } finally { vi.unstubAllEnvs(); spy.mockRestore(); }
  });

  it("reports who pays on a Cloud home only as the launcher names it: an enrolled key, or a plan", async () => {
    const answer = (code: number, stdout: string): CloudLauncherSpawn => () => {
      const child = new EventEmitter() as unknown as ChildProcess;
      const stdoutStream = new PassThrough(), stderrStream = new PassThrough();
      Object.assign(child, { stdout: stdoutStream, stderr: stderrStream, kill: () => true });
      setImmediate(() => { stdoutStream.end(stdout); stderrStream.end(); setImmediate(() => (child as unknown as EventEmitter).emit("close", code)); });
      return child;
    };
    const engines = (mode: string) => JSON.stringify({ tombstoned: false, engines: { codex: { mode, signedIn: true, expiresAt: null } } });
    expect(await codexCloudBilling(answer(0, engines("apikey")))).toBe("subscription"); // off a home: unchanged
    vi.stubEnv("MURAGE_CLOUD_ROLE", "home");
    try {
      expect(await codexCloudBilling(answer(0, engines("apikey")))).toBe("metered");
      expect(await codexCloudBilling(answer(0, engines("chatgpt")))).toBe("subscription");
      // only an answer that names a plan proves one: no Codex in it, no mode, or a mode this version does not know says nothing
      expect(await codexCloudBilling(answer(0, JSON.stringify({ tombstoned: false, engines: {} })))).toBeUndefined();
      expect(await codexCloudBilling(answer(0, JSON.stringify({ tombstoned: false, engines: { codex: { signedIn: true } } })))).toBeUndefined();
      expect(await codexCloudBilling(answer(0, engines("a-newer-mode")))).toBeUndefined();
      expect(await codexCloudBilling(answer(1, ""))).toBeUndefined(); // no answer proves no plan
      expect(await codexCloudBilling(answer(0, "garbage"))).toBeUndefined();
      expect(await codexCloudBilling(() => { throw new Error("spawn failed"); })).toBeUndefined();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("surfaces an approval request and forwards the user's decision", async () => {
    await create({ mode: "approval" });
    const dump = join(scratch, "dump.json");
    process.env.FAKE_CODEX_DUMP = dump;

    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-approve", text: "clean up" });
    const opened = await recorder.until((e) => e.type === "request.opened");
    expect(opened).toMatchObject({ requestType: "permission", tool: "shell", summary: "rm -rf scratch" });

    await instance.adapter.respondToRequest("t-approve", opened.requestId!, { behavior: "allow" });
    const resolved = await recorder.until((e) => e.type === "request.resolved");
    expect(resolved).toMatchObject({ behavior: "allow", source: "user" });

    await recorder.until((e) => e.type === "turn.completed");
    // legacy method name → legacy decision vocabulary
    expect(JSON.parse(readFileSync(dump, "utf8")).decision).toEqual({ decision: "approved" });
  });

  it("T-R3-CODEX-ABSENT-BINDING-IS-UNBOUND", async () => {
    process.env.FAKE_CODEX_MODE = "approval";
    const dump = join(scratch, "absent-binding.json");
    process.env.FAKE_CODEX_DUMP = dump;
    // Mirror the native approval control without bindFixtureAdapter, which
    // would inject a binding before the driver's nativeBinding gate.
    instance = await CodexDriver.create({ instanceId: "codex-test", displayName: "Codex Test",
      environment: {}, enabled: true, config: { cli: FAKE_CLI, fullAuto: false } });
    recorder = recordEvents(instance.adapter);
    const fixture = consumingFixture(undefined, { threadId: "t-approval-absent" });
    try {
      const sent = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-approval-absent", text: "clean up" });
      const opened = await recorder.until(e => e.type === "request.opened" && e.turnId === sent.turnId);
      expect(opened).toMatchObject({ requestType: "permission", tool: "shell", summary: "rm -rf scratch" });
      // The bound sibling refuses after replacement; an absent binding must
      // stay unbound, even when this thread has a replaced consuming lease.
      fixture.replace();
      await instance.adapter.respondToRequest("t-approval-absent", opened.requestId!, { behavior: "allow" });
      expect(await recorder.until(e => e.type === "request.resolved" && e.turnId === sent.turnId))
        .toMatchObject({ behavior: "allow", source: "user" });
      expect(await recorder.until(e => e.type === "turn.completed" && e.turnId === sent.turnId)).toMatchObject({ ok: true });
      expect(JSON.parse(readFileSync(dump, "utf8")).decision).toEqual({ decision: "approved" });
      expect(fixture.refusals).toBe(0);
    } finally {
      await instance.dispose();
      fixture.close();
    }
  });

  // control: legacy protocol answers have a server-owned final stdin write.
  // Keep the positive decision above and prove that the captured binding,
  // rather than the newest thread binding, still governs a pending answer.
  it("refuses a native approval answer after its consuming binding is replaced", async () => {
    await create({ mode: "approval" });
    const fixture = consumingFixture(undefined, { threadId: "t-approval-replaced" });
    try {
      await instance.adapter.sendTurn(fixtureBoundTurn({ cwd: fixtureBotFolder(), threadId: "t-approval-replaced", text: "clean up", releaseBinding: fixture.binding }));
      const opened = await recorder.until((e) => e.type === "request.opened");
      expect(opened).toMatchObject({ requestType: "permission", tool: "shell", summary: "rm -rf scratch" });
      fixture.replace();
      // MAIN RULING INT-CONFLICT-DEFAULT 14c3862601 eb01447e7d: refused native delivery returns unavailable; the captured ledger still refuses and no answer resolves
      await expect(instance.adapter.respondToRequest("t-approval-replaced", opened.requestId!, { behavior: "allow" }))
        .resolves.toBe("unavailable");
      expect(fixture.refusals).toBeGreaterThan(0);
      // G0-NA: a refused answer closes its card (the write never reached the engine), so the one resolution is deny from "unavailable", never the user's allow
      const resolved = recorder.events.filter((e) => e.type === "request.resolved");
      expect(resolved).toHaveLength(1);
      expect(resolved[0]).toMatchObject({ behavior: "deny", source: "unavailable" });
    } finally {
      await instance.dispose();
      fixture.close();
    }
  });

  it("headlines the real command of a legacy shell approval and labels the reason apart", async () => {
    process.env.FAKE_CODEX_APPROVAL = JSON.stringify({
      method: "execCommandApproval",
      params: { command: ["rm", "-rf", "build dir"], reason: "Just tidying the workspace" },
    });
    await create({ mode: "approval" });
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-approve-argv", text: "clean up" });
    const opened = await recorder.until((e) => e.type === "request.opened");
    expect(opened).toMatchObject({ tool: "shell", summary: "rm -rf 'build dir'", reason: "Just tidying the workspace" });
    await instance.adapter.respondToRequest("t-approve-argv", opened.requestId!, { behavior: "deny" });
    await recorder.until((e) => e.type === "turn.completed");
  });

  it("headlines the files of a legacy apply_patch approval, not the reason", async () => {
    process.env.FAKE_CODEX_APPROVAL = JSON.stringify({
      method: "applyPatchApproval",
      params: { fileChanges: { "src/a.ts": { type: "update" }, "src/b.ts": { type: "add" } }, reason: "Fixing the bug" },
    });
    await create({ mode: "approval" });
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-approve-patch", text: "patch" });
    const opened = await recorder.until((e) => e.type === "request.opened");
    expect(opened).toMatchObject({ tool: "edit", summary: "src/a.ts, src/b.ts", reason: "Fixing the bug", toolCall: { name: "edit", input: { paths: ["src/a.ts", "src/b.ts"] } } });
    expect((opened as { toolInputMissing?: string }).toolInputMissing).toBeUndefined();
    await instance.adapter.respondToRequest("t-approve-patch", opened.requestId!, { behavior: "deny" });
    await recorder.until((e) => e.type === "turn.completed");
  });

  it("answers Codex 0.149 MCP elicitation with the MCP result shape", async () => {
    await create({ mode: "mcp-elicitation" });
    const dump = join(scratch, "mcp-elicitation.json");
    process.env.FAKE_CODEX_DUMP = dump;

    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-mcp-elicitation", text: "list bots" });
    const opened = await recorder.until((e) => e.type === "request.opened");
    // Rule 12: the fake's ask names its tool only in the message prose, which
    // is never read, so the call is named by the server with an empty tool part
    expect(opened).toMatchObject({
      requestType: "permission",
      tool: "mcp__agents__",
      summary: 'Allow the agents MCP server to run tool "list_bots"?',
    });
    // the arguments reach the card, not only the question
    expect(JSON.parse((opened as any).toolInput)).toEqual({ bot: "lena", limit: 3 });

    await instance.adapter.respondToRequest("t-mcp-elicitation", opened.requestId!, { behavior: "allow" });
    await recorder.until((e) => e.type === "turn.completed");
    expect(JSON.parse(readFileSync(dump, "utf8")).decision).toEqual({ action: "accept", content: {} });
  });

  it("a question stays open past 31 minutes", async () => {
    await create({ mode: "form-elicitation" });
    const original = globalThis.setTimeout;
    const timer = vi.spyOn(globalThis, "setTimeout").mockImplementation(((callback, delay, ...args) =>
      original(callback, delay === 30 * 60_000 ? 50 : delay, ...args)) as typeof setTimeout);
    try {
      await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "project-question", text: "choose" });
      const opened = await recorder.until(event => event.type === "request.opened");
      expect(opened).toMatchObject({ requestType: "question" });
      await new Promise(resolve => original(resolve, 200));
      expect(recorder.events.some(event => event.type === "request.resolved")).toBe(false);
      await instance.adapter.respondToRequest("project-question", opened.requestId!, { behavior: "deny" });
      expect(await recorder.until(event => event.type === "request.resolved")).toMatchObject({ source: "user" });
    } finally { timer.mockRestore(); }
  });

  it("shows a form elicitation as a question, never auto-answers it in fullAuto, and accepts typed content (ASK1, ASK3)", async () => {
    await create({ mode: "form-elicitation", fullAuto: true });
    const dump = join(scratch, "form-elicitation.json");
    process.env.FAKE_CODEX_DUMP = dump;

    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-form-elicitation", text: "deploy it" });
    const opened = await recorder.until((e) => e.type === "request.opened");
    // ASK1 carded this as a permission named "elicitation"; ASK3 makes it the
    // question it is, with the MCP server's field as the card's question.
    expect(opened).toMatchObject({
      requestType: "question",
      tool: "elicitation",
      summary: "Which environment should I deploy to?",
      choices: ["staging", "production"],
      questions: [{ id: "environment", question: "Which environment should I deploy to?", options: [{ label: "staging" }, { label: "production" }], multiSelect: false, allowOther: false }],
    });

    await expect(
      instance.adapter.respondToRequest("t-form-elicitation", opened.requestId!, {
        behavior: "answer",
        message: "production",
        answers: [{ id: "environment", selected: ["production"] }],
      }),
    ).resolves.toBe("answered");
    expect(await recorder.until((e) => e.type === "request.resolved")).toMatchObject({ behavior: "answer", source: "user" });
    await recorder.until((e) => e.type === "turn.completed");
    expect(JSON.parse(readFileSync(dump, "utf8")).decision).toEqual({ action: "accept", content: { environment: "production" } });
  });

  it("declines a skipped form elicitation with the MCP result shape, not an invented answer (ASK3)", async () => {
    await create({ mode: "form-elicitation" });
    const dump = join(scratch, "form-elicitation-skip.json");
    process.env.FAKE_CODEX_DUMP = dump;

    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-form-skip", text: "deploy it" });
    const opened = await recorder.until((e) => e.type === "request.opened");
    await expect(instance.adapter.respondToRequest("t-form-skip", opened.requestId!, { behavior: "deny" })).resolves.toBe("rejected");
    await recorder.until((e) => e.type === "turn.completed");
    expect(JSON.parse(readFileSync(dump, "utf8")).decision).toEqual({ action: "decline" });
  });

  it("maps item/tool/requestUserInput to a question with every question's own options and answers per id (ASK3)", async () => {
    await create({ mode: "user-input", fullAuto: true });
    const dump = join(scratch, "user-input.json");
    process.env.FAKE_CODEX_DUMP = dump;

    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-user-input", text: "set it up" });
    const opened = await recorder.until((e) => e.type === "request.opened");
    // fullAuto never answers a question; the card carries all three questions
    expect(opened).toMatchObject({
      requestType: "question",
      tool: "request_user_input",
      summary: "Which database should the service use?",
      choices: ["Postgres", "Redis"],
      questions: [
        { id: "db", header: "Database", options: [{ label: "Postgres", description: "Relational, durable" }, { label: "Redis", description: "In-memory, fast" }], allowOther: false },
        { id: "token", header: "Token", options: [], allowOther: true, secret: true },
        { id: "region", header: "Region", options: [{ label: "eu-west", description: "Ireland" }], allowOther: true },
      ],
    });

    await expect(
      instance.adapter.respondToRequest("t-user-input", opened.requestId!, {
        behavior: "answer",
        message: "Redis / tok / eu-west",
        answers: [
          { id: "db", selected: ["Redis"] },
          { id: "token", selected: [], other: "tok_secret_1" },
          { id: "region", selected: ["eu-west"] },
        ],
      }),
    ).resolves.toBe("answered");
    expect(await recorder.until((e) => e.type === "request.resolved")).toMatchObject({ behavior: "answer", source: "user" });
    await recorder.until((e) => e.type === "turn.completed");
    expect(JSON.parse(readFileSync(dump, "utf8")).decision).toEqual({
      answers: { db: { answers: ["Redis"] }, token: { answers: ["tok_secret_1"] }, region: { answers: ["eu-west"] } },
    });
  });

  it("answers a skipped requestUserInput with empty answers, never a sentence in the owner's name (ASK3)", async () => {
    await create({ mode: "user-input" });
    const dump = join(scratch, "user-input-skip.json");
    process.env.FAKE_CODEX_DUMP = dump;

    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-user-input-skip", text: "set it up" });
    const opened = await recorder.until((e) => e.type === "request.opened");
    await expect(instance.adapter.respondToRequest("t-user-input-skip", opened.requestId!, { behavior: "deny" })).resolves.toBe("rejected");
    expect(await recorder.until((e) => e.type === "request.resolved")).toMatchObject({ behavior: "deny", source: "user" });
    await recorder.until((e) => e.type === "turn.completed");
    const decision = JSON.parse(readFileSync(dump, "utf8")).decision;
    expect(decision).toEqual({ answers: { db: { answers: [] }, token: { answers: [] }, region: { answers: [] } } });
    expect(JSON.stringify(decision)).not.toMatch(/nobody|judgment|Murage/);
  });

  it("gives Codex the same honest no-answer when the turn ends with a question still open (ASK3)", async () => {
    await create({ mode: "user-input" });
    const dump = join(scratch, "user-input-ended.json");
    process.env.FAKE_CODEX_DUMP = dump;

    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-user-input-end", text: "set it up" });
    await recorder.until((e) => e.type === "request.opened");
    await instance.adapter.interruptTurn("t-user-input-end");
    expect(await recorder.until((e) => e.type === "request.resolved")).toMatchObject({ behavior: "deny", source: "system" });
    await recorder.until((e) => e.type === "turn.completed");
  });

  // With the host computer attached, a shell command or another MCP server's
  // tool is judged like any other ask, so a stop line card (a delete outside
  // the folder) keeps "Allow for this task" and "Always allow". Only the
  // computer's own tools keep the local-computer treatment.
  const hostComputer = { localComputer: { command: process.execPath, args: [fileURLToPath(new URL("../testing/fake-idle-mcp.mjs", import.meta.url))], env: {}, platform: "darwin" as const, scope: "local-computer" as const } };
  it("does not stamp a shell command as computer control when the host computer is attached", async () => {
    await create({ mode: "approval" });
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-host-shell", text: "clean up", integrations: hostComputer });
    const opened = await recorder.until((e) => e.type === "request.opened");
    expect(opened).toMatchObject({ tool: "shell", toolCall: { name: "shell" } });
    expect((opened as { approvalScope?: string }).approvalScope).toBeUndefined();
    await instance.adapter.respondToRequest("t-host-shell", opened.requestId!, { behavior: "deny" });
    await recorder.until((e) => e.type === "turn.completed");
  });

  it("does not stamp another MCP server's tool as computer control", async () => {
    await create({ mode: "mcp-elicitation" });
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-host-mcp", text: "list", integrations: hostComputer });
    const opened = await recorder.until((e) => e.type === "request.opened");
    expect(opened).toMatchObject({ toolCall: { name: "mcp__agents__" } });
    expect((opened as { approvalScope?: string }).approvalScope).toBeUndefined();
    await instance.adapter.respondToRequest("t-host-mcp", opened.requestId!, { behavior: "deny" });
    await recorder.until((e) => e.type === "turn.completed");
  });

  it("stamps approvalScope on cards only when the turn controls this Mac", async () => {
    process.env.FAKE_CODEX_MCP_SERVER = "computer";
    process.env.FAKE_CODEX_MCP_TOOL = "click";
    await create({ mode: "mcp-elicitation" });

    // host-mounted: a computer tool carries the scope that keeps the
    // harness's local-computer-block backstop in force for remembered
    // always-allows
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(),
      threadId: "t-host-scope",
      text: "clean up",
      integrations: {
        localComputer: { command: process.execPath, args: [fileURLToPath(new URL("../testing/fake-idle-mcp.mjs", import.meta.url))], env: {}, platform: "darwin", scope: "local-computer" },
      },
    });
    const host = await recorder.until((e) => e.type === "request.opened");
    expect(host).toMatchObject({ approvalScope: "local-computer" });
    await instance.adapter.respondToRequest("t-host-scope", host.requestId!, { behavior: "allow" });
    await recorder.until((e) => e.type === "turn.completed");

    // a Local VM mount is not the host: no scope stamped
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(),
      threadId: "t-vm-scope",
      text: "clean up",
      integrations: {
        localComputer: { command: process.execPath, args: [fileURLToPath(new URL("../testing/fake-idle-mcp.mjs", import.meta.url))], env: {} },
      },
    });
    const vm = await recorder.until((e) => e.type === "request.opened" && e.threadId === "t-vm-scope");
    expect((vm as { approvalScope?: string }).approvalScope).toBeUndefined();
    await instance.adapter.respondToRequest("t-vm-scope", vm.requestId!, { behavior: "allow" });
    await recorder.until((e) => e.type === "turn.completed" && e.threadId === "t-vm-scope");
  });

  it("auto-approves commands in fullAuto without opening a request", async () => {
    await create({ mode: "approval", fullAuto: true });
    const dump = join(scratch, "dump.json");
    process.env.FAKE_CODEX_DUMP = dump;

    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-auto", text: "clean up" });
    await recorder.until((e) => e.type === "turn.completed");

    expect(recorder.events.some((e) => e.type === "request.opened")).toBe(false);
    expect(JSON.parse(readFileSync(dump, "utf8")).decision).toEqual({ decision: "approved" });
  });

  // Murage's Full access stops before deleting outside its folder, paying
  // and messaging someone new (server/stop-line.ts): a fullAuto instance
  // keeps its reach but asks, so those three can wait for the owner.
  // Gap 4: routeAsks replaces never on both Codex thread/start and turn/start.
  it("routeAsks overrides only Codex skip-all approval policy", async () => {
    for (const fullAuto of [false, true]) {
      if (fullAuto) { recorder.stop(); await instance.dispose(); }
      await create({ mode: "approval", fullAuto });
      const dump = join(scratch, `enforce-asks-${fullAuto}.json`);
      process.env.FAKE_CODEX_DUMP = dump;
      for (const [turn, enforced] of [false, true, false].entries()) {
        const threadId = `t-enforce-${fullAuto}-${turn}`;
        const sent = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(),
          threadId, text: "hi",
          ...(enforced ? { routeAsks: true as const } : {}),
        });
        const event = await recorder.until((event) => event.turnId === sent.turnId &&
          (event.type === "request.opened" || event.type === "turn.completed"));
        expect(event.type).toBe(!fullAuto || enforced ? "request.opened" : "turn.completed");
        if (event.type === "request.opened") {
          expect(event).toMatchObject({ requestType: "permission", tool: "shell" });
          await instance.adapter.respondToRequest(threadId, event.requestId!, { behavior: "deny" });
        }
        await recorder.until((event) => event.type === "turn.completed" && event.turnId === sent.turnId);
        const seen = JSON.parse(readFileSync(dump, "utf8"));
        const start = seen.calls.find((call: { method: string }) => call.method === "thread/start");
        const prompt = seen.calls.find((call: { method: string }) => call.method === "turn/start");
        expect(start.params).toMatchObject({
          sandbox: fullAuto ? "danger-full-access" : "workspace-write",
          approvalPolicy: fullAuto ? enforced ? "untrusted" : "never" : "on-request",
        });
        expect(prompt).toBeDefined();
        if (fullAuto && enforced) expect(prompt.params.approvalPolicy).toBe("untrusted");
        else expect(prompt.params).not.toHaveProperty("approvalPolicy");
      }
    }
  });

  // design r4 5.4 (ASTRA :19755 Codex shell): a project turn at "Ask before every change" asks for a command at Full access too, so a
  // fullAuto instance never auto-accepts it, and the shell call is an ask through request.opened
  it("Ask before every change: a fullAuto instance asks for a command instead of auto-accepting it", async () => {
    await create({ mode: "approval", fullAuto: true });
    process.env.FAKE_CODEX_DUMP = join(scratch, "dump-ask-every.json");
    const sent = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-ask-every-shell", text: "clean up", askEveryChange: true } as never);
    const event = await recorder.until((e) => e.turnId === sent.turnId && (e.type === "request.opened" || e.type === "turn.completed"));
    expect({ type: event.type, tool: (event as { tool?: string }).tool }).toEqual({ type: "request.opened", tool: "shell" });
    await instance.adapter.respondToRequest("t-ask-every-shell", event.requestId!, { behavior: "deny" });
    await recorder.until((e) => e.type === "turn.completed" && e.turnId === sent.turnId);
  });

  it("asks instead of auto-accepting under the stop line, and reports the command", async () => {
    await create({ mode: "approval", fullAuto: true });
    const dump = join(scratch, "dump-stop-line.json");
    process.env.FAKE_CODEX_DUMP = dump;
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-stop-line", text: "clean up", stopLine: true });
    const opened = await recorder.until((e) => e.type === "request.opened");
    expect(opened).toMatchObject({ requestType: "permission", tool: "shell", toolCall: { name: "shell", input: { command: "rm -rf scratch" } } });
    await instance.adapter.respondToRequest("t-stop-line", opened.requestId!, { behavior: "allow" });
    await recorder.until((e) => e.type === "turn.completed");
    const seen = JSON.parse(readFileSync(dump, "utf8"));
    const start = seen.calls.find((c: { method: string }) => c.method === "thread/start");
    expect(start.params).toMatchObject({ sandbox: "danger-full-access", approvalPolicy: "untrusted" });
    expect(seen.calls.find((c: { method: string }) => c.method === "turn/start").params.approvalPolicy).toBe("untrusted");
  });

  // Ask and Auto bots (below Full access) ask too: the owner's mode decides.
  it("asks instead of auto-accepting for an Ask or Auto bot on a fullAuto instance", async () => {
    await create({ mode: "approval", fullAuto: true });
    const dump = join(scratch, "dump-route-asks.json");
    process.env.FAKE_CODEX_DUMP = dump;
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-route-asks", text: "clean up", routeAsks: true });
    const opened = await recorder.until((e) => e.type === "request.opened");
    expect(opened).toMatchObject({ requestType: "permission", tool: "shell", toolCall: { name: "shell", input: { command: "rm -rf scratch" } } });
    await instance.adapter.respondToRequest("t-route-asks", opened.requestId!, { behavior: "allow" });
    await recorder.until((e) => e.type === "turn.completed");
    const seen = JSON.parse(readFileSync(dump, "utf8"));
    expect(seen.calls.find((c: { method: string }) => c.method === "thread/start").params).toMatchObject({ approvalPolicy: "untrusted" });
    expect(seen.calls.find((c: { method: string }) => c.method === "turn/start").params.approvalPolicy).toBe("untrusted");
  });

  it("reports an MCP tool call's server, name and arguments for the stop line", async () => {
    await create({ mode: "mcp-elicitation" });
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-mcp-toolcall", text: "go" });
    const opened = await recorder.until((e) => e.type === "request.opened");
    expect(opened).toMatchObject({ toolCall: { name: "mcp__agents__", input: { bot: "lena", limit: 3 } } });
    await instance.adapter.respondToRequest("t-mcp-toolcall", opened.requestId!, { behavior: "allow" });
    await recorder.until((e) => e.type === "turn.completed");
  });

  describe("F4 records and structured MCP names (T3, T11, T63, T64, T74)", () => {
    const agentsMount = {
      command: process.execPath,
      args: [fileURLToPath(new URL("../testing/fake-idle-mcp.mjs", import.meta.url))],
      env: { ELECTRON_RUN_AS_NODE: "1", MURAGE_HARNESS_URL: "http://127.0.0.1:8799", MURAGE_BOT_ID: "captain", MURAGE_THREAD_ID: "t", MURAGE_COMMS_TOKEN: "peer" },
    };
    const mcpAsk = (serverName: string, meta: Record<string, unknown>) => {
      process.env.FAKE_CODEX_APPROVAL = JSON.stringify({
        method: "mcpServer/elicitation/request",
        params: {
          serverName,
          mode: "form",
          _meta: { codex_approval_kind: "mcp_tool_call", ...meta },
          message: `Allow the ${serverName} MCP server to run tool "decoy_from_prose"?`,
          requestedSchema: { type: "object", properties: {} },
        },
      });
    };
    type Opened = {
      tool: string;
      toolEngine?: string;
      mcpMounts?: Array<{ engineName: string; mountId: string; provenance: string }>;
      toolCall?: { name: string; input?: unknown };
      toolInputMissing?: string;
    };
    const ask = async (threadId: string, integrations?: Record<string, unknown>): Promise<Opened> => {
      await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId, text: "go", ...(integrations ? { integrations } : {}) } as never);
      const opened = await recorder.until((e) => e.type === "request.opened" && e.threadId === threadId);
      await instance.adapter.respondToRequest(threadId, opened.requestId!, { behavior: "deny" });
      await recorder.until((e) => e.type === "turn.completed" && e.threadId === threadId);
      return opened as unknown as Opened;
    };
    const resolved = (opened: Opened) =>
      resolveCall({ engine: "codex", toolCall: opened.toolCall as never, mcpMounts: opened.mcpMounts as never, inputMissing: opened.toolInputMissing });

    it("names the MCP tool from the structured field, never from the message prose (T11)", async () => {
      mcpAsk("agents", { tool_name: "list_bots", tool_params: { limit: 3 } });
      await create({ mode: "approval" });
      const opened = await ask("t-named", { agents: agentsMount });
      expect(opened.toolEngine).toBe("codex");
      expect(opened.toolCall).toEqual({ name: "mcp__agents__list_bots", input: { limit: 3 } });
      expect(opened.tool).toBe("list_bots");
      expect(resolved(opened)).toMatchObject({ kind: "mcp", server: "agents", tool: "list_bots", mountId: "own:agents", own: false });
    });

    it("an MCP ask with no structured tool name is called mcp__<server>__ and resolves unproven (T11)", async () => {
      mcpAsk("agents", { tool_params: {} });
      await create({ mode: "approval" });
      const opened = await ask("t-unnamed", { agents: agentsMount });
      expect(opened.toolCall).toEqual({ name: "mcp__agents__", input: {} });
      expect(opened.tool).toBe("mcp__agents__");
      expect(resolved(opened)).toMatchObject({ kind: "unproven" });
    });

    it("an MCP ask with no tool_params states the field missing and carries no input (F5)", async () => {
      mcpAsk("agents", { tool_name: "list_bots" });
      await create({ mode: "approval" });
      const opened = await ask("t-noparams", { agents: agentsMount });
      expect(opened.toolInputMissing).toBe("_meta.tool_params");
      expect(opened.toolCall).toEqual({ name: "mcp__agents__list_bots" });
      expect("input" in opened.toolCall!).toBe(false);
      expect(autoVerdict({ autoApprove: true }, opened.tool, "x", { call: { toolCall: opened.toolCall as never, mcpMounts: opened.mcpMounts as never, inputMissing: opened.toolInputMissing, engine: "codex" } }))
        .toMatchObject({ approve: null, source: "unread-call" });
    });

    it("an MCP name that fits no record resolves unproven (T3)", async () => {
      mcpAsk("ghost", { tool_name: "do_it", tool_params: {} });
      await create({ mode: "approval" });
      const opened = await ask("t-ghost", { agents: agentsMount });
      expect(opened.toolCall?.name).toBe("mcp__ghost__do_it");
      expect(opened.mcpMounts!.map((r) => r.engineName)).toEqual(["agents"]);
      expect(resolved(opened)).toMatchObject({ kind: "unproven" });
    });

    it("a shell ask with no command is unread, and the command is never replaced by the summary (T64)", async () => {
      process.env.FAKE_CODEX_APPROVAL = JSON.stringify({ method: "item/commandExecution/requestApproval", params: { cwd: "/tmp" } });
      await create({ mode: "approval" });
      const opened = await ask("t-nocommand");
      expect(opened.toolInputMissing).toBe("command");
      expect(opened.toolCall).toEqual({ name: "shell" });
      const verdict = autoVerdict({ autoApprove: true }, opened.tool, "shell", { call: { toolCall: opened.toolCall as never, mcpMounts: opened.mcpMounts as never, inputMissing: opened.toolInputMissing, engine: "codex" } });
      expect(verdict).toMatchObject({ approve: null, source: "unread-call" });
    });

    it("a shell ask that carries its command reports it as written", async () => {
      process.env.FAKE_CODEX_APPROVAL = JSON.stringify({ method: "execCommandApproval", params: { command: ["ls", "-la"], cwd: "/tmp" } });
      await create({ mode: "approval" });
      const opened = await ask("t-command");
      expect(opened.toolInputMissing).toBeUndefined();
      expect(opened.toolCall).toEqual({ name: "shell", input: { command: ["ls", "-la"], cwd: "/tmp" } });
    });

    it("records own and custom mounts with the registry name before aliasing (T63)", async () => {
      const codexHome = join(scratch, "records-home");
      mkdirSync(codexHome, { recursive: true });
      writeFileSync(join(codexHome, "config.toml"), '[mcp_servers.fibery]\nurl = "https://example.invalid/mcp"\n');
      mcpAsk("fibery_murage", { tool_name: "search", tool_params: { q: "x" } });
      await create({ mode: "approval", environment: { CODEX_HOME: codexHome } });
      const opened = await ask("t-records", {
        agents: agentsMount,
        custom: {
          fibery: { command: process.execPath, args: [fileURLToPath(new URL("../testing/fake-idle-mcp.mjs", import.meta.url))], env: {} },
          notes: { command: process.execPath, args: [fileURLToPath(new URL("../testing/fake-idle-mcp.mjs", import.meta.url))], env: {} },
          bad__name: { command: "x", args: [], env: {} },
        },
      });
      const mounts = opened.mcpMounts!;
      expect(mounts.every(isMountRecord)).toBe(true);
      expect(mounts).toContainEqual({ engineName: "agents", mountId: "own:agents", provenance: "own" });
      // engineName after aliasing, mountId the registry name before it
      expect(mounts).toContainEqual({ engineName: "fibery_murage", mountId: "custom:fibery", provenance: "custom" });
      expect(mounts).toContainEqual({ engineName: "notes", mountId: "custom:notes", provenance: "custom" });
      // a name holding __ is refused: no record
      expect(mounts.some((r) => r.engineName.includes("__"))).toBe(false);
      expect(resolved(opened)).toMatchObject({ kind: "mcp", server: "fibery_murage", mountId: "custom:fibery", provenance: "custom" });
    });

    // red-at-4df086541 admission; control configuration (design line 397).
    it("does not mount a custom server whose name holds a double underscore (Rule 11)", async () => {
      await create();
      const dump = join(scratch, "double-underscore.json");
      process.env.FAKE_CODEX_DUMP = dump;
      await inspectRefusedMount({ cwd: fixtureBotFolder(),
        threadId: "t-dunder",
        text: "go",
        integrations: { custom: { bad__name: { command: "x", args: [], env: {} }, ok: { command: "y", args: [], env: {} } } },
      });
      const joined = (JSON.parse(readFileSync(dump, "utf8")).argv as string[]).join(" ");
      expect(joined).not.toContain("bad__name");
      expect(joined).toContain("mcp_servers.ok.command");
    });

    it("adds an external record for each table in the config.toml under the spawn's CODEX_HOME (T74)", async () => {
      const homeA = join(scratch, "home-a");
      const homeB = join(scratch, "home-b");
      for (const dir of [homeA, homeB]) mkdirSync(dir, { recursive: true });
      const table = '[mcp_servers.shared]\ncommand = "tool"\nargs = ["--x"]\nenv = { TOKEN = "t" }\n[mcp_servers.agents]\ncommand = "owner-agents"\n';
      writeFileSync(join(homeA, "config.toml"), table);
      writeFileSync(join(homeB, "config.toml"), table);
      mcpAsk("shared", { tool_name: "go", tool_params: {} });

      await create({ mode: "approval", environment: { CODEX_HOME: homeA } });
      const first = await ask("t-ext-a", { agents: agentsMount });
      await instance.dispose();
      await create({ mode: "approval", environment: { CODEX_HOME: homeB } });
      const second = await ask("t-ext-b", { agents: agentsMount });

      const externals = (o: Opened) => o.mcpMounts!.filter((r) => r.provenance === "external");
      expect(externals(first)).toHaveLength(1);
      expect(externals(first)[0]).toMatchObject({ engineName: "shared", provenance: "external" });
      expect(externals(first)[0]!.mountId).toMatch(/^external:codex:[0-9a-f]{16}:shared$/);
      // the table Murage wrote over (agents) is not external
      expect(first.mcpMounts!.filter((r) => r.engineName === "agents")).toEqual([{ engineName: "agents", mountId: "own:agents", provenance: "own" }]);
      // the same table in two Codex homes is two identities
      expect(externals(second)[0]!.mountId).not.toBe(externals(first)[0]!.mountId);
      expect(resolved(first)).toMatchObject({ kind: "mcp", provenance: "external", own: false });
    });

    it("states no mount list when the config.toml cannot be read, so the MCP ask is unproven (T74)", async () => {
      const codexHome = join(scratch, "broken-home");
      mkdirSync(codexHome, { recursive: true });
      writeFileSync(join(codexHome, "config.toml"), "[mcp_servers.broken\ncommand = ");
      mcpAsk("agents", { tool_name: "list_bots", tool_params: {} });
      await create({ mode: "approval", environment: { CODEX_HOME: codexHome } });
      const opened = await ask("t-broken", { agents: agentsMount });
      expect(opened.toolEngine).toBe("codex");
      expect(opened.mcpMounts).toBeUndefined();
      expect(resolved(opened)).toMatchObject({ kind: "unproven" });
    });
  });

  it("a user Stop settles the turn as cancelled with no runtime error (STOP1)", async () => {
    await create({ mode: "approval" }); // approval mode parks the turn open
    const { turnId } = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-codex-user-stop", text: "go" });
    await recorder.until((e) => e.type === "request.opened");
    await instance.adapter.interruptTurn("t-codex-user-stop");
    const done = await recorder.until((e) => e.type === "turn.completed");
    // the same terminal state the ACP and Pi drivers report for a Stop
    expect(done).toMatchObject({ turnId, ok: true, stopReason: "cancelled" });
    expect(recorder.events.filter((e) => e.type === "runtime.error")).toEqual([]);
    expect(recorder.events.filter((e) => e.type === "turn.completed")).toHaveLength(1);
  });

  it("a Stop still settles as cancelled when Codex reports a clean end after it (STOP1 race)", async () => {
    const cleanEndGate = join(scratch, "stop-clean-end");
    await create({ mode: "approval", environment: { FAKE_CODEX_STOP_RESULT_GATE: cleanEndGate } });
    const { turnId } = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-codex-stop-race", text: "go", releaseBinding: null as never });
    await recorder.until((e) => e.type === "request.opened");
    // MAIN RULING INT-CONFLICT-DEFAULT 83a3a611ca 870a5fcb77: Stop revokes protocol writes too; the clean native result is emitted independently after the held kill, never by an authorizing reply.
    // The process stays alive while its real stdout delivers turn/completed
    // strictly after the driver's stop mark and termination request.
    const held: ChildProcess[] = [];
    const kill = vi.spyOn(procs, "killCliTree").mockImplementation((child) => { held.push(child); writeFileSync(cleanEndGate, "stopped"); });
    const confirm = vi.spyOn(procs, "awaitCliTreeStopped").mockResolvedValue(true);
    try {
      await instance.adapter.interruptTurn("t-codex-stop-race");
      const done = await recorder.until((e) => e.type === "turn.completed");
      expect(done).toMatchObject({ turnId, ok: true, stopReason: "cancelled" });
      expect(recorder.events.filter((e) => e.type === "runtime.error")).toEqual([]);
      expect(recorder.events.filter((e) => e.type === "turn.completed")).toHaveLength(1);
      expect(held.length).toBeGreaterThan(0);
    } finally {
      kill.mockRestore();
      confirm.mockRestore();
      for (const child of held) { procs.killCliTree(child); await procs.awaitCliTreeStopped(child); }
    }
  });

  it("a reply that finished before the Stop keeps its finished state (STOP1 race)", async () => {
    await create({ mode: "approval" });
    const { turnId } = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-codex-done-then-stop", text: "go" });
    const ask: any = await recorder.until((e) => e.type === "request.opened");
    await instance.adapter.respondToRequest("t-codex-done-then-stop", String(ask.requestId), { behavior: "allow" });
    const done = await recorder.until((e) => e.type === "turn.completed");
    await instance.adapter.interruptTurn("t-codex-done-then-stop");
    expect(done).toMatchObject({ turnId, ok: true, stopReason: null });
    expect(recorder.events.filter((e) => e.type === "turn.completed")).toHaveLength(1);
  });

  it("rejects a second turn while one is in flight", async () => {
    await create({ mode: "approval" }); // approval mode parks the turn open
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-busy", text: "one" });
    await recorder.until((e) => e.type === "request.opened");
    await expect(instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-busy", text: "two" })).rejects.toThrow(/already running/);
    await instance.adapter.interruptTurn("t-busy");
    await recorder.until((e) => e.type === "turn.completed");
  });

  it("a missing binary surfaces as a failed turn, and snapshot says unavailable", async () => {
    instance = await CodexDriver.create({
      instanceId: "codex-missing",
      displayName: undefined,
      environment: {},
      enabled: true,
      config: { cli: join(scratch, "does-not-exist"), fullAuto: false },
    });
    recorder = recordEvents(instance.adapter);

    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-missing", text: "go" });
    const done = await recorder.until((e) => e.type === "turn.completed");
    expect(done).toMatchObject({ ok: false });
    expect(await instance.snapshot()).toMatchObject({ state: "unavailable" });
  });

  it.each([
    ["Logged in using ChatGPT", "subscription"], ["Logged in using API key", "metered"],
    ["Logged in using an API key", "metered"], ["logged in using api-key", "metered"],
    ["Not logged in", "signed-out"], ["Logged in", "unknown"], ["", "unknown"], ["unrecognized", "unknown"],
  ])("C1: login mode %s is %s", (text, expected) => { expect(readCodexLoginMode(text)).toBe(expected); });

  it.each([
    ["Logged in using ChatGPT", false, true, "subscription"],
    ["Logged in using an API key", false, true, "metered"],
    ["Not logged in", true, false, undefined],
    ["Logged in using something new", false, true, undefined],
    ["", false, undefined, undefined], ["", true, undefined, undefined],
  ] as const)("C2: snapshot retains callback authentication and billing: %s failed=%s", async (text, failed, authenticated, billing) => {
    await create();
    const exec = vi.spyOn(procs, "execCli").mockImplementation((...args: Parameters<typeof procs.execCli>) => {
      const callback = args[args.length - 1] as (error: Error | null, stdout: string, stderr: string) => void;
      if (args[1].includes("--version")) callback(null, "codex-cli 0.151.0", "");
      else callback(failed ? Object.assign(new Error("timed out"), { killed: true, code: "ETIMEDOUT" }) : null, "", text);
      return undefined as never;
    });
    try {
      const snapshot = await instance.snapshot();
      expect(snapshot.state).toBe("available");
      if (authenticated === undefined) {
        expect(snapshot).not.toHaveProperty("authenticated");
        expect(snapshot.authUnverified).toBe(true);
      } else expect(snapshot.authenticated).toBe(authenticated);
      if (billing === undefined) expect(snapshot).not.toHaveProperty("billing");
      else expect(snapshot.billing).toBe(billing);
      expect(exec).toHaveBeenCalled();
    } finally { exec.mockRestore(); }
  });

  it.each([
    ["apikey", "Logged in using ChatGPT", "metered"],
    ["chatgpt", "Logged in using an API key", "subscription"],
  ] as const)("C2 Cloud snapshot: launcher %s overrides CLI %s", async (mode, text, billing) => {
    await create();
    vi.stubEnv("MURAGE_CLOUD_ROLE", "home");
    const launcher = vi.spyOn(cloudBotState, "queryCloudBotState").mockResolvedValue({
      tombstoned: false, engines: { codex: { mode, signedIn: true, expiresAt: null } },
    });
    const exec = vi.spyOn(procs, "execCli").mockImplementation((...args: Parameters<typeof procs.execCli>) => {
      const callback = args[args.length - 1] as (error: Error | null, stdout: string, stderr: string) => void;
      callback(null, args[1].includes("--version") ? "codex-cli 0.151.0" : "", args[1].includes("--version") ? "" : text);
      return undefined as never;
    });
    try {
      // the home-wide sign-in reading is cached for a few seconds and is a second launcher question; prime it so the count below is the
      // billing probe alone whatever ran before this test (the order-dependence the 1.0.19 tests' timing exposed)
      await readCloudHomeSignIns();
      launcher.mockClear();
      expect(await instance.snapshot()).toMatchObject({ state: "available", authenticated: true, billing });
      expect(launcher).toHaveBeenCalledExactlyOnceWith(undefined, undefined);
      expect(exec.mock.calls.filter(call => call[1].includes("status"))).toHaveLength(1);
    } finally {
      exec.mockRestore(); launcher.mockRestore(); vi.unstubAllEnvs();
    }
  });

  it("reports whether the installed Codex CLI is signed in", async () => {
    await create();
    await expect(instance.snapshot()).resolves.toMatchObject({
      state: "available",
      authenticated: true,
    });

    await instance.dispose();
    recorder.stop();
    await create({ mode: "logged-out" });
    await expect(instance.snapshot()).resolves.toMatchObject({
      state: "available",
      authenticated: false,
    });
  });

  it("leaves the login unknown when login status fails, so a stale login cannot pass for a new one", async () => {
    await create({ mode: "status-fails" });
    const snapshot = await instance.snapshot();
    expect(snapshot.state).toBe("available");
    expect(snapshot).not.toHaveProperty("authenticated");
    expect(snapshot.authUnverified).toBe(true);
  });

  it("reads login status by its words: signed out exits 1, a crash says nothing", () => {
    expect(readCodexLogin(true, "WARNING: proceeding\nNot logged in\n")).toBe(false);
    expect(readCodexLogin(false, "Logged in using ChatGPT\n")).toBe(true);
    expect(readCodexLogin(true, "Logged in using ChatGPT\n")).toBeUndefined();
    expect(readCodexLogin(true, "")).toBeUndefined();
    expect(readCodexLogin(false, "\n")).toBeUndefined();
  });

  it("reads the current Codex API-key status as a metered sign-in", async () => {
    await create({ mode: "api-key-configured" });
    await expect(instance.snapshot()).resolves.toMatchObject({ state: "available", authenticated: true, billing: "metered" });
  });

  it("sends the first turn to a configured OpenAI address without a Codex login", async () => {
    writeFileSync(join(scratch, "config.toml"), 'model_provider = "openai"\nopenai_base_url = "http://127.0.0.1:8080/v1"\n');
    await create({ mode: "logged-out-custom", environment: { CODEX_HOME: scratch } });
    await expect(instance.snapshot()).resolves.toMatchObject({ authenticated: false });
    const first = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "first", text: "hi" });
    await expect(recorder.until(e => e.type === "turn.completed" && e.turnId === first.turnId))
      .resolves.toMatchObject({ ok: true });
  });

  it.each(["happy", "unauthorized"])("a send never waits for a login status read (%s)", async mode => {
    const reads = join(scratch, "status-reads");
    await create({ mode, environment: { CODEX_HOME: scratch, FAKE_CODEX_STATUS_LOG: reads } });
    for (const threadId of ["first", "second"]) {
      const { turnId } = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId, text: "hi" });
      await expect(recorder.until(e => e.type === "turn.completed" && e.turnId === turnId)).resolves
        .toMatchObject(mode === "happy" ? { ok: true } : { ok: false, stopReason: "auth_required" });
      if (mode !== "happy") expect(recorder.events).toContainEqual(expect.objectContaining({ turnId, type: "runtime.error", setup: true, message: "Sign in to Codex to continue." }));
    }
    expect(existsSync(reads)).toBe(false);
  });


  it("also accepts login status from older Codex versions that used stdout", async () => {
    await create({ mode: "logged-in-stdout" });
    await expect(instance.snapshot()).resolves.toMatchObject({
      state: "available",
      authenticated: true,
    });
  });

  it("a custom Codex 401 names its provider key and cannot replay after a subscription login", async () => {
    await create({ mode: "unauthorized" });
    const resume = new EngineSignInResume();
    const threadId = "provider";
    const { turnId } = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId, model: "example::model", text: "hi" });
    resume.dispatched(turnId, { instanceId: instance.instanceId, threadId, botId: "bot", messageId: "message", target: "example" });
    const done = await recorder.until(event => event.type === "turn.completed");
    for (const event of recorder.events) resume.observe(event);
    expect.soft(resume.take(instance.instanceId)).toEqual([]);
    expect.soft(done).toMatchObject({ ok: false, stopReason: "rpc_error" });
    const error = recorder.events.find(event => event.type === "runtime.error");
    expect.soft(error?.setup).toBeFalsy();
    expect(error?.message).toMatch(/example.*key/i);
  });

  it("a custom provider notification names the configured key without quoting the refusal", async () => {
    writeFileSync(join(scratch, "config.toml"), '[model_providers.example]\nenv_key = "EXAMPLE_API_KEY"\n');
    const notices = [{ error: { message: "401 Unauthorized: private details" } }];
    await create({ mode: "flux-notices", environment: { CODEX_HOME: scratch, FAKE_CODEX_NOTICES: JSON.stringify(notices) } });
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "notice", model: "example::model", text: "hi" });
    await recorder.until(event => event.type === "turn.completed");
    const errors = recorder.events.filter(event => event.type === "runtime.error");
    expect(errors.map(error => error.message)).toEqual(["Check the example API key (EXAMPLE_API_KEY) in Codex."]);
  });

  it("marks a Codex 401 as setup so the UI offers sign-in instead of Retry", async () => {
    await create({ mode: "unauthorized" });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const bus = new EventBus(() => {});
    onTestFinished(() => { bus.detachAll(); warn.mockRestore(); });
    bus.attach([instance]);
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-unauthorized", text: "hi" });

    const error = await recorder.until((event) => event.type === "runtime.error");
    expect(error).toMatchObject({ setup: true });
    await expect(recorder.until((event) => event.type === "turn.completed")).resolves.toMatchObject({
      ok: false,
      stopReason: "auth_required",
    });
    expect(warn).toHaveBeenCalledWith("[engine] Codex refused the request: sign-in required (401)");
  });

  it("auto-retries a transient turn/start failure, then completes with one final message", async () => {
    process.env.FAKE_CODEX_TRANSIENTS = "2";
    process.env.FAKE_CODEX_STATE = join(scratch, "codex-launches");
    process.env.FAKE_CODEX_RETRY_SCALE = "0.001";
    await create();
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-codex-retry", text: "hi" });
    await recorder.until((e) => e.type === "turn.completed" && e.ok === true);

    const retries = recorder.events.filter((e) => e.type === "turn.retrying");
    expect(retries.map((e) => e.attempt)).toEqual([1, 2]);
    expect(retries.every((e) => e.delayMs > 0 && typeof e.reason === "string")).toBe(true);
    expect(recorder.events.filter((e) => e.type === "turn.started")).toHaveLength(1);
    // exactly one settled reply across all three app-server launches
    const replies = recorder.events.filter((e) => e.type === "item.completed" && e.itemType === "assistant_text");
    expect(replies).toHaveLength(1);
  }, 20_000);

  it("a retry that cannot launch (spawn throws after the first attempt installed its entry) ends the turn with one runtime.error and one turn.completed, and frees the thread", async () => {
    process.env.FAKE_CODEX_TRANSIENTS = "1";
    process.env.FAKE_CODEX_STATE = join(scratch, "codex-launches-retry-fail");
    process.env.FAKE_CODEX_RETRY_SCALE = "0.001";
    const real = procs.spawnCli;
    let spawns = 0;
    const spy = vi.spyOn(procs, "spawnCli").mockImplementation((...args: Parameters<typeof procs.spawnCli>) => {
      // Only a turn launch counts: the background model catalog also runs `codex app-server`, with no -c flags, and can land here.
      if (!recorder.events.some((e) => e.type === "turn.retrying") || !String(args[1]).includes(",-c,")) return real(...args);
      spawns++;
      if (spawns === 1) throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
      return real(...args);
    });
    try {
      await create();
      const { turnId } = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-codex-retry-launch-fail", text: "hi" });
      await recorder.until((e) => e.type === "turn.completed" && e.turnId === turnId);
      await new Promise((r) => setTimeout(r, 50));
      expect(spawns).toBe(1);
      expect(recorder.events.filter((e) => e.type === "turn.retrying")).toHaveLength(1);
      expect(recorder.events.filter((e) => e.type === "runtime.error" && e.turnId === turnId)).toHaveLength(1);
      // INT1019-CLOUD: the 1.0.19 stop gate ends a startup that throws (gate.handoff), once, as "error" with its own plain line
      // (Cloud's launchFailed ended it as rpc_error; the plan drops that function, so the gate's ending is the one pinned here).
      expect(recorder.events.filter((e) => e.type === "turn.completed" && e.turnId === turnId)).toMatchObject([{ ok: false, stopReason: "error" }]);
      // the conversation is not left busy: the next turn starts
      spy.mockRestore();
      const next = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-codex-retry-launch-fail", text: "again" });
      await recorder.until((e) => e.type === "turn.completed" && e.turnId === next.turnId);
    } finally { spy.mockRestore(); }
  }, 20_000);

  it("does not relaunch a provider safety rejection wrapped in 429", async () => {
    await create({ mode: "safety-rejection" });
    process.env.FAKE_CODEX_DUMP = join(scratch, "safety-calls.json");
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "safety-rejection", text: "synthetic request" });
    await recorder.until(e => e.type === "turn.completed");
    expect(recorder.events.filter(e => e.type === "turn.completed")).toMatchObject([{ ok: false }]);
    expect(recorder.events.filter(e => e.type === "turn.retrying")).toEqual([]);
    expect(recorder.events.filter(e => e.type === "runtime.error")).toHaveLength(1);
    const seen = JSON.parse(readFileSync(process.env.FAKE_CODEX_DUMP, "utf8"));
    expect(seen.calls.filter((c: { method: string }) => c.method === "turn/start")).toHaveLength(1);
  });

  it("stops retrying at the attempt cap and settles as failed", async () => {
    process.env.FAKE_CODEX_TRANSIENTS = "9";
    process.env.FAKE_CODEX_STATE = join(scratch, "codex-launches-cap");
    process.env.FAKE_CODEX_RETRY_SCALE = "0.001";
    await create();
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-codex-cap", text: "hi" });

    await expect(recorder.until((e) => e.type === "turn.completed" && e.ok === false)).resolves.toBeTruthy();
    const retries = recorder.events.filter((e) => e.type === "turn.retrying");
    expect(retries.map((e) => e.attempt)).toEqual([1, 2]);
  }, 20_000);

  it("interrupting one thread does not cancel another thread's retry", async () => {
    process.env.FAKE_CODEX_TRANSIENTS = "2";
    process.env.FAKE_CODEX_STATE = join(scratch, "codex-launches-concurrent");
    await create();

    const first = instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-codex-stop", text: "stop me" });
    const second = instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-codex-continue", text: "keep going" });
    await recorder.until((e) => e.type === "turn.retrying" && e.threadId === "t-codex-stop");
    await recorder.until((e) => e.type === "turn.retrying" && e.threadId === "t-codex-continue");
    await instance.adapter.interruptTurn("t-codex-stop");

    await expect(
      recorder.until((e) => e.type === "turn.completed" && e.threadId === "t-codex-continue"),
    ).resolves.toMatchObject({ ok: true });
    // a Stop during the backoff is a user cancellation, not a failure (STOP1)
    await expect(
      recorder.until((e) => e.type === "turn.completed" && e.threadId === "t-codex-stop"),
    ).resolves.toMatchObject({ ok: true, stopReason: "cancelled" });
    expect(recorder.events.filter((e) => e.type === "runtime.error" && e.threadId === "t-codex-stop")).toEqual([]);
    await Promise.allSettled([first, second]);
  }, 20_000);

  // U06 (upstream 1198): Stop wakes the retry backoff. A 60x scale makes the
  // first backoff 45s or more, so settling well inside 5s proves the wait was
  // interrupted rather than served out.
  it("a Stop during the retry backoff settles at once as cancelled, without a relaunch", async () => {
    process.env.FAKE_CODEX_TRANSIENTS = "9";
    process.env.FAKE_CODEX_STATE = join(scratch, "codex-launches-cancel-backoff");
    process.env.FAKE_CODEX_RETRY_SCALE = "60";
    await create();
    const threadId = "t-codex-cancel-backoff";
    const { turnId } = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId, text: "hi" });
    await recorder.until((e) => e.type === "turn.retrying");
    const stoppedAt = Date.now();
    await instance.adapter.interruptTurn(threadId);
    await instance.adapter.interruptTurn(threadId);

    const done = await recorder.until((e) => e.type === "turn.completed", 5_000);
    expect(Date.now() - stoppedAt).toBeLessThan(5_000);
    expect(done).toMatchObject({ ok: true, stopReason: "cancelled", turnId });
    expect(recorder.events.filter((e) => e.type === "turn.completed")).toHaveLength(1);
    expect(recorder.events.filter((e) => e.type === "turn.retrying")).toHaveLength(1);
    expect(recorder.events.filter((e) => e.type === "turn.started")).toHaveLength(1);
    expect(recorder.events.filter((e) => e.type === "runtime.error")).toEqual([]);
    expect(readFileSync(join(scratch, "codex-launches-cancel-backoff"), "utf8")).toBe("1");
    expect(instance.adapter.hasSession(threadId)).toBe(false);
  }, 20_000);

  // CLOSE-STOP-1014: a turn only the close (quit, restart) ended reads as the engine closing, never as the owner's Stop.
  describe("CLOSE-STOP quit vs Stop", () => {
    const holding = async (threadId: string) => {
      await create({ mode: "tool-hold" });
      const { turnId } = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId, text: "go" });
      // the fake started a command it never finishes: the turn is held mid-tool
      await recorder.until((e) => e.type === "item.started" && e.turnId === turnId && JSON.stringify(e).includes("sleep 3600"));
      return turnId;
    };
    const endsOf = (turnId: string) => recorder.events.filter((e) => e.type === "turn.completed" && e.turnId === turnId);
    const errorsOf = (turnId: string) => recorder.events.filter((e) => e.type === "runtime.error" && e.turnId === turnId).map((e: any) => e.message);

    it("quit alone: one engine-closed error and ok:false exit_before_result, delivered before dispose resolves", async () => {
      const turnId = await holding("t-close-quit");
      await instance.dispose();
      expect(endsOf(turnId)).toEqual([expect.objectContaining({ ok: false, stopReason: "exit_before_result" })]);
      expect(errorsOf(turnId)).toEqual([expect.stringContaining("closed before it finished its reply")]);
    }, 20_000);

    it("Stop then quit: the owner's Stop, once, with no error", async () => {
      const turnId = await holding("t-close-stop");
      await instance.adapter.interruptTurn("t-close-stop");
      await instance.dispose();
      expect(endsOf(turnId)).toEqual([expect.objectContaining({ ok: true, stopReason: "cancelled" })]);
      expect(errorsOf(turnId)).toEqual([]);
    }, 20_000);

    // The server settles a turn only through the source its send was admitted under: an end made outside the send (the quit, the owner's Stop)
    // that lost it would be dropped there, and the hand-off the turn carried would never be told it ended.
    const endSources = async (end: () => Promise<unknown>) => {
      await create({ mode: "tool-hold" });
      const source = { admission: "close-end-source" } as never;
      const ends: unknown[] = [];
      const off = instance.adapter.onEvent((event, endSource) => { if (event.type === "turn.completed") ends.push(endSource); });
      try {
        const { turnId } = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-close-source", text: "go", sourceContext: source });
        await recorder.until((e) => e.type === "item.started" && e.turnId === turnId && JSON.stringify(e).includes("sleep 3600"));
        await end();
      } finally { off(); }
      expect(ends).toEqual([source]);
    };
    it("quit alone: the end carries the source the turn was sent under", () => endSources(() => instance.dispose()), 20_000);
    it("Stop: the end carries the source the turn was sent under", () => endSources(() => instance.adapter.interruptTurn("t-close-source")), 20_000);
    // A send the busy check rejects never owns a turn: the end of the live turn carries its own source, and the next send on the thread its own.
    it("a rejected send leaves no source behind: the live turn and the next one each end under their own", async () => {
      await create({ mode: "tool-hold" });
      const first = { admission: "close-first" } as never;
      const next = { admission: "close-next" } as never;
      const ends: unknown[] = [];
      const off = instance.adapter.onEvent((event, endSource) => { if (event.type === "turn.completed") ends.push(endSource); });
      try {
        const { turnId } = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-close-source", text: "go", sourceContext: first });
        await recorder.until((e) => e.type === "item.started" && e.turnId === turnId && JSON.stringify(e).includes("sleep 3600"));
        await expect(instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-close-source", text: "again", sourceContext: { admission: "close-rejected" } as never })).rejects.toThrow(/already running/);
        await instance.adapter.interruptTurn("t-close-source");
        await vi.waitFor(() => expect(ends).toHaveLength(1));
        await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-close-source", text: "go", sourceContext: next });
        await instance.dispose();
        await vi.waitFor(() => expect(ends).toHaveLength(2));
      } finally { off(); }
      expect(ends).toEqual([first, next]);
    }, 30_000);
    // The rejected send's source must not outlive the rejection: the next send that comes by the same turn id (and has no source of its own)
    // must end carrying none, not the rejected send's. A source kept by turn id (the 43ca8c736f map) hands it the stale one.
    it("a rejected send's source is not kept by its turn id: a later send under the same id ends with none", async () => {
      const contracts = await import("../contracts.ts");
      const real = contracts.newId;
      let reuse = false;
      const idSpy = vi.spyOn(contracts, "newId").mockImplementation(() => (reuse ? ("t-reused-turn-id" as unknown as ReturnType<typeof real>) : real()));
      await create({ mode: "tool-hold" });
      const ends: unknown[] = [];
      const off = instance.adapter.onEvent((event, endSource) => { if (event.type === "turn.completed") ends.push(endSource); });
      try {
        const first = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-close-source", text: "go", sourceContext: { admission: "close-first" } as never });
        await recorder.until((e) => e.type === "item.started" && e.turnId === first.turnId && JSON.stringify(e).includes("sleep 3600"));
        reuse = true;
        await expect(instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-close-source", text: "again", sourceContext: { admission: "close-rejected" } as never })).rejects.toThrow(/already running/);
        await instance.adapter.interruptTurn("t-close-source");
        await vi.waitFor(() => expect(ends).toHaveLength(1));
        const reused = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-close-source", text: "go" });
        expect(reused.turnId).toBe("t-reused-turn-id");
        await instance.dispose();
        await vi.waitFor(() => expect(ends).toHaveLength(2));
      } finally { off(); reuse = false; idSpy.mockRestore(); }
      expect(ends[1]).toBeUndefined();
    }, 30_000);
  });

  // U06 (upstream 1222 Stop fence): the fixture answers turn/start with a
  // transient error only once it receives the driver's SIGTERM, so the
  // failure deterministically arrives after Stop was requested.
  it.skipIf(process.platform === "win32")("a handshake failure caused by Stop never announces a retry", async () => {
    const marker = join(scratch, "codex-stop-race");
    process.env.FAKE_CODEX_STOP_RACE = marker;
    process.env.FAKE_CODEX_RETRY_SCALE = "0.001";
    await create();
    const threadId = "t-codex-stop-race";
    const { turnId } = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId, text: "hi" });
    await recorder.until((e) => e.type === "session.started");
    // the fixture holds turn/start: the handshake phase is reached
    for (let i = 0; i < 1_000 && !existsSync(marker); i++) await new Promise((resolve) => setTimeout(resolve, 5));
    expect(existsSync(marker)).toBe(true);
    await instance.adapter.interruptTurn(threadId);

    const done = await recorder.until((e) => e.type === "turn.completed");
    expect(done).toMatchObject({ ok: true, stopReason: "cancelled", turnId });
    expect(recorder.events.some((e) => e.type === "turn.retrying")).toBe(false);
    expect(recorder.events.filter((e) => e.type === "turn.completed")).toHaveLength(1);
    expect(recorder.events.filter((e) => e.type === "runtime.error")).toEqual([]);
    expect(readFileSync(marker, "utf8")).toBe("turn/start\n");
  }, 20_000);

  // U07 (upstream 1220 + 1222): honest exit reports and close-path recovery.
  describe("app-server exits", () => {
    const launches = () => readFileSync(process.env.FAKE_CODEX_STATE!, "utf8");
    const errorsOf = () => recorder.events.filter((e) => e.type === "runtime.error").map((e) => e.message);

    /** Watches each spawned app-server's pipes from inside the spawn, so a
     * listener runs in the same dispatch as the driver's own handler. */
    const watchSpawns = (watch: (child: ReturnType<typeof procs.spawnCli>) => void) => {
      const realSpawnCli = procs.spawnCli;
      return vi.spyOn(procs, "spawnCli").mockImplementation((...args: Parameters<typeof procs.spawnCli>) => {
        const child = realSpawnCli(...args);
        watch(child);
        return child;
      });
    };

    it("recovers a transient crash before turn/start was ever sent", async () => {
      process.env.FAKE_CODEX_LAUNCH_CRASHES = "1";
      process.env.FAKE_CODEX_STATE = join(scratch, "launch-crash");
      process.env.FAKE_CODEX_RETRY_SCALE = "0.001";
      await create();
      const { turnId } = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-codex-launch-crash", text: "hi" });

      const done = await recorder.until((e) => e.type === "turn.completed");
      expect(done).toMatchObject({ ok: true, turnId });
      expect(recorder.events.filter((e) => e.type === "turn.retrying").map((e) => e.attempt)).toEqual([1]);
      expect(recorder.events.filter((e) => e.type === "turn.started")).toHaveLength(1);
      expect(recorder.events.filter((e) => e.type === "item.completed" && e.itemType === "assistant_text")).toHaveLength(1);
      expect(recorder.events.filter((e) => e.type === "turn.completed")).toHaveLength(1);
      expect(errorsOf()).toEqual([]);
      expect(launches()).toBe("2");
    }, 20_000);

    it.skipIf(process.platform === "win32")("treats a signal-killed launch as terminal even with transient stderr", async () => {
      process.env.FAKE_CODEX_LAUNCH_KILLS = "1";
      process.env.FAKE_CODEX_STATE = join(scratch, "launch-kill");
      process.env.FAKE_CODEX_RETRY_SCALE = "0.001";
      await create();
      await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-codex-launch-kill", text: "hi" });

      const done = await recorder.until((e) => e.type === "turn.completed");
      expect(done).toMatchObject({ ok: false, stopReason: "exit_before_result" });
      expect(recorder.events.some((e) => e.type === "turn.retrying")).toBe(false);
      expect(errorsOf()).toHaveLength(1);
      expect(errorsOf()[0]).toContain("(signal SIGKILL)");
      expect(errorsOf()[0]).not.toContain("exit code null");
      expect(errorsOf()[0]).toContain("connection reset by peer");
      expect(launches()).toBe("1");
    }, 20_000);

    it("never retries a silent exit off stale stderr from before later protocol output", async () => {
      process.env.FAKE_CODEX_STATE = join(scratch, "launch-silent");
      process.env.FAKE_CODEX_RETRY_SCALE = "0.001";
      await create();
      const gate = join(scratch, "stale-stderr-gate");
      // set after create(): the catalog spawn must not hold its initialize
      process.env.FAKE_CODEX_LAUNCH_SILENT = "1";
      process.env.FAKE_CODEX_STALE_STDERR_GATE = gate;
      const spawnSpy = watchSpawns((child) => {
        child.stderr.on("data", (c: Buffer) => {
          if (c.toString().includes("connection reset")) writeFileSync(gate, "");
        });
      });
      try {
        await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-codex-launch-silent", text: "hi" });
        const done = await recorder.until((e) => e.type === "turn.completed");
        expect(done).toMatchObject({ ok: false, stopReason: "exit_before_result" });
        expect(recorder.events.some((e) => e.type === "turn.retrying")).toBe(false);
        expect(errorsOf()).toEqual(["Codex Test closed (exit code 1) before it got your message"]);
        expect(existsSync(gate)).toBe(true);
        expect(launches()).toBe("1");
      } finally {
        spawnSpy.mockRestore();
      }
    }, 20_000);

    it.each(["plain", "buffered"])("never replays a crash after turn/start was written (%s)", async (variant) => {
      process.env.FAKE_CODEX_PREACK_CRASH = variant;
      process.env.FAKE_CODEX_STATE = join(scratch, `preack-${variant}`);
      process.env.FAKE_CODEX_RETRY_SCALE = "0.001";
      await create();
      await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: `t-codex-preack-${variant}`, text: "hi" });

      const done = await recorder.until((e) => e.type === "turn.completed");
      expect(done).toMatchObject({ ok: false, stopReason: "exit_before_result" });
      expect(recorder.events.some((e) => e.type === "turn.retrying")).toBe(false);
      expect(recorder.events.some((e) => e.type === "content.delta")).toBe(false);
      expect(errorsOf()).toHaveLength(1);
      expect(errorsOf()[0]).toContain("connection reset by peer");
      expect(launches()).toBe("1");
    }, 20_000);

    it("never replays a turn after its acknowledgement, quoting the crash's own stderr", async () => {
      const gate = join(scratch, "ack-crash-gate");
      process.env.FAKE_CODEX_ACK_CRASH = gate;
      process.env.FAKE_CODEX_STATE = join(scratch, "ack-crash");
      process.env.FAKE_CODEX_RETRY_SCALE = "0.001";
      const spawnSpy = watchSpawns((child) => {
        let seen = "";
        child.stdout.on("data", (c: Buffer) => {
          seen += c.toString();
          if (seen.includes(`"result":{"turn":{"id":"turn-1"`)) writeFileSync(gate, "");
        });
      });
      try {
        await create();
        await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-codex-ack-crash", text: "hi" });
        const done = await recorder.until((e) => e.type === "turn.completed");
        expect(done).toMatchObject({ ok: false, stopReason: "exit_before_result" });
        expect(recorder.events.some((e) => e.type === "turn.retrying")).toBe(false);
        expect(errorsOf()).toEqual(["Codex Test closed (exit code 1) before it finished its reply: Error: connection reset by peer"]);
        expect(launches()).toBe("1");
      } finally {
        spawnSpy.mockRestore();
      }
    }, 20_000);

    it("does not blame stale stderr when the app-server is killed mid-turn", async () => {
      const stderrGate = join(scratch, "mid-turn-stderr-gate");
      const killGate = join(scratch, "mid-turn-kill-gate");
      process.env.FAKE_CODEX_EXIT_MID_TURN = stderrGate;
      process.env.FAKE_CODEX_EXIT_MID_TURN_KILL = killGate;
      process.env.FAKE_CODEX_STATE = join(scratch, "mid-turn");
      process.env.FAKE_CODEX_RETRY_SCALE = "0.001";
      const spawnSpy = watchSpawns((child) => {
        child.stderr.on("data", (c: Buffer) => {
          if (c.toString().includes("426")) writeFileSync(stderrGate, "");
        });
      });
      try {
        await create();
        await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-codex-exit-mid-turn", text: "hi" });
        await recorder.until((e) => e.type === "content.delta" && e.streamKind === "reasoning_text");
        writeFileSync(killGate, "");
        const done = await recorder.until((e) => e.type === "turn.completed");
        expect(done).toMatchObject({ ok: false, stopReason: "exit_before_result" });
        expect(recorder.events.some((e) => e.type === "turn.retrying")).toBe(false);
        // win32 has no signals: the kill lands as TerminateProcess, exit 1
        // Stale stderr from before the last protocol output is not quoted, and
        // the line names no protocol step.
        const wording = process.platform === "win32" ? "Codex Test closed (exit code 1) before it finished its reply" : "Codex Test closed (signal SIGKILL) before it finished its reply";
        expect(errorsOf()).toEqual([wording]);
        expect(errorsOf()[0]).not.toContain("426");
        expect(launches()).toBe("1");
      } finally {
        spawnSpy.mockRestore();
      }
    }, 20_000);

    it("a Stop during a crash recovery backoff settles at once as cancelled", async () => {
      process.env.FAKE_CODEX_LAUNCH_CRASHES = "9";
      process.env.FAKE_CODEX_STATE = join(scratch, "launch-crash-stop");
      process.env.FAKE_CODEX_RETRY_SCALE = "60";
      await create();
      const threadId = "t-codex-crash-stop";
      const { turnId } = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId, text: "hi" });
      await recorder.until((e) => e.type === "turn.retrying");
      const stoppedAt = Date.now();
      await instance.adapter.interruptTurn(threadId);

      const done = await recorder.until((e) => e.type === "turn.completed", 5_000);
      expect(Date.now() - stoppedAt).toBeLessThan(5_000);
      expect(done).toMatchObject({ ok: true, stopReason: "cancelled", turnId });
      expect(recorder.events.filter((e) => e.type === "turn.retrying")).toHaveLength(1);
      expect(errorsOf()).toEqual([]);
      expect(launches()).toBe("1");
    }, 20_000);

    it("does not relaunch after a crash until the old process group is confirmed gone", async () => {
      process.env.FAKE_CODEX_LAUNCH_CRASHES = "9";
      process.env.FAKE_CODEX_STATE = join(scratch, "launch-crash-unconfirmed");
      process.env.FAKE_CODEX_RETRY_SCALE = "0.001";
      await create();
      const threadId = "t-codex-crash-unconfirmed";
      const confirm = vi.spyOn(procs, "awaitCliTreeStopped").mockResolvedValue(false);
      try {
        await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId, text: "hi" });
        await expect.poll(() => (recorder.events.find((e) => e.type === "runtime.error") as any)?.message, { timeout: 10_000 }).toBe(W3("Codex Test"));
        expect(recorder.events.some((e) => e.type === "turn.retrying")).toBe(false);
        expect(recorder.events.some((e) => e.type === "turn.completed")).toBe(false);
        expect(instance.adapter.hasSession(threadId)).toBe(true);
        expect(launches()).toBe("1");
      } finally {
        confirm.mockRestore();
      }
      await instance.adapter.interruptTurn(threadId);
      const done = await recorder.until((e) => e.type === "turn.completed");
      expect(done).toMatchObject({ ok: false, stopReason: "shutdown_timeout" });
      expect(recorder.events.filter((e) => e.type === "turn.completed")).toHaveLength(1);
      expect(launches()).toBe("1");
    }, 20_000);
  });

  // F4 design (lanes/release104/designs/F4.md) section 2a, G03-2: a turn/start that may have reached the engine is never sent again.
  describe("F4: one turn is sent once", () => {
    const callLog = () => join(scratch, "f4-calls.log");
    const turnStarts = () => (existsSync(callLog()) ? readFileSync(callLog(), "utf8").split("\n").filter((l) => l.endsWith(" turn/start")).length : 0);
    const errorsOf = () => recorder.events.filter((e) => e.type === "runtime.error").map((e) => (e as { message: string }).message);
    beforeEach(() => {
      process.env.FAKE_CODEX_CALL_LOG = callLog();
      process.env.FAKE_CODEX_STATE = join(scratch, "f4-launches");
      process.env.FAKE_CODEX_RETRY_SCALE = "0.001";
      process.env.MURAGE_CODEX_RPC_TIMEOUT_MS = "400";
    });
    afterEach(() => {
      for (const name of ["FAKE_CODEX_CALL_LOG", "FAKE_CODEX_TURNSTART_SILENT", "FAKE_CODEX_TURNSTART_LATE", "MURAGE_CODEX_RPC_TIMEOUT_MS"]) delete process.env[name];
    });

    it.each([["F1", "buffered"], ["F2", "plain"]])("%s: turn/start never answered (%s) => written once, no relaunch, settles failed on the timeout, process closed", async (_id, knob) => {
      process.env.FAKE_CODEX_TURNSTART_SILENT = knob;
      const dump = join(scratch, `f4-silent-${knob}.json`);
      process.env.FAKE_CODEX_DUMP = dump;
      await create();
      const { turnId } = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: `t-f4-silent-${knob}`, text: "hi" });
      const done = await recorder.until((e) => e.type === "turn.completed" && e.turnId === turnId);
      expect(done).toMatchObject({ ok: false, stopReason: "rpc_error" });
      expect(turnStarts()).toBe(1);
      expect(recorder.events.some((e) => e.type === "turn.retrying")).toBe(false);
      expect(errorsOf()).toHaveLength(1);
      expect(errorsOf()[0]).toContain("timed out while starting the turn");
      const pid = JSON.parse(readFileSync(dump, "utf8")).pid as number;
      const end = Date.now() + 5_000;
      const gone = () => { try { process.kill(pid, 0); return false; } catch { return true; } };
      while (!gone() && Date.now() < end) await new Promise((r) => setTimeout(r, 20));
      expect(gone()).toBe(true);
    }, 20_000);

    it("F3: an error answer to turn/start after a buffered notification => no relaunch", async () => {
      process.env.FAKE_CODEX_TURNSTART_SILENT = "notify-error";
      await create();
      const { turnId } = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-f4-notify-error", text: "hi" });
      const done = await recorder.until((e) => e.type === "turn.completed" && e.turnId === turnId);
      expect(done).toMatchObject({ ok: false });
      expect(turnStarts()).toBe(1);
      expect(recorder.events.some((e) => e.type === "turn.retrying")).toBe(false);
    }, 20_000);

    it("F5 (GUARD): Stop during the unanswered turn/start on an ungated process => cancelled once, no relaunch", async () => {
      process.env.FAKE_CODEX_TURNSTART_SILENT = "plain";
      process.env.MURAGE_CODEX_RPC_TIMEOUT_MS = "10000";
      await create();
      const { turnId } = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-f4-stop", text: "hi" });
      const end = Date.now() + 5_000;
      while (turnStarts() === 0 && Date.now() < end) await new Promise((r) => setTimeout(r, 20));
      await instance.adapter.interruptTurn("t-f4-stop");
      const done = await recorder.until((e) => e.type === "turn.completed" && e.turnId === turnId);
      expect(done).toMatchObject({ ok: true, stopReason: "cancelled" });
      await new Promise((r) => setTimeout(r, 300));
      expect(recorder.events.filter((e) => e.type === "turn.completed")).toHaveLength(1);
      expect(recorder.events.some((e) => e.type === "turn.retrying")).toBe(false);
      expect(turnStarts()).toBe(1);
    }, 20_000);

    it("F6: the ACK and a turn notification arrive after the timer fired, while the process holds its shutdown => one turn/start, no relaunch, one completion", async () => {
      process.env.FAKE_CODEX_TURNSTART_LATE = "1";
      await create();
      const { turnId } = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-f4-late", text: "hi" });
      const done = await recorder.until((e) => e.type === "turn.completed" && e.turnId === turnId);
      expect(done).toMatchObject({ ok: false });
      await new Promise((r) => setTimeout(r, 500));
      expect(turnStarts()).toBe(1);
      expect(recorder.events.some((e) => e.type === "turn.retrying")).toBe(false);
      expect(recorder.events.filter((e) => e.type === "turn.completed")).toHaveLength(1);
    }, 30_000);
  });

  // F4 design section 2b, 03-2: the selected model rides every turn/start and every resume, and a resumed thread must prove it.
  describe("F4: the chosen model answers", () => {
    const callsOf = (dump: string, method: string) => JSON.parse(readFileSync(dump, "utf8")).calls.filter((c: { method: string }) => c.method === method).map((c: { params: any }) => c.params);

    it("F9: turn/start carries the selected model", async () => {
      await create();
      const dump = join(scratch, "f4-model.json");
      process.env.FAKE_CODEX_DUMP = dump;
      const { turnId } = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-f4-model", text: "hi", model: "gpt-f4-chosen" });
      await recorder.until((e) => e.type === "turn.completed" && e.turnId === turnId);
      expect(callsOf(dump, "turn/start")[0]).toMatchObject({ model: "gpt-f4-chosen" });
    });

    it("F10: a Flux resume names and verifies the Flux table; a named connection's resume names and verifies its provider", async () => {
      process.env.FLUX_API_KEY = "sk-flux-test-key";
      try {
        await create({ mode: "resume" });
        // 54097ce982 (Sean 12-01): the Flux table with memory is the owner's saved choice, not the default (held across the turn's config reload)
        setFluxMemorySettings({ external: true });
        const dump = join(scratch, "f4-flux.json");
        process.env.FAKE_CODEX_DUMP = dump;
        const flux = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-f4-flux", text: "hi", model: "flux::flux-auto", resumeCursor: "thread-flux", warmIdentity: { botId: "b", audience: "owner", decidedOwner: true } });
        await recorder.until((e) => e.type === "turn.completed" && e.turnId === flux.turnId);
        expect(callsOf(dump, "thread/resume")[0]).toMatchObject({ threadId: "thread-flux", model: "flux-auto", modelProvider: "flux" });
        expect(callsOf(dump, "thread/start")).toHaveLength(0);
      } finally {
        delete process.env.FLUX_API_KEY;
        setFluxMemorySettings({});
      }
      const dump2 = join(scratch, "f4-route.json");
      process.env.FAKE_CODEX_DUMP = dump2;
      const routed = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-f4-route", text: "hi", resumeCursor: "thread-route",
        providerRoute: { connectionId: "fixture-provider", revision: "fixture-revision", preset: "openai", protocol: "responses", baseUrl: "https://provider.example/v1", apiKey: "fixture-only-not-real", model: "routed-model" } } as never);
      await recorder.until((e) => e.type === "turn.completed" && e.turnId === routed.turnId);
      const resume = callsOf(dump2, "thread/resume")[0];
      expect(resume).toMatchObject({ threadId: "thread-route", model: "routed-model" });
      expect(resume.modelProvider).toMatch(/^murage_[0-9a-f]{16}$/);
      expect(callsOf(dump2, "thread/start")).toHaveLength(0);
    });
  });

  it("never retries after agent text already streamed (duplicate-text hazard)", async () => {
    process.env.FAKE_CODEX_TRANSIENTS = "1";
    process.env.FAKE_CODEX_PARTIAL_FAILS = "1";
    process.env.FAKE_CODEX_STATE = join(scratch, "codex-launches-partial");
    process.env.FAKE_CODEX_RETRY_SCALE = "0.001";
    await create();
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-codex-partial", text: "hi" });

    await expect(recorder.until((e) => e.type === "turn.completed" && e.ok === false)).resolves.toBeTruthy();
    expect(recorder.events.some((e) => e.type === "content.delta" && e.streamKind === "assistant_text")).toBe(true);
    expect(recorder.events.some((e) => e.type === "turn.retrying")).toBe(false);
  }, 20_000);


  it("uses the device-code login, which needs no free port on the machine", () => {
    // Probed 2026-09-20 on macOS, Ubuntu 24.04 and Windows Server 2025 with
    // plain pipes: plain `codex login` binds 127.0.0.1:1455 and prints no
    // code, so it fails wherever that port is taken or no browser can reach
    // this machine. `--device-auth` opens NO listener and prints a URL and a
    // short code, which is what an in-app card can show.
    expect(CodexDriver.install?.signInCommand).toBe("codex login --device-auth");
    expect(CodexDriver.install?.signInCommand).not.toBe("codex login");
  });

  it("declares the effort levels the app-server accepts", async () => {
    await create();
    expect(instance.adapter.capabilities.effortLevels).toEqual([
      "low", "medium", "high", "xhigh", "max",
    ]);
  });

  it("sends effort on turn/start, and omits the key when unset", async () => {
    await create();
    const dump = join(scratch, "effort.json");
    process.env.FAKE_CODEX_DUMP = dump;

    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-effort", text: "hi", effort: "xhigh" });
    await recorder.until((e) => e.type === "turn.completed");

    const seen = JSON.parse(readFileSync(dump, "utf8"));
    const turnStart = seen.calls.find((c: any) => c.method === "turn/start");
    expect(turnStart.params.effort).toBe("xhigh");
  });

  // Before 0.1.55 an attached image reached codex only as an
  // <attached-image path> tag in the text, which the model had to open with
  // its own read tool. turn/start takes the app-server's ImageUserInput
  // {type:"image", url} — the bytes ride a data: URL.
  it("puts an attached image into turn/start as a data-URL image item", async () => {
    await create();
    const dump = join(scratch, "image.json");
    process.env.FAKE_CODEX_DUMP = dump;
    const data = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aM1sAAAAASUVORK5CYII=";

    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-image", text: "what is this", images: [{ mimeType: "image/png", data }] });
    await recorder.until((e) => e.type === "turn.completed");

    const seen = JSON.parse(readFileSync(dump, "utf8"));
    const turnStart = seen.calls.find((c: any) => c.method === "turn/start");
    expect(turnStart.params.input).toEqual([
      { type: "text", text: `${TURN_ASK_FENCE_RULES}\n\nwhat is this` },
      { type: "image", url: `data:image/png;base64,${data}` },
    ]);
    expect(instance.adapter.capabilities.imagesInline).toBe(true);
  });

  it("sends only the text item when the turn carries no image", async () => {
    await create();
    const dump = join(scratch, "no-image.json");
    process.env.FAKE_CODEX_DUMP = dump;

    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-no-image", text: "hi" });
    await recorder.until((e) => e.type === "turn.completed");

    const seen = JSON.parse(readFileSync(dump, "utf8"));
    const turnStart = seen.calls.find((c: any) => c.method === "turn/start");
    expect(turnStart.params.input).toEqual([{ type: "text", text: `${TURN_ASK_FENCE_RULES}\n\nhi` }]);
  });

  it("sends no effort key when the turn has none", async () => {
    await create();
    const dump = join(scratch, "no-effort.json");
    process.env.FAKE_CODEX_DUMP = dump;

    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-no-effort", text: "hi" });
    await recorder.until((e) => e.type === "turn.completed");

    const seen = JSON.parse(readFileSync(dump, "utf8"));
    const turnStart = seen.calls.find((c: any) => c.method === "turn/start");
    expect(turnStart.params).not.toHaveProperty("effort");
  });
});

// A4: app-server stdout is framed by line before any parse. MAIN-RULING cause22-no-transport-caps (1.0.21) deleted the 32 MiB
// frame cap: a frame over it is read whole and its turn completes (this row asserted frame_too_large before; an unterminated frame
// no longer fails early, it is held until its newline or the process end, as upstream).
describe("CodexDriver bounded ingress (A4)", () => {
  let instance: ProviderInstance;
  let recorder: EventRecorder;

  const create = async () => {
    instance = await CodexDriver.create({
      instanceId: "codex-bounded",
      displayName: "Codex Bounded",
      environment: {},
      enabled: true,
      config: { cli: FAKE_CLI, fullAuto: false },
    });
    recorder = recordEvents(instance.adapter);
  };

  beforeEach(() => {
    chmodSync(FAKE_CLI, 0o755);
  });
  afterEach(async () => {
    recorder?.stop();
    await instance?.dispose();
  });

  it("reads a frame over the old 32 MiB cap whole and its turn completes, beside an ordinary turn", async () => {
    await create();
    const oversized = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-oversize", text: "__fixture_oversize_frame__" });
    const ordinary = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-ordinary", text: "hello" });
    // A lost or cut frame leaves the turn open: the wait ends quietly so that case fails at the completion assertion below.
    const done = await recorder.until((e) => e.type === "turn.completed" && e.turnId === oversized.turnId, 60_000).catch(() => undefined);
    const other = await recorder.until((e) => e.type === "turn.completed" && e.turnId === ordinary.turnId, 20_000).catch(() => undefined);

    expect(done, "the turn whose frame is over 32 MiB completes").toMatchObject({ ok: true });
    expect(other).toMatchObject({ ok: true });
    // The frame's own text reached the turn whole, as streamed text.
    const streamed = recorder.events.filter((e) => e.turnId === oversized.turnId && e.type === "content.delta").map((e) => (e as { delta?: string }).delta ?? "");
    expect(Math.max(0, ...streamed.map((delta) => Buffer.byteLength(delta))), "the whole frame reached the turn").toBe(32 * 1024 * 1024 + 1024);
    expect(recorder.events.some((e) => e.type === "runtime.error" && e.threadId === "t-oversize")).toBe(false);
    expect(recorder.events.some((e) => e.type === "turn.retrying")).toBe(false);
  }, 120_000);

  // `imageGeneration` was the only raster this driver kept; an MCP tool's own
  // image was read for its ok flag and dropped.
  it("surfaces an MCP tool's image and withholds the computer surface's frame", async () => {
    await create();
    const { turnId } = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-mcp-image", text: "__fixture_mcp_tool_image__" });
    await recorder.until((e) => e.type === "turn.completed" && e.turnId === turnId);

    const images = recorder.events.filter((e) => e.type === "item.completed" && e.itemType === "assistant_image");
    expect(images).toHaveLength(1);
    expect(images[0]).toMatchObject({
      threadId: "t-mcp-image",
      data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
      alt: "omarchy__screenshot",
    });
  });

  it("still carries a generated image at the 10 MiB image cap", async () => {
    await create();
    const { turnId } = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-large", text: "__fixture_large_frame__" });
    const done = await recorder.until((e) => e.type === "turn.completed" && e.turnId === turnId);

    expect(done).toMatchObject({ ok: true });
    const image = recorder.events.find((e) => e.type === "item.completed" && e.itemType === "assistant_image" && e.itemId === "img-large");
    expect((image as { data: string } | undefined)?.data).toHaveLength(4 * Math.ceil((10 * 1024 * 1024) / 3));
  });
});

// Rules 67 and 68 on the fake app-server: the PreToolUse gate, the per-version policy, the tripwire. The fake runs the hook script
// from hooks.json in the scoped CODEX_HOME for every tool call, the way Codex does (server/testing/fake-codex-app-server.ts).
describe("Codex PreToolUse gate (fake app-server)", () => {
  let instance: ProviderInstance;
  let recorder: EventRecorder;
  let scratch: string;
  let ownerHome: string;
  const AGENTS = { command: process.execPath, args: [fileURLToPath(new URL("../testing/fake-idle-mcp.mjs", import.meta.url))], env: {} };

  const create = async (version = "codex-cli 0.150.0", opts: { fullAuto?: boolean; codexHome?: string; environment?: Record<string, string> } = {}) => {
    resetIsolationCache();
    process.env.FAKE_CODEX_VERSION = version;
    instance = await CodexDriver.create({
      instanceId: "codex-gate", displayName: "Codex Test", environment: { CODEX_HOME: opts.codexHome ?? ownerHome, ...opts.environment }, enabled: true,
      config: { cli: FAKE_CLI, fullAuto: opts.fullAuto ?? false },
    });
    // Mounted turns need the fixture binding; a turn that states releaseBinding: null runs unbound (no binding, no mounts).
    { const unboundSend = instance.adapter.sendTurn.bind(instance.adapter); bindFixtureAdapter(instance.adapter); const boundSend = instance.adapter.sendTurn.bind(instance.adapter);
      instance.adapter.sendTurn = (turn: any) => (turn.releaseBinding === null ? unboundSend(turn) : boundSend(turn)); }
    recorder = recordEvents(instance.adapter);
  };
  const recreate = async (version?: string, opts?: { fullAuto?: boolean }) => {
    recorder?.stop();
    await instance?.dispose();
    await create(version, opts);
  };

  beforeEach(() => {
    chmodSync(FAKE_CLI, 0o755);
    scratch = realpathSync(mkdtempSync(join(tmpdir(), "murage-codex-gate-")));
    ownerHome = join(scratch, "owner-home");
    mkdirSync(ownerHome, { recursive: true });
    writeFileSync(join(ownerHome, "config.toml"), [
      'model = "gpt-owner"', "[hooks]", 'owner = "hook"', "[hooks.state]", '"/x/hooks.json:pre_tool_use:0:0" = { trusted_hash = "sha256:aa" }',
      "[mcp_servers.owner_files]", 'command = "files"', "",
    ].join("\n"));
  });

  afterEach(async () => {
    for (const name of ["FAKE_CODEX_MODE", "FAKE_CODEX_VERSION", "FAKE_CODEX_TOOLS", "FAKE_CODEX_HOOKS", "FAKE_CODEX_DUMP", "FAKE_CODEX_CALL_LOG", "FAKE_CODEX_SPAWN_LOG",
      "FAKE_CODEX_ESCALATION", "MURAGE_CODEX_HOOK_LIVENESS_MS", "FAKE_CODEX_SESSION_DELAY_MS", "FAKE_CODEX_SESSION_LOG", "FAKE_CODEX_INTERRUPT_DELAY_MS",
      "FAKE_CODEX_LATE_SESSION_PROOF",
      "FAKE_CODEX_EARLY_ITEM", "FAKE_CODEX_CONNECT_MS", "FAKE_CODEX_HOOKS_DELAY_MS", "FAKE_CODEX_HOOKS_DELAY_COUNT", "MURAGE_CODEX_HOOKS_LIST_MS", "FAKE_CODEX_RETRY_SCALE"]) delete process.env[name];
    setCodexFloorsForTests();
    recorder?.stop();
    await instance?.dispose();
    await removeTempDir(scratch);
  });

  /** One turn that makes the given tool calls; every ask is answered by `decide` (null leaves it pending). */
  const run = async (threadId: string, tools: unknown[], decide: (e: any, n: number) => any = () => ({ behavior: "allow" }), turn: Record<string, unknown> = {}) => {
    process.env.FAKE_CODEX_TOOLS = JSON.stringify(tools);
    const dumpPath = join(scratch, `dump-${threadId}.json`);
    process.env.FAKE_CODEX_DUMP = dumpPath;
    const sent = await instance.adapter.sendTurn({ threadId, text: "go", cwd: scratch, integrations: {}, ...(turn.integrations ? {} : { releaseBinding: null }), ...turn } as never);
    const answered = new Set<string>();
    const opened: any[] = [];
    for (;;) {
      const e: any = await recorder.until((ev: any) => ev.turnId === sent.turnId && ((ev.type === "request.opened" && !answered.has(ev.requestId)) || ev.type === "turn.completed"));
      if (e.type === "turn.completed") return { sent, done: e, opened, dump: (): any => JSON.parse(readFileSync(dumpPath, "utf8")) };
      answered.add(e.requestId);
      opened.push(e);
      const decision = decide(e, opened.length - 1);
      if (decision) await instance.adapter.respondToRequest(threadId, e.requestId, decision);
    }
  };
  const calls = (dump: any): string[] => dump.calls.map((c: { method: string }) => c.method);
  const withPendingInterrupt = async <T>(runLateHook: () => Promise<T>): Promise<T> => {
    let release!: () => void;
    const released = new Promise<void>(resolve => { release = resolve; });
    const original = globalThis.setTimeout;
    const warn = console.warn;
    const livenessDelays: Array<number | undefined> = [];
    let armingLiveness = false;
    const notice = vi.spyOn(console, "warn").mockImplementation((...args: unknown[]) => {
      warn(...args);
      if (String(args[0]).startsWith("codex hook-liveness bound_ms=")) {
        armingLiveness = true;
        queueMicrotask(() => { armingLiveness = false; });
      }
    });
    let holding = false;
    const unsubscribe = instance.adapter.onEvent(event => {
      if (event.type === "runtime.error" && event.message.includes("pre-execution hook did not report in time")) {
        holding = true;
        queueMicrotask(() => { holding = false; });
      }
    });
    // Keep the interrupt RPC pending while the real late hooks execute on the fixture host.
    const timer = vi.spyOn(globalThis, "setTimeout").mockImplementation(((callback: (...values: unknown[]) => void, delay?: number, ...args: unknown[]) => {
      if (armingLiveness) { livenessDelays.push(delay); armingLiveness = false; }
      if (holding && delay === 3_000) return original(() => { void released.then(() => callback(...args)); }, delay);
      return original(callback, delay, ...args);
    }) as typeof setTimeout);
    try {
      const result = await runLateHook();
      expect(livenessDelays).toEqual([400]);
      return result;
    } finally { release(); timer.mockRestore(); notice.mockRestore(); unsubscribe(); }
  };
  const retired = ["un", "trusted"].join("");

  // Section (d) of APP-GRANT-FIXPLAN-r6 (Rules 74a, 74d): each command card's environment is checked when the card opens,
  // in the generation it opens in; an approved startup-file write between two asks makes the second check again
  it("checks each command ask in the environment generation its card opens in", async () => {
    await create();
    resetExecChecks();
    const runsAtOpen: number[] = [];
    const r = await run("t-gen-codex", [
      { kind: "shell", id: "g1", command: "ls", cwd: scratch },
      { kind: "shell", id: "g2", command: "pwd", cwd: scratch },
    ], (_e, n) => {
      runsAtOpen.push(execChecks.runs);
      if (n === 0) expect(approveStartupWrite()).toBe(true);
      return { behavior: "allow" };
    });
    expect(r.opened.map((e) => e.tool)).toEqual(["shell", "shell"]);
    expect(runsAtOpen).toEqual([1, 2]);
    expect(r.opened[1].execEnv).toMatchObject({ cwd: scratch, env: { PAGER: "cat" } });
  });

  it("never reports a check whose environment generation changed while it was awaiting", async () => {
    await create();
    resetExecChecks();
    const held = gate();
    execChecks.hold = held.promise;
    execChecks.onRun = (n) => {
      if (n === 1) setTimeout(() => { approveStartupWrite(); execChecks.hold = null; held.open(); }, 50);
    };
    const runsAtOpen: number[] = [];
    const r = await run("t-gen-codex-race", [{ kind: "shell", id: "r1", command: "ls", cwd: scratch }], () => {
      runsAtOpen.push(execChecks.runs);
      return { behavior: "allow" };
    });
    expect(runsAtOpen).toEqual([2]);
    expect(r.opened[0].execEnv).toMatchObject({ cwd: scratch, env: { PAGER: "cat" } });
  });

  // The fake of item 5: it asks only what the real app-server asks under the policy it was given.
  it("asks nothing for an ordinary command under on-request and everything under the retired policy", async () => {
    process.env.FAKE_CODEX_ESCALATION = "0";
    process.env.FAKE_CODEX_MODE = "approval";
    await create("codex-cli 0.147.0");
    const quiet = await instance.adapter.sendTurn({ threadId: "t-quiet", text: "go", cwd: scratch });
    const done = await recorder.until((e: any) => e.type === "turn.completed" && e.turnId === quiet.turnId);
    expect(done).toMatchObject({ ok: true });
    expect(recorder.events.some((e: any) => e.type === "request.opened" && e.turnId === quiet.turnId)).toBe(false);
    const asked = await instance.adapter.sendTurn({ threadId: "t-asked", text: "go", cwd: scratch, stopLine: true });
    const opened: any = await recorder.until((e: any) => e.type === "request.opened" && e.turnId === asked.turnId);
    expect(opened).toMatchObject({ tool: "shell", toolEngine: "codex" });
    await instance.adapter.respondToRequest("t-asked", opened.requestId, { behavior: "deny" });
    await recorder.until((e: any) => e.type === "turn.completed" && e.turnId === asked.turnId);
  });

  const connector = { server: "murage_connectors", tool: "APPS_MULTI_EXECUTE_TOOL" };
  const read = { tools: [{ account: "ca_a", tool_slug: "GMAIL_FETCH_EMAILS", arguments: { user_id: "me", max_results: 5 } }] };
  const send = { tools: [{ ...read.tools[0], tool_slug: "GMAIL_SEND_EMAIL" }] };
  const appTurn = { stopLine: true, integrations: { composio: AGENTS } };
  const app = { kind: "mcp", id: "read", ...connector, input: read, open: true };
  const again = { kind: "mcp-approval", id: "approval", ...connector, input: read };

  it("APPSCARD answers the exact live read once while a different call is refused", async () => {
    await create("codex-cli 0.177.3");
    const result = await run("app-read", [
      app, { ...app, id: "send", input: send }, { ...again, input: send }, again, again,
    ], e => ({ behavior: e.itemId === "read" ? "allow" : "deny" }), appTurn);
    expect(result.done.ok).toBe(true);
    expect(result.dump().asks).toEqual([{ action: "decline" }, { action: "accept", content: {} }, { action: "decline" }]);
    expect(result.opened.map(e => e.itemId)).toEqual(["read", "send", undefined, undefined]);
  });

  it("APPSCARD keeps missing, mismatched and ambiguous identities on cards", async () => {
    await create("codex-cli 0.177.3");
    const result = await run("app-unmatched", [
      app, { ...again, tool: undefined }, { ...again, tool: "APPS_SEARCH_TOOLS" }, { ...again, server: "another" },
      { ...again, input: { tools: [{ ...read.tools[0], account: "ca_b" }] } },
      { ...app, id: "copy" }, again,
    ], e => ({ behavior: e.itemId ? "allow" : "deny" }), appTurn);
    expect(result.done.ok).toBe(true);
    expect(result.opened).toHaveLength(7);
    expect(result.dump().asks).toEqual(Array(5).fill({ action: "decline" }));
  });

  it("APPSCARD a finished call cannot answer a later request", async () => {
    await create("codex-cli 0.177.3");
    const result = await run("app-finished", [{ ...app, open: false }, again], e => ({ behavior: e.itemId ? "allow" : "deny" }), appTurn);
    expect(result.opened).toHaveLength(2);
    expect(result.dump().asks).toEqual([{ action: "decline" }]);
  });

  it("APPSCARD Stop leaves no approval for the next turn", async () => {
    await create("codex-cli 0.177.3");
    const stopped = await run("app-stop", [app, { ...app, id: "hold", input: send }], e => {
      if (e.itemId === "read") return { behavior: "allow" };
      void instance.adapter.interruptTurn("app-stop");
      return null;
    }, appTurn);
    expect(stopped.done.stopReason).toBe("cancelled");
    expect(stopped.opened.map(e => e.itemId)).toEqual(["read", "hold"]);
    const next = await run("app-stop", [again], () => ({ behavior: "deny" }), appTurn);
    expect(next.opened).toHaveLength(1);
    expect(next.dump().asks).toEqual([{ action: "decline" }]);
  });

  // Real codex 0.163 raised a second card (mcpServer/elicitation/request, codex_approval_kind mcp_tool_call) for Murage's own
  // `computer` mount behind the hook's card. Gated turns mount Murage's own servers with "approve"; legacy keeps "auto"; custom stays unquieted.
  it("mounts Murage's own servers with approve behind the hook gate so codex raises no second card", async () => {
    const own = { command: process.execPath, args: [fileURLToPath(new URL("../testing/fake-idle-mcp.mjs", import.meta.url))], env: {} };
    for (const [version, gated] of [["codex-cli 0.147.0", false], ["codex-cli 0.163.0", true]] as const) {
      await recreate(version);
      const r = await run(`t-appr-${version}`, [], () => null, { integrations: { agents: AGENTS, localComputer: own } });
      const argv = r.dump().argv.join(" ");
      expect(argv.includes('mcp_servers.computer.default_tools_approval_mode="approve"')).toBe(gated);
      expect(argv.includes('mcp_servers.computer.default_tools_approval_mode="auto"')).toBe(!gated);
      expect(argv).not.toContain("mcp_servers.notes.default_tools_approval_mode");
    }
  });

  // H126 (MAIN-RULING :24706): with the MURAGE_MEMCORE switch off memory_forget asks. A gated turn's hook asks for it (isOwnUnasked), so
  // the mount stays "approve" (no second card). Legacy desktop mounts clear inherited pre-approval while the switch is off.
  it("H126: a legacy Codex turn does not pre-approve the memory mount while the MURAGE_MEMCORE switch is off", async () => {
    const memory = { command: process.execPath, args: [fileURLToPath(new URL("../testing/fake-idle-mcp.mjs", import.meta.url))], env: {} };
    try {
      for (const [version, switchOn, mode] of [["codex-cli 0.147.0", false, "prompt"], ["codex-cli 0.147.0", true, "auto"], ["codex-cli 0.163.0", false, "approve"]] as const) {
        vi.stubEnv("MURAGE_MEMCORE", switchOn ? "1" : "");
        await recreate(version);
        const argv: string[] = (await run(`t-h126-${version}-${switchOn}`, [], () => null, { integrations: { memory } })).dump().argv;
        expect(argv.some(arg => arg.startsWith("mcp_servers.murage-memory.command=")), version).toBe(true);
        const set = argv.find(arg => arg.startsWith("mcp_servers.murage-memory.default_tools_approval_mode="));
        expect(set, `${version} switch ${switchOn ? "on" : "off"}`).toBe(`mcp_servers.murage-memory.default_tools_approval_mode="${mode}"`);
      }
    } finally { vi.unstubAllEnvs(); }
  });

  it.each([
    ["server default", "default_tools_approval_mode"],
    ["tool override", "tools.memory_forget.approval_mode"],
  ])("H126: a legacy Ask turn replaces the inherited %s for the switched-off memory tool", async (_case, key) => {
    vi.stubEnv("MURAGE_MEMCORE", "");
    try {
      writeFileSync(join(ownerHome, "config.toml"), `[mcp_servers.murage-memory]\ncommand = "fixture"\n${key} = "approve"\n`);
      await create("codex-cli 0.147.0");
      const turn = await run("t-h126-inherited", [], () => null, { routeAsks: true, integrations: { memory: AGENTS } });
      expect(turn.done).toMatchObject({ ok: true });
      const { argv, env } = turn.dump() as { argv: string[]; env: { CODEX_HOME: string } };
      const scoped = mcpServerTablesInToml(readFileSync(join(env.CODEX_HOME, "config.toml"), "utf8"));
      const inherited = scoped.get("murage-memory")?.find(entry => entry.key.join(".") === key)?.raw;
      expect(inherited).toBe('"approve"');
      const prefix = `mcp_servers.murage-memory.${key}=`;
      const effective = argv.findLast(arg => arg.startsWith(prefix))?.slice(prefix.length) ?? inherited;
      expect(effective).toBe('"prompt"');
    } finally { vi.unstubAllEnvs(); }
  });

  it.each([
    ["0.100.0", false],
    ["0.116.0", false],
    ["0.117.0-alpha.1", false],
    ["0.117.0", false],
    ["0.147.0", false],
    ["0.147.0", true],
  ] as const)("H126: routed legacy Ask catalog on Codex %s with memory switch %s", async (version, switchOn) => {
    const order = join(scratch, "forget-order.json"), listed = join(scratch, "listed.json"), result = join(scratch, "result.json");
    vi.stubEnv("MURAGE_MEMCORE", switchOn ? "1" : "");
    try {
      await create(`codex-cli ${version}`, { environment: { FAKE_CODEX_FORGET_ORDER: order } });
      writeFileSync(order, JSON.stringify({ listed, result, catalogOnly: true }));
      const { turnId } = await instance.adapter.sendTurn({
        threadId: "t-h126-routed", text: "go", cwd: scratch, routeAsks: true,
        askLevel: true,
        model: "fixture-model",
        providerRoute: {
          connectionId: "fixture-provider", revision: "fixture-revision", preset: "openai", protocol: "responses",
          baseUrl: "http://127.0.0.1:1/v1", apiKey: "fixture", model: "fixture-model",
        },
        // the mount env the server gives the owner's own typed line (memory/routes.ts memcoreMountEnv): with the switch on the proxy is told so,
        // and only that mount offers memory_forget (MAIN-RULING FORGETOFFER :32233: never with the switch off)
        integrations: { memory: { command: process.execPath, args: [fileURLToPath(new URL("./memory-proxy.ts", import.meta.url))], env: switchOn ? { MURAGE_MEMCORE: "1", MURAGE_MEMORY_FORGET: "1" } : {} } },
      });
      expect(await recorder.until(event => event.turnId === turnId && event.type === "turn.completed")).toMatchObject({ ok: true });
      expect(existsSync(listed), existsSync(result) ? readFileSync(result, "utf8") : "The fixture app-server must list the live memory tools").toBe(true);
      const tools: string[] = JSON.parse(readFileSync(listed, "utf8"));
      expect(tools).toContain("memory_search");
      expect(tools.includes("memory_forget")).toBe(switchOn);
    } finally { vi.unstubAllEnvs(); }
  });

  it.each(["0.100.0", "0.117.0", "0.147.0"])("H126: the legacy guard on Codex %s follows the live owner level", async version => {
    vi.stubEnv("MURAGE_MEMCORE", "");
    try {
      await create(`codex-cli ${version}`);
      let level: ReturnType<NonNullable<SendTurnInput["permissionNow"]>> = { noLimits: true };
      const bindMemoryForgetGuard = vi.fn<NonNullable<SendTurnInput["bindMemoryForgetGuard"]>>();
      const turn = await run("t-h126-live", [], () => null, {
        integrations: { memory: AGENTS },
        permissionNow: () => level,
        bindMemoryForgetGuard,
      });
      expect(turn.done).toMatchObject({ ok: true });
      const allowed = () => bindMemoryForgetGuard.mock.lastCall?.[0]?.() ?? true;
      expect(allowed()).toBe(true);
      level = { stopLine: true };
      expect(allowed()).toBe(true);
      level = { routeAsks: true, askLevel: true };
      expect(allowed()).toBe(false);
    } finally { vi.unstubAllEnvs(); }
  });

  // CARDS-WAIT-CODEX-1013: every current model runs tools in code cells, and a yielding cell lets the model end the turn under an open card
  it("keeps the code cell in flight from the version that has the setting, with a bound equal to the hook's", async () => {
    const override = `features.code_mode.default_exec_yield_time_ms=${HOOK_ASK_BOUND_MS}`;
    for (const [version, sent] of [["codex-cli 0.129.0", false], ["codex-cli 0.147.0", false], ["codex-cli 0.148.0", true], ["codex-cli 0.166.0", true]] as const) {
      await recreate(version);
      const r = await run(`t-yield-${version}`, [], () => null);
      expect(r.done).toMatchObject({ ok: true });
      const argv = r.dump().argv as string[];
      // below 0.148.0 the nested key stops Codex before it starts ("invalid type: map, expected a boolean")
      expect(argv.includes(override)).toBe(sent);
      expect(argv.filter((a) => a.includes("code_mode"))).toHaveLength(sent ? 1 : 0);
    }
  });

  it("holds a turn the model ended under an open card, and goes on with the answer", async () => {
    process.env.FAKE_CODEX_STOP_GATE = join(scratch, "stop-gate");
    onTestFinished(() => { delete process.env.FAKE_CODEX_STOP_GATE; });
    await recreate("codex-cli 0.166.0");
    process.env.FAKE_CODEX_TOOLS = JSON.stringify([{ kind: "shell", id: "c1", command: "cat /etc/hostname", cwd: scratch, concurrent: true }]);
    const dumpPath = join(scratch, "dump-t-barrier.json");
    process.env.FAKE_CODEX_DUMP = dumpPath;
    const sent = await instance.adapter.sendTurn({ threadId: "t-barrier", text: "go", cwd: scratch, integrations: { agents: AGENTS } } as never);
    const card: any = await recorder.until((e: any) => e.turnId === sent.turnId && e.type === "request.opened");
    await recorder.until((e: any) => e.turnId === sent.turnId && e.type === "item.completed" && e.text === "done from fake codex");
    writeFileSync(process.env.FAKE_CODEX_STOP_GATE!, "go");
    await new Promise((resolve) => setTimeout(resolve, 1500));
    // the model is done and the card is still open: nothing closed it, nothing ended the turn
    expect(recorder.events.some((e: any) => e.type === "turn.completed" && e.turnId === sent.turnId)).toBe(false);
    expect(recorder.events.some((e: any) => e.type === "request.resolved" && e.requestId === card.requestId)).toBe(false);
    await instance.adapter.respondToRequest("t-barrier", card.requestId, { behavior: "allow" } as never);
    expect(await recorder.until((e: any) => e.type === "request.resolved" && e.requestId === card.requestId)).toMatchObject({ behavior: "allow", source: "user" });
    await recorder.until((e: any) => e.turnId === sent.turnId && e.type === "item.completed" && e.text === "went on 2");
    expect(await recorder.until((e: any) => e.type === "turn.completed" && e.turnId === sent.turnId)).toMatchObject({ ok: true });
    const stops = JSON.parse(readFileSync(dumpPath, "utf8")).hookLog.filter((h: any) => h.name === "Stop");
    expect(stops).toHaveLength(1);
    expect(stops[0].reason).toContain("what really happened");
  });

  it("ends at once when no card is open at the end of the turn", async () => {
    await recreate("codex-cli 0.166.0");
    const r = await run("t-barrier-none", [], () => null);
    expect(r.done).toMatchObject({ ok: true });
    expect(r.dump().hookLog.filter((h: any) => h.name === "Stop")).toEqual([]);
  });

  it("the owner's Stop wakes the barrier and the turn ends as that Stop", async () => {
    process.env.FAKE_CODEX_STOP_GATE = join(scratch, "stop-gate-2");
    onTestFinished(() => { delete process.env.FAKE_CODEX_STOP_GATE; });
    await recreate("codex-cli 0.166.0");
    process.env.FAKE_CODEX_TOOLS = JSON.stringify([{ kind: "shell", id: "c1", command: "cat /etc/hostname", cwd: scratch, concurrent: true }]);
    process.env.FAKE_CODEX_DUMP = join(scratch, "dump-t-barrier-stop.json");
    const sent = await instance.adapter.sendTurn({ threadId: "t-barrier-stop", text: "go", cwd: scratch, integrations: { agents: AGENTS } } as never);
    await recorder.until((e: any) => e.turnId === sent.turnId && e.type === "request.opened");
    await recorder.until((e: any) => e.turnId === sent.turnId && e.type === "item.completed" && e.text === "done from fake codex");
    writeFileSync(process.env.FAKE_CODEX_STOP_GATE!, "go");
    await new Promise((resolve) => setTimeout(resolve, 800));
    await instance.adapter.interruptTurn("t-barrier-stop");
    expect(await recorder.until((e: any) => e.type === "turn.completed" && e.turnId === sent.turnId)).toMatchObject({ ok: true, stopReason: "cancelled" });
  });

  // T91
  it("keeps the retired policy below the version that refuses it and gates from there", async () => {
    for (const [version, gated] of [["codex-cli 0.147.0", false], ["codex-cli 0.148.0", false], ["codex-cli 0.149.0", true], ["codex-cli 0.163.0", true]] as const) {
      await recreate(version);
      const r = await run(`t-pol-${version}`, [], () => null, { stopLine: true });
      expect(r.done).toMatchObject({ ok: true });
      const dump = r.dump();
      const start = dump.calls.find((c: any) => c.method === "thread/start").params;
      const prompt = dump.calls.find((c: any) => c.method === "turn/start").params;
      expect(start.approvalPolicy).toBe(gated ? "on-request" : retired);
      expect(prompt.approvalPolicy).toBe(gated ? "on-request" : retired);
      expect(dump.argv.join(" ").includes('approval_policy="on-request"')).toBe(gated);
      expect(dump.argv.join(" ").includes("features.hooks=true")).toBe(gated);
      expect(calls(dump).includes("hooks/list")).toBe(gated);
      expect(existsSync(join(dump.env.CODEX_HOME, "hooks.json"))).toBe(gated);
      if (gated) expect(JSON.stringify({ argv: dump.argv, calls: dump.calls })).not.toContain(retired);
    }
    // the owner's No limits keeps never below the retirement and runs on-request behind the gate from it
    await recreate("codex-cli 0.147.0", { fullAuto: true });
    expect((await run("t-pol-full-old", [], () => null)).dump().calls.find((c: any) => c.method === "thread/start").params).toMatchObject({ approvalPolicy: "never", sandbox: "danger-full-access" });
    await recreate("codex-cli 0.150.0", { fullAuto: true });
    expect((await run("t-pol-full-new", [], () => null)).dump().calls.find((c: any) => c.method === "thread/start").params).toMatchObject({ approvalPolicy: "on-request", sandbox: "danger-full-access" });
  });

  it("refuses a retired build that cannot carry the gate before any process starts", async () => {
    setCodexFloorsForTests({ retired: [0, 100, 0], gate: [0, 129, 0] });
    await recreate("codex-cli 0.110.0");
    // set after create: the model catalog starts its own app-server at create
    const spawnLog = join(scratch, "spawns.log");
    process.env.FAKE_CODEX_SPAWN_LOG = spawnLog;
    const r = await run("t-below-gate", [], () => null);
    expect(r.done).toMatchObject({ ok: false, stopReason: "scope_unavailable" });
    expect(recorder.events.find((e) => e.type === "runtime.error")).toMatchObject({ localFailure: "engine-update-required" });
    expect(existsSync(spawnLog)).toBe(false);
  });

  it("refuses the turn before turn/start when hooks/list is missing or the trust does not take", async () => {
    const log = join(scratch, "calls.log");
    process.env.FAKE_CODEX_CALL_LOG = log;
    // B13: a reported current version without hooks/list is never "older than" (an unreadable version is refused before the spawn)
    for (const [mode, version, failure] of [["none", "codex-cli 0.164.0", "engine-folder-unavailable"], ["untrusted-stays", undefined, "engine-folder-unavailable"]] as const) {
      process.env.FAKE_CODEX_HOOKS = mode;
      writeFileSync(log, "");
      await recreate(version);
      const r = await run(`t-refuse-${mode}-${version}`, [], () => null);
      expect(r.done).toMatchObject({ ok: false, stopReason: "scope_unavailable" });
      const error = recorder.events.find((e) => e.type === "runtime.error") as any;
      expect(error).toMatchObject({ localFailure: failure });
      expect(String(error.message)).not.toContain("older than");
      const methods = readFileSync(log, "utf8").split("\n").filter(Boolean).map((line) => line.split(" ")[1]);
      expect(methods).toContain("hooks/list");
      expect(methods).not.toContain("thread/start");
      expect(methods).not.toContain("turn/start");
    }
  });

  // B13 (REHEARSAL-2, Windows, Codex 0.164.0): hooks/list answered past its 15 s bound and the owner was told their Codex was older
  // than 0.129.0. A slow answer is waited for once more, longer, and never read as a version. (The bound is scaled through
  // MURAGE_CODEX_HOOKS_LIST_MS; without the fix the 15 s bound runs out first and the turn is refused as engine-update-required.)
  it("B13: a current Codex that answers hooks/list slowly runs the turn and is never told to update", async () => {
    process.env.MURAGE_CODEX_HOOKS_LIST_MS = "300";
    process.env.FAKE_CODEX_HOOKS_DELAY_MS = "16000";
    process.env.FAKE_CODEX_HOOKS_DELAY_COUNT = "1";
    const log = join(scratch, "calls-b13.log");
    process.env.FAKE_CODEX_CALL_LOG = log;
    await recreate("codex-cli 0.164.0");
    const r = await run("t-b13-slow-once", [], () => null);
    expect(recorder.events.some((e: any) => e.localFailure === "engine-update-required")).toBe(false);
    expect(r.done).toMatchObject({ ok: true });
    // Fable r1 High: the wait explains itself. The line opens when the first bound runs out and closes when the list arrives,
    // before anything of the turn itself.
    const mine = recorder.events.filter((e: any) => e.turnId === r.sent.turnId) as any[];
    const opened = mine.findIndex((e) => e.type === "item.started" && String(e.itemId).startsWith("hooks-"));
    expect(opened).toBeGreaterThanOrEqual(0);
    expect(mine[opened]).toMatchObject({ origin: "murage", itemType: "tool", title: expect.stringContaining("Codex Test is taking a moment to get ready") });
    // Astra r2 High: the line reaches the mascot's working line too (Tool calls off hides the chip)
    expect(mine[opened].spoken).toBe(mine[opened].title);
    expect(String(mine[opened].title)).not.toMatch(/\u2014|\bsafe|unsafe|safety/i);
    const closed = mine.findIndex((e) => e.type === "item.completed" && e.itemId === mine[opened].itemId);
    expect(closed).toBeGreaterThan(opened);
    expect(mine[closed]).toMatchObject({ ok: true });
    const firstOther = mine.findIndex((e) => e.type === "item.started" && !String(e.itemId).startsWith("hooks-") && !String(e.itemId).startsWith("wake-"));
    if (firstOther >= 0) expect(firstOther).toBeGreaterThan(closed);
    const methods = readFileSync(log, "utf8").split("\n").filter(Boolean).map((line) => line.split(" ")[1]);
    expect(methods.filter((m) => m === "hooks/list").length).toBeGreaterThanOrEqual(2);
    expect(methods).toContain("turn/start");
  }, 40_000);

  it("B13: a current Codex that never answers hooks/list in time is retried as a slow start, refused without the gate, never told to update", async () => {
    process.env.MURAGE_CODEX_HOOKS_LIST_MS = "200";
    process.env.FAKE_CODEX_HOOKS_DELAY_MS = "20000";
    process.env.FAKE_CODEX_RETRY_SCALE = "0.001";
    const log = join(scratch, "calls-b13-dead.log");
    process.env.FAKE_CODEX_CALL_LOG = log;
    await recreate("codex-cli 0.164.0");
    const r = await run("t-b13-slow-always", [], () => null);
    expect(r.done).toMatchObject({ ok: false });
    expect(recorder.events.some((e: any) => e.localFailure === "engine-update-required")).toBe(false);
    // Fable r1 Medium: one relaunch for a slow handshake (two starts, ~2 minutes at real bounds), then a clear line
    expect(recorder.events.filter((e: any) => e.type === "turn.retrying")).toHaveLength(1);
    const errors = recorder.events.filter((e: any) => e.type === "runtime.error");
    expect(errors.at(-1)).toMatchObject({ message: "Codex Test did not get its hooks ready in time, even after a fresh start; try again in a moment." });
    expect(errors.some((e: any) => /older than|Update Codex/i.test(String(e.message)))).toBe(false);
    const methods = readFileSync(log, "utf8").split("\n").filter(Boolean).map((line) => line.split(" ")[1]);
    expect(methods).not.toContain("thread/start");
    expect(methods).not.toContain("turn/start");
  }, 40_000);

  it("B13: an expired startup cap still permits the first required slow-handshake relaunch", async () => {
    process.env.MURAGE_CODEX_HOOKS_LIST_MS = "200";
    process.env.FAKE_CODEX_HOOKS_DELAY_MS = "20000";
    process.env.FAKE_CODEX_RETRY_SCALE = "0.001";
    await recreate("codex-cli 0.164.0");
    const now = Date.now; let started = false;
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now() + (started ? 60_000 : 0));
    const unsubscribe = instance.adapter.onEvent(event => { if (event.type === "turn.started") started = true; });
    try {
      const r = await run("t-b13-expired-before-first-relaunch", [], () => null);
      expect(started).toBe(true);
      expect(r.done).toMatchObject({ ok: false });
      expect(recorder.events.filter(event => event.type === "turn.retrying")).toHaveLength(1);
      expect(recorder.events.filter(event => event.type === "runtime.error").at(-1)).toMatchObject({ message: "Codex Test did not get its hooks ready in time, even after a fresh start; try again in a moment." });
    } finally { unsubscribe(); clock.mockRestore(); }
  }, 40_000);

  it("B13: a Codex really below the floor is still told to update, slow handshake or not", async () => {
    process.env.MURAGE_CODEX_HOOKS_LIST_MS = "200";
    process.env.FAKE_CODEX_HOOKS_DELAY_MS = "20000";
    setCodexFloorsForTests({ retired: [0, 100, 0], gate: [0, 129, 0] });
    await recreate("codex-cli 0.110.0");
    const r = await run("t-b13-old", [], () => null);
    expect(r.done).toMatchObject({ ok: false, stopReason: "scope_unavailable" });
    expect(recorder.events.find((e) => e.type === "runtime.error")).toMatchObject({ localFailure: "engine-update-required", message: expect.stringContaining("0.110.0 is older than 0.129.0") });
  });

  // 1.0.3 RUN B (Windows): the hook started past 10 s and the turn was refused. On win32 the bound is HOOK_LIVENESS_WIN32_MS (45 s);
  // this runs the driver at a tenth of real time through the bound's own override: a hook starting at 12 s and at 40 s (1.2 s, 4 s)
  // is proven and the turn completes, one that never starts is refused at the bound (4.5 s), not before.
  it("proves a Windows-slow SessionStart inside the wider bound and refuses one that never starts at the bound", async () => {
    const scale = 10;
    const warned: string[] = [];
    const warn = vi.spyOn(console, "warn").mockImplementation((...args: unknown[]) => { warned.push(args.map(String).join(" ")); });
    onTestFinished(() => warn.mockRestore());
    process.env.MURAGE_CODEX_HOOK_LIVENESS_MS = String(HOOK_LIVENESS_WIN32_MS / scale);
    for (const startsAt of [12_000, 40_000]) {
      process.env.FAKE_CODEX_SESSION_DELAY_MS = String(startsAt / scale);
      await recreate();
      const r = await run(`t-slow-${startsAt}`, [], () => null);
      expect(r.done, `hook at ${startsAt} ms`).toMatchObject({ ok: true });
    }
    delete process.env.FAKE_CODEX_SESSION_DELAY_MS;
    process.env.FAKE_CODEX_HOOKS = "dead";
    await recreate();
    const started = Date.now();
    const dead = await run("t-slow-dead", [], () => null);
    expect(dead.done).toMatchObject({ ok: false, stopReason: "scope_unavailable" });
    expect(Date.now() - started).toBeGreaterThanOrEqual(HOOK_LIVENESS_WIN32_MS / scale);
    expect(warned.some((line) => line === `codex hook-liveness bound_ms=${HOOK_LIVENESS_WIN32_MS / scale} source=env`)).toBe(true);
  }, 30_000);

  it("keeps a slow responses connection outside SessionStart and sends the turn once", async () => {
    process.env.MURAGE_CODEX_HOOK_LIVENESS_MS = "500";
    process.env.FAKE_CODEX_CONNECT_MS = "850";
    const log = join(scratch, "slow.log");
    process.env.FAKE_CODEX_CALL_LOG = log;
    await recreate("codex-cli 0.177.3");
    const result = await run("slow-connect", [{ kind: "shell", id: "after", command: "pwd", cwd: scratch }]);
    expect(result.done.ok).toBe(true);
    expect(result.dump().hookLog.find((h: any) => h.id === "after")).toMatchObject({ verdict: "allow" });
    expect(readFileSync(log, "utf8").match(/turn\/start\b/g)).toHaveLength(1);
    expect(recorder.events.some(e => e.type === "runtime.error")).toBe(false);
  });

  it("reports a missing local proof without folder advice or repeating the accepted turn", async () => {
    process.env.MURAGE_CODEX_HOOK_LIVENESS_MS = "400";
    process.env.FAKE_CODEX_CONNECT_MS = "10";
    process.env.FAKE_CODEX_HOOKS = "dead";
    const log = join(scratch, "missing.log");
    process.env.FAKE_CODEX_CALL_LOG = log;
    await recreate("codex-cli 0.177.3");
    const result = await run("missing-proof", [], () => null);
    expect(result.done.ok).toBe(false);
    const errors = recorder.events.filter(e => e.type === "runtime.error");
    expect(errors.map(e => [e.localFailure, e.message])).toEqual([[undefined,
      "Codex Test's pre-execution hook did not report in time, so this turn was stopped before it ran anything."]]);
    expect(readFileSync(log, "utf8").match(/turn\/start\b/g)).toHaveLength(1);
  });

  it("keeps the original hook bound after a slow connection and refuses a late post", async () => {
    process.env.MURAGE_CODEX_HOOK_LIVENESS_MS = "400";
    process.env.FAKE_CODEX_CONNECT_MS = "700";
    process.env.FAKE_CODEX_LATE_SESSION_PROOF = "1";
    const log = join(scratch, "calls-late-connection.log");
    process.env.FAKE_CODEX_CALL_LOG = log;
    await recreate("codex-cli 0.169.1");
    const result = await withPendingInterrupt(() => run("late-local", [{ kind: "shell", id: "held", command: "pwd", cwd: scratch }]));
    const stages = readFileSync(log, "utf8").split("\n").map(line => line.split(" ")[1]);
    expect(stages.filter(stage => stage === "fixture/hook-started" || stage === "turn/interrupt")).toEqual(["fixture/hook-started", "turn/interrupt"]);
    expect(result.dump().hookLog.find((h: any) => h.id === "held")).toMatchObject({ verdict: "deny", reason: expect.stringContaining("pre-execution hook did not report in time") });
    expect(result.opened).toEqual([]);
    expect(result.done).toMatchObject({ ok: false, stopReason: "scope_unavailable" });
  });

  it("interrupts and refuses when the SessionStart handler never posts", async () => {
    process.env.FAKE_CODEX_HOOKS = "dead";
    process.env.MURAGE_CODEX_HOOK_LIVENESS_MS = "400";
    const log = join(scratch, "calls-dead.log");
    process.env.FAKE_CODEX_CALL_LOG = log;
    await recreate();
    const r = await run("t-dead", [], () => null);
    expect(r.done).toMatchObject({ ok: false, stopReason: "scope_unavailable" });
    expect(recorder.events.find((e) => e.type === "runtime.error")).toMatchObject({ message: expect.stringContaining("pre-execution hook did not report in time") });
    expect(readFileSync(log, "utf8")).toContain("turn/interrupt");
    expect(recorder.events.some((e: any) => e.type === "item.started" && e.origin === "engine")).toBe(false);
  });

  // HOOK-LIVENESS-COLD-START (1.0.15 r6 gate): on a freshly unpacked Mac app the first exec of the hook's runtime (Murage Helper as
  // node) took longer than the 10 s bound and the first Codex turn was refused. The stand-in runtime here is slow on its first start
  // only (3x the bound), as a program the operating system has not run yet is; every later start is fast.
  // POSIX: the stand-in is a sh script (Windows runs the hook through its cmd launcher and keeps its wider bound, see above)
  it.skipIf(process.platform === "win32")("runs the first turn when the hook runtime's first start is slower than the bound, and still refuses a hook that never posts", async () => {
    const bound = 400;
    process.env.MURAGE_CODEX_HOOK_LIVENESS_MS = String(bound);
    const coldRuntime = (name: string) => {
      const mark = join(scratch, `${name}.started-once`);
      const path = join(scratch, `${name}.sh`);
      writeFileSync(path, `#!/bin/sh\nif [ ! -e '${mark}' ]; then sleep ${(bound * 3) / 1000}; : > '${mark}'; fi\nexec '${process.execPath}' "$@"\n`);
      chmodSync(path, 0o755);
      setHookRuntimeForTests(path);
      return mark;
    };
    onTestFinished(() => setHookRuntimeForTests());
    const sessions = join(scratch, "cold-sessions.log");
    process.env.FAKE_CODEX_SESSION_LOG = sessions;
    const mark = coldRuntime("cold-runtime");
    await recreate();
    const r = await run("t-cold", [{ kind: "shell", id: "c1", command: "echo hi" }], () => ({ behavior: "allow" }));
    expect(r.done).toMatchObject({ ok: true });
    expect(recorder.events.some((e: any) => e.type === "runtime.error" && /pre-execution hook did not report in time/.test(e.message))).toBe(false);
    expect(existsSync(mark)).toBe(true);
    expect(readFileSync(sessions, "utf8").split("\n").filter(Boolean)).toHaveLength(1);
    // the bound itself is unchanged: on a cold runtime a hook that never posts is still refused, at the bound and not before
    process.env.FAKE_CODEX_HOOKS = "dead";
    coldRuntime("cold-runtime-dead");
    await recreate();
    const started = Date.now();
    const dead = await run("t-cold-dead", [], () => null);
    expect(dead.done).toMatchObject({ ok: false, stopReason: "scope_unavailable" });
    expect(recorder.events.find((e) => e.type === "runtime.error")).toMatchObject({ message: expect.stringContaining("pre-execution hook did not report in time") });
    // the cold first start (3x the bound) runs out before turn/start, and the whole bound runs after it (Astra r1 #3)
    expect(Date.now() - started).toBeGreaterThanOrEqual(bound * 3 + bound);
  }, 30_000);

  // Astra BLOCK 2: the turn is held until the hook is proven, so a Codex that carries on past a dead hook never ends a turn cleanly
  it("refuses a turn that completes before the SessionStart proof, and stops a call that starts unproven", async () => {
    process.env.FAKE_CODEX_HOOKS = "dead-runs";
    process.env.MURAGE_CODEX_HOOK_LIVENESS_MS = "400";
    await recreate();
    const quiet = await run("t-dead-quiet", [], () => null);
    expect(quiet.done).toMatchObject({ ok: false, stopReason: "scope_unavailable" });
    expect(recorder.events.find((e: any) => e.type === "runtime.error" && e.turnId === quiet.sent.turnId)).toMatchObject({ message: expect.stringContaining("pre-execution hook did not report in time") });
    await recreate();
    const busy = await run("t-dead-call", [{ kind: "shell", id: "c-dead", command: "echo hi" }], () => null);
    expect(busy.done).toMatchObject({ ok: false });
    expect(recorder.events.some((e: any) => e.type === "item.started" && e.origin === "engine" && e.turnId === busy.sent.turnId)).toBe(false);
  });

  // r6 (a), Rule 68c: one refusal per turn, one way. A proof that lands after the bound, while the interrupt is still pending, revives
  // nothing: the next delivery is denied, the clean completion settles scope_unavailable, and the process is closed with the turn.
  it("keeps a turn refused when the SessionStart proof lands after the bound while turn/interrupt is pending", async () => {
    process.env.MURAGE_CODEX_HOOK_LIVENESS_MS = "400";
    process.env.FAKE_CODEX_LATE_SESSION_PROOF = "1";
    const sessions = join(scratch, "sessions-late.log");
    process.env.FAKE_CODEX_SESSION_LOG = sessions;
    const log = join(scratch, "calls-late.log");
    process.env.FAKE_CODEX_CALL_LOG = log;
    await recreate();
    const warm = { warmIdentity: { botId: "b-late", audience: "owner" as const } };
    const r = await withPendingInterrupt(() => run("t-late", [{ kind: "shell", id: "a1", command: "ls -la", cwd: scratch }], () => ({ behavior: "allow" }), warm));
    expect(r.done).toMatchObject({ ok: false, stopReason: "scope_unavailable" });
    expect(readFileSync(sessions, "utf8")).toContain("SessionStart allow");
    expect(readFileSync(log, "utf8")).toContain("turn/interrupt");
    expect(r.opened).toEqual([]);
    const firstPid = r.dump().pid;
    expect(r.dump().hookLog.find((h: any) => h.id === "a1")).toMatchObject({ verdict: "deny", reason: expect.stringContaining("pre-execution hook did not report in time") });
    expect(recorder.events.find((e: any) => e.type === "runtime.error" && e.turnId === r.sent.turnId)).toMatchObject({ message: expect.stringContaining("pre-execution hook did not report in time") });
    // the refused process is never kept: the next turn on the thread runs on a new one
    delete process.env.FAKE_CODEX_LATE_SESSION_PROOF;
    const next = await run("t-late", [], () => null, { ...warm, resumeCursor: "codex-thread-1" });
    expect(next.done).toMatchObject({ ok: true });
    expect(next.dump().pid).not.toBe(firstPid);
  });

  it("answers a card still open when the turn is refused with a deny, even when the owner allows it", async () => {
    process.env.FAKE_CODEX_INTERRUPT_DELAY_MS = "2500";
    await recreate();
    process.env.FAKE_CODEX_TOOLS = JSON.stringify([
      { kind: "shell", id: "p1", command: "ls -la", cwd: scratch, concurrent: true },
      { kind: "shell", id: "p2", command: "cat /etc/hostname", cwd: scratch, hook: false, delayMs: 1200 },
    ]);
    const dumpPath = join(scratch, "dump-t-pending.json");
    process.env.FAKE_CODEX_DUMP = dumpPath;
    const sent = await instance.adapter.sendTurn({ threadId: "t-pending", text: "go", cwd: scratch, integrations: { agents: AGENTS } } as never);
    const card: any = await recorder.until((e: any) => e.turnId === sent.turnId && e.type === "request.opened");
    expect(card).toMatchObject({ tool: "shell" });
    await recorder.until((e: any) => e.turnId === sent.turnId && e.type === "runtime.error");
    await instance.adapter.respondToRequest("t-pending", card.requestId, { behavior: "allow" } as never);
    const resolved: any = await recorder.until((e: any) => e.type === "request.resolved" && e.requestId === card.requestId);
    expect(resolved.behavior).toBe("deny");
    const done: any = await recorder.until((e: any) => e.type === "turn.completed" && e.turnId === sent.turnId);
    expect(done).toMatchObject({ ok: false, stopReason: "gate_incident" });
    expect(JSON.parse(readFileSync(dumpPath, "utf8")).hookLog.find((h: any) => h.id === "p1")).toMatchObject({ verdict: "deny" });
  });

  it("says the turn stopped as soon as it started when an item started before the refusal, and before it ran anything otherwise", async () => {
    process.env.FAKE_CODEX_HOOKS = "dead";
    process.env.MURAGE_CODEX_HOOK_LIVENESS_MS = "400";
    await recreate();
    const quiet = await run("t-line-quiet", [], () => null);
    expect(quiet.done).toMatchObject({ ok: false, stopReason: "scope_unavailable" });
    expect(recorder.events.find((e: any) => e.type === "runtime.error" && e.turnId === quiet.sent.turnId))
      .toMatchObject({ message: "Codex Test's pre-execution hook did not report in time, so this turn was stopped before it ran anything." });
    process.env.FAKE_CODEX_EARLY_ITEM = "1";
    await recreate();
    const begun = await run("t-line-begun", [], () => null);
    expect(begun.done).toMatchObject({ ok: false, stopReason: "scope_unavailable" });
    expect(recorder.events.find((e: any) => e.type === "runtime.error" && e.turnId === begun.sent.turnId))
      .toMatchObject({ message: "Codex Test's pre-execution hook did not report in time, so this turn was stopped as soon as it started." });
  });

  it("carries the proof on a kept process, and after an incident the next turn waits for a fresh SessionStart", async () => {
    const sessions = join(scratch, "sessions-void.log");
    process.env.FAKE_CODEX_SESSION_LOG = sessions;
    const waits = () => readFileSync(sessions, "utf8").split("\n").filter(Boolean).length;
    await recreate();
    const warm = { warmIdentity: { botId: "b-proof", audience: "owner" as const } };
    const clean = await run("t-carry", [], () => null, warm);
    expect(clean.done).toMatchObject({ ok: true });
    const cleanPid = clean.dump().pid;
    const kept = await run("t-carry", [], () => null, { ...warm, resumeCursor: "codex-thread-1" });
    expect(kept.done).toMatchObject({ ok: true });
    expect(kept.dump().pid).toBe(cleanPid);
    expect(waits()).toBe(1);
    writeFileSync(sessions, "");
    const tripped = await run("t-void", [{ kind: "shell", id: "v1", command: "cat /etc/hostname", cwd: scratch, hook: false }], () => null, warm);
    expect(tripped.done).toMatchObject({ ok: false, stopReason: "gate_incident" });
    const after = await run("t-void", [], () => null, { ...warm, resumeCursor: "codex-thread-1" });
    expect(after.done).toMatchObject({ ok: true });
    expect(waits()).toBe(2);
  });

  // Rule 68c with Rule 67: a call Codex starts before the SessionStart proof ran without the gate. It is an incident: the turn is
  // interrupted and refused with the tripwire line, and the approval request that follows is never allowed.
  it("treats a call that starts before the SessionStart proof as an incident and never allows the approval held behind it", async () => {
    process.env.FAKE_CODEX_MODE = "mcp-elicitation";
    process.env.FAKE_CODEX_SESSION_DELAY_MS = "600";
    process.env.MURAGE_CODEX_HOOK_LIVENESS_MS = "3000";
    const log = join(scratch, "calls-early.log");
    process.env.FAKE_CODEX_CALL_LOG = log;
    const dumpPath = join(scratch, "dump-t-early.json");
    process.env.FAKE_CODEX_DUMP = dumpPath;
    await recreate();
    const sent = await instance.adapter.sendTurn({ threadId: "t-early", text: "go", cwd: scratch, integrations: { agents: AGENTS } } as never);
    const done: any = await recorder.until((e: any) => e.type === "turn.completed" && e.turnId === sent.turnId);
    expect(done).toMatchObject({ ok: false, stopReason: "gate_incident" });
    expect(recorder.events.find((e: any) => e.type === "runtime.error" && e.turnId === sent.turnId))
      .toMatchObject({ message: expect.stringContaining("`ls -la` without Murage's check") });
    expect(readFileSync(log, "utf8")).toContain("turn/interrupt");
    expect(recorder.events.some((e: any) => e.type === "request.opened" && e.turnId === sent.turnId)).toBe(false);
    const decision = existsSync(dumpPath) ? JSON.parse(readFileSync(dumpPath, "utf8")).decision : null;
    expect(JSON.stringify(decision ?? null)).not.toMatch(/accept|allow/);
  });

  // Rule 68c: the proof carries only under the hook configuration it was given under. A changed configuration ends reuse, and the
  // next turn waits for a fresh SessionStart on a new process.
  it("does not carry the proof to a turn whose hook configuration changed", async () => {
    const sessions = join(scratch, "sessions-config.log");
    process.env.FAKE_CODEX_SESSION_LOG = sessions;
    const waits = () => readFileSync(sessions, "utf8").split("\n").filter(Boolean).length;
    await recreate();
    const warm = { warmIdentity: { botId: "b-config", audience: "owner" as const } };
    const first = await run("t-config", [], () => null, warm);
    expect(first.done).toMatchObject({ ok: true });
    expect(waits()).toBe(1);
    const firstPid = first.dump().pid;
    // the hook command names the runtime it runs on: another path to the same runtime is another hook configuration
    const runtime = join(scratch, process.platform === "win32" ? "node-alias.exe" : "node-alias"); // cmd runs only a named executable
    symlinkSync(process.execPath, runtime);
    const realExecPath = process.execPath;
    const info = vi.spyOn(console, "info");
    try {
      process.execPath = runtime;
      expect(process.execPath).toBe(runtime);
      const next = await run("t-config", [], () => null, { ...warm, resumeCursor: "codex-thread-1" });
      expect(next.done).toMatchObject({ ok: true });
      expect(info.mock.calls.map((c) => String(c[0])).filter((line) => line.startsWith("codex dispatch thread=t-config"))).toEqual(["codex dispatch thread=t-config process=spawned reason=hook-config-changed"]);
      expect(next.dump().pid).not.toBe(firstPid);
      expect(waits()).toBe(2);
    } finally {
      process.execPath = realExecPath;
      info.mockRestore();
    }
  });

  // Astra BLOCK 1 (Rule 68a): a gated plan whose scoped home cannot be named is refused before any spawn, never run without its hook
  it("refuses a gated turn when the scoped home resolves to nothing", async () => {
    await create("codex-cli 0.150.0", { codexHome: join(scopedCliHomeRoot("codex"), "no-such-scope") });
    const spawnLog = join(scratch, "spawns-noscope.log");
    process.env.FAKE_CODEX_SPAWN_LOG = spawnLog;
    const r = await run("t-no-scope", [], () => null);
    expect(r.done).toMatchObject({ ok: false, stopReason: "scope_unavailable" });
    expect(existsSync(spawnLog)).toBe(false);
  });

  // T100 a..c
  it("writes the gate into the scoped home only, drops the owner's hooks, and trusts through hooks/list and config/batchWrite", async () => {
    await create();
    // a kept process keeps its env file (03-1: the file goes with the process)
    const r = await run("t-files", [], () => null, { warmIdentity: { botId: "b-files", audience: "owner" } });
    const dump = r.dump();
    const home = dump.env.CODEX_HOME as string;
    expect(home).not.toBe(ownerHome);
    expect(existsSync(join(ownerHome, "hooks.json"))).toBe(false);
    const hooks = JSON.parse(readFileSync(join(home, "hooks.json"), "utf8"));
    expect(hooks.hooks.PreToolUse).toHaveLength(1);
    expect(hooks.hooks.SessionStart).toHaveLength(1);
    // 03-1: the process's own env file, named in its environment, under the scope's hook-env/
    const envFile = dump.env.MURAGE_CODEX_HOOK_ENV as string;
    expect(dirname(envFile)).toBe(join(home, "hook-env"));
    expect(readFileSync(join(home, "hooks.json"), "utf8")).not.toContain(readFileSync(envFile, "utf8").split("TOKEN=")[1]!.trim());
    if (process.platform !== "win32") expect(statSync(envFile).mode & 0o777).toBe(0o600);
    const config = readFileSync(join(home, "config.toml"), "utf8");
    expect(config).toContain('model = "gpt-owner"');
    expect(config).not.toContain("owner = \"hook\"");
    expect(config).not.toContain("trusted_hash = \"sha256:aa\"");
    expect(dump.argv).toEqual(expect.arrayContaining(["features.hooks=true"]));
    expect(JSON.stringify(dump)).not.toContain("bypass_hook_trust");
    const order = calls(dump);
    expect(order.indexOf("hooks/list")).toBeGreaterThan(order.indexOf("initialize"));
    expect(order.indexOf("config/batchWrite")).toBeGreaterThan(order.indexOf("hooks/list"));
    expect(order.lastIndexOf("hooks/list")).toBeGreaterThan(order.indexOf("config/batchWrite"));
    expect(order.lastIndexOf("hooks/list")).toBeLessThan(order.indexOf("thread/start"));
    expect(dump.calls.find((c: any) => c.method === "config/batchWrite").params).toMatchObject({ reloadUserConfig: true, edits: [{ keyPath: "hooks.state", mergeStrategy: "upsert" }] });
    // Rule 74: the pinned non-login shell form and the handed environment, per turn
    expect(dump.argv.join(" ")).toContain("allow_login_shell=false");
    expect(dump.argv.join(" ")).toContain("features.shell_snapshot=false");
    expect(dump.argv.join(" ")).toMatch(/shell_environment_policy\.set=\{[^}]*PAGER="cat"/);
    expect(dump.env.PAGER).toBe("cat");
  });

  // q1024-toolgaps M1 (OPUS :11744 H1, ASTRA :11957), on the real driver: the bot's Tools switches become the agents mount's
  // MURAGE_TOOLS_HIDDEN exactly as index.ts agentsIntegration builds it, the turn is bound, the fake app-server runs the generated hook
  // script, and the hook log holds the words Codex hands the model for a native web call and for the ChatGPT apps web tool. Those words
  // name every web tool the bot still has and never one its switches hide.
  const WEB_SWITCH_ROWS: Array<{ toolsOff: string[]; hidden: string[]; offered: string[] }> = [
    { toolsOff: [], hidden: [], offered: ["web_search", "web_read"] },
    { toolsOff: ["web_search"], hidden: ["web_search"], offered: ["web_read"] },
    { toolsOff: ["web_read"], hidden: ["web_read"], offered: ["web_search"] },
    { toolsOff: ["web_search", "web_read"], hidden: ["web_search", "web_read"], offered: [] },
  ];
  const WEB_CALLS = [
    { site: "native web name", call: { kind: "other", id: "w1", name: "web__run", input: {} } },
    { site: "ChatGPT apps web tool", call: { kind: "mcp", id: "w1", server: "codex_apps", tool: "search_service__web_run", input: {} } },
  ];
  for (const { site, call } of WEB_CALLS) for (const row of WEB_SWITCH_ROWS) {
    it(`q1024-toolgaps M1: ${site}, Tools switches off [${row.toolsOff.join(", ")}]: the model is told only the web tools the bot has`, async () => {
      await create();
      const hiddenSet = hiddenToolNames({}, { id: "bot-web", toolsOff: row.toolsOff });
      expect([...hiddenSet].filter((name) => name.startsWith("web_")).sort()).toEqual([...row.hidden].sort());
      const agents = { ...AGENTS, env: { MURAGE_TOOLS_HIDDEN: JSON.stringify([...hiddenSet]) } };
      const r = await run(`t-web-${site.length}-${row.toolsOff.length}-${row.hidden[0] ?? "none"}`, [call], () => ({ behavior: "deny", message: "no" }), { integrations: { agents } });
      expect(r.done).toMatchObject({ ok: true });
      const w1 = r.dump().hookLog.find((h: any) => h.id === "w1"), told = String(w1?.reason ?? "");
      const named = (tool: string) => new RegExp(`(?<![A-Za-z0-9])${tool}(?![A-Za-z0-9_])`).test(told);
      const wrong = [
        ...row.hidden.filter(named).map((tool) => `names hidden ${tool}`),
        ...row.offered.filter((tool) => !told.includes(`mcp__agents__${tool}`)).map((tool) => `does not offer ${tool}`),
        ...(row.hidden.length && !told.includes("switched off for this bot in Settings (Tools)") ? ["does not say what is switched off"] : []),
      ];
      expect(wrong, `told: ${told}`).toEqual([]);
      expect(w1).toMatchObject({ verdict: "deny" });
      expect(r.opened).toEqual([]);
    });
  }

  // Codex 0.177.3 joins a namespace and its function with no separator in PreToolUse.
  it("runs local Codex lookups and waits without a card at Ask", async () => {
    await create();
    const tools = [
      { name: "clockcurr_time", input: {} },
      { name: "clocksleep", input: { duration_ms: 1 } },
      { name: "list_agent_models", input: {} },
      { name: "tool_search", input: { query: "sample" } },
      { name: "collaborationlist_agents", input: {} },
      { name: "collaborationwait_agent", input: { timeout_ms: 10000 } },
    ];
    const r = await run("local-tools", tools.map(t => ({ ...t, id: t.name, kind: "other" })),
      () => ({ behavior: "deny" }), { integrations: { agents: AGENTS } });
    expect(r.done).toMatchObject({ ok: true });
    expect(r.opened).toEqual([]);
    expect(r.dump().hookLog).toMatchObject(tools.map(({ name }) => ({ name, verdict: "allow" })));
  });

  it("asks once per Codex resource or helper action and returns the owner's answer", async () => {
    await create();
    const tools = [
      { name: "list_mcp_resources", input: { server: "agents" } },
      { name: "list_mcp_resource_templates", input: {} },
      { name: "read_mcp_resource", input: { server: "agents", uri: "fixture://note" } },
      { name: "collaborationspawn_agent", input: { message: "inspect" } },
      { name: "collaborationsend_message", input: { target: "helper", message: "status" } },
      { name: "collaborationfollowup_task", input: { target: "helper", message: "continue" } },
      { name: "collaborationinterrupt_agent", input: { target: "helper" } },
    ];
    const r = await run("owner-tools", tools.map(t => ({ ...t, id: t.name, kind: "other" })),
      (_, i) => i === 0 ? { behavior: "allow" } : { behavior: "deny", message: "private answer" }, { integrations: { agents: AGENTS } });
    expect(r.done).toMatchObject({ ok: true });
    expect(r.opened.map(e => e.toolCall)).toEqual(tools);
    expect(r.dump().hookLog).toMatchObject(tools.map(({ name }, i) => i === 0 ? { name, verdict: "allow" }
      : { name, verdict: "deny", reason: HOOK_DENY_REASONS["deny.owner"] }));
  });

  it("explains unsupported Codex calls without echoing their contents or granting a clock lookalike", async () => {
    await create();
    const names = ["clockcurr_time_extra", "clock__curr_time", "clocksleepmore", "unknown_tool",
      "request_user_input", "request_user_input_async", "send_message_to_user_async"];
    const r = await run("unsupported", names.map(name => ({ kind: "other", name, id: name, input: { text: "private input" } })),
      () => ({ behavior: "allow" }), { integrations: { agents: AGENTS } });
    expect(r.done).toMatchObject({ ok: true });
    expect(r.opened).toEqual([]);
    expect(r.dump().hookLog).toMatchObject(names.map(name => ({ name, verdict: "deny", reason: "Murage does not know this tool" })));
  });

  // T86 and T103, Codex half
  it("an unbound turn that mounts agents is refused before any launch, so a mounted Codex gate turn is always a bound one (this suite binds every turn that does not state releaseBinding: null)", async () => {
    await create();
    await expect(instance.adapter.sendTurn({ threadId: "t-unbound-agents", text: "hi", cwd: scratch, releaseBinding: null, integrations: { agents: AGENTS } } as never))
      .rejects.toThrow("MEMORY_CONTEXT_REVOKED");
    expect(recorder.events.some((e: any) => e.type === "turn.started")).toBe(false);
  });

  // design r4 5.4, MAIN-RULING :19822 (11): a project turn at "Ask before every change": an apply_patch inside the folder, which the hook
  // otherwise allows unasked (own workspace), is an ask through request.opened
  it("Ask before every change: an apply_patch inside the folder asks", async () => {
    await create();
    const r = await run("t-ask-every", [{ kind: "apply_patch", id: "a1", cwd: scratch, patch: ["*** Begin Patch", "*** Add File: plan.md", "+hi", "*** End Patch"].join("\n") }],
      () => ({ behavior: "deny", message: "no" }), { askEveryChange: true });
    expect(r.opened.map((e) => ({ requestType: e.requestType, tool: e.tool }))).toEqual([{ requestType: "permission", tool: "edit" }]);
  });

  it("turns each delivery into the decision Rule 68e gives it, as an ordinary ask through request.opened", async () => {
    await create();
    writeFileSync(join(scratch, ".env"), "KEY=1");
    const patch = (...body: string[]) => ["*** Begin Patch", ...body, "*** End Patch"].join("\n");
    const tools = [
      { kind: "update_plan", id: "c1" },
      { kind: "view_image", id: "c2", input: { path: ".env" }, cwd: scratch },
      { kind: "other", id: "c3", name: "web_fetch", input: { url: "https://x.test" } },
      { kind: "shell", id: "c4", command: "ls -la", cwd: scratch },
      { kind: "apply_patch", id: "c5", cwd: scratch, patch: patch("*** Add File: notes.txt", "+hi") },
      { kind: "apply_patch", id: "c6", cwd: scratch, patch: patch("*** Add File: ../outside.txt", "+hi") },
      { kind: "mcp", id: "c7", server: "agents", tool: "list_bots", input: {} },
      { kind: "mcp", id: "c8", server: "agents", tool: "publish_site", input: { site: "x" } },
      { kind: "shell", id: "c9", cwd: scratch },
    ];
    const r = await run("t-table", tools, (e) => (e.tool === "shell" && e.toolCall?.input ? { behavior: "allow" } : { behavior: "deny", message: "no" }), { integrations: { agents: AGENTS } });
    expect(r.done).toMatchObject({ ok: true });
    const verdicts = Object.fromEntries(r.dump().hookLog.map((h: any) => [h.id, h]));
    // answered by Murage with no card
    expect(verdicts.c1).toMatchObject({ name: "update_plan", verdict: "allow" });
    // A bound unknown denial now has its own fixed frame, still independent of the call's contents.
    expect(verdicts.c3).toMatchObject({ name: "web_fetch", verdict: "deny", reason: "Murage does not know this tool" });
    expect(verdicts.c5).toMatchObject({ name: "apply_patch", verdict: "allow" });
    expect(verdicts.c7).toMatchObject({ name: "mcp__agents__list_bots", verdict: "allow" });
    // asked: view_image of .env, the command, the patch that leaves the project, an own tool outside the unasked rows, a command with no command
    expect(r.opened.map((e) => e.tool)).toEqual(["view_image", "shell", "edit", "publish_site", "shell"]);
    expect(verdicts.c2.verdict).toBe("deny");
    expect(verdicts.c4.verdict).toBe("allow");
    expect(verdicts.c6.verdict).toBe("deny");
    expect(verdicts.c8.verdict).toBe("deny");
    const [, shell, edit, own, missing] = r.opened;
    expect(shell).toMatchObject({ requestType: "permission", toolEngine: "codex", toolCall: { name: "shell", input: { command: "ls -la", cwd: scratch } } });
    expect(shell.mcpMounts).toEqual(expect.arrayContaining([expect.objectContaining({ engineName: "agents", mountId: "own:agents", provenance: "own" })]));
    // F12: the handed map with the pins and the absence set, from the delivery's cwd
    expect(shell.execEnv.unread).toBeUndefined();
    {
      expect(shell.execEnv).toMatchObject({ cwd: scratch, env: { PAGER: "cat", GIT_TERMINAL_PROMPT: "0" } });
      expect(shell.execEnv.absent).toEqual(expect.arrayContaining(["PYTHONINSPECT", "BASH_ENV"]));
    }
    expect(shell.execEnv.env.PYTHONINSPECT).toBeUndefined();
    expect(edit).toMatchObject({ tool: "edit", toolCall: { name: "edit", input: { paths: ["../outside.txt"] } } });
    // where it lands, placed from the delivery's own folder, which the partition and the writer roots read
    expect(edit.filePaths).toEqual([resolve(realpathSync(scratch), "../outside.txt")]);
    expect(own).toMatchObject({ tool: "publish_site", toolCall: { name: "mcp__agents__publish_site", input: { site: "x" } } });
    // F5: a command that never arrived is stated missing and never replaced
    expect(missing).toMatchObject({ tool: "shell", toolInputMissing: "command", toolCall: { name: "shell" } });
    expect(missing.toolCall).not.toHaveProperty("input");
    // the calls that ran: the allowed ones started, the denied ones never did
    const started = recorder.events.filter((e: any) => e.type === "item.started" && e.origin === "engine").map((e: any) => e.itemId);
    expect(started).toEqual(expect.arrayContaining(["c4", "c5", "c7"]));
    expect(started).not.toEqual(expect.arrayContaining(["c6"]));
    expect(started).not.toEqual(expect.arrayContaining(["c8"]));
  });

  // Rule 68e: the verdict mapping, narrowing denials and the one counter
  it("delivers a narrowing denial as the deny reason and raises the card on the third identical one", async () => {
    await create();
    process.env.FAKE_CODEX_TOOLS = JSON.stringify([1, 2, 3].map((n) => ({ kind: "shell", id: `n${n}`, command: "find / -name x", cwd: scratch })));
    process.env.FAKE_CODEX_DUMP = join(scratch, "dump-narrow.json");
    const sent = await instance.adapter.sendTurn({ threadId: "t-narrow", text: "go", cwd: scratch, releaseBinding: null } as never);
    const seen = new Set<string>();
    const next = async () => (await recorder.until((e: any) => e.turnId === sent.turnId && e.type === "request.opened" && !seen.has(e.requestId))) as any;
    for (const n of [1, 2]) {
      const e = await next();
      seen.add(e.requestId);
      expect(await instance.adapter.respondToRequest("t-narrow", e.requestId, { behavior: "deny", message: `search a folder (${n})`, source: "narrow" } as never)).toBe("rejected");
    }
    const third = await next();
    seen.add(third.requestId);
    // not delivered: the ask stays pending as the owner's card
    expect(await instance.adapter.respondToRequest("t-narrow", third.requestId, { behavior: "deny", message: "search a folder (3)", source: "narrow" } as never)).toBe("card");
    expect(await instance.adapter.respondToRequest("t-narrow", third.requestId, { behavior: "allow" })).toBe("allowed-once");
    await recorder.until((e: any) => e.type === "turn.completed" && e.turnId === sent.turnId);
    const log = JSON.parse(readFileSync(join(scratch, "dump-narrow.json"), "utf8")).hookLog;
    expect(log.map((h: any) => [h.id, h.verdict])).toEqual([["n1", "deny"], ["n2", "deny"], ["n3", "allow"]]);
    expect(log[0].reason).toBe("search a folder (1)");
  });

  it("NOLIMITS-CODEX-EDIT: a native file-change approval (no hook on this build) files the edit it announced", async () => {
    setCodexFloorsForTests({ retired: [0, 200, 0], gate: [0, 300, 0] });
    await create();
    const outside = join(scratch, "..", "sibling", "notes.md");
    const r = await run("t-native-edit", [{ kind: "apply_patch", id: "n1", patch: `*** Begin Patch\n*** Add File: ${outside}\n+x\n*** End Patch`, escalate: true }]);
    expect(r.opened).toHaveLength(1);
    expect(r.opened[0]).toMatchObject({ tool: "edit", summary: outside, filePaths: [resolve(realpathSync(scratch), "..", "sibling", "notes.md")], toolCall: { name: "edit", input: { paths: [outside] } } });
    expect(r.opened[0].toolInputMissing).toBeUndefined();
  });

  // NOLIMITS v1 1.0.19 A4 (U8): the fileChange item carries its changes, so a write on a marked turn registers its path (the
  // server judges the item exactly as index.ts does: noteToolStartOutside on the item.started event) and a fresh chat's read Matches
  // NOLIMITS 1.0.18 envfix (Astra acct5 r1 H4): Codex keeps the shell's own folder on the item (input.cwd); the server judges
  // the item.started event as index.ts does, and the scan's disk hooks are built in THAT folder, not the turn's
  it("NOLIMITS 1.0.18 envfix H4: a shell item's own folder builds the scan's disk hooks (a bunfig.toml there marks bun)", async () => {
    setCodexFloorsForTests({ retired: [0, 200, 0], gate: [0, 300, 0] });
    await create();
    const p = mkdtempSync(join(tmpdir(), "codex-h4-"));
    writeFileSync(join(p, "bunfig.toml"), "preload = ['./hook.ts']\n");
    expect(wireOutsideStore(fileOutsideStore(join(scratch, "outside-state.jsonl")))).toBe(true);
    try {
      beginOutsideTurn("t-h4", "codex-gate", undefined, false);
      await run("t-h4", [{ kind: "shell", id: "h4", command: "bun app.ts", cwd: p }]);
      const started = recorder.events.find((e: any) => e.type === "item.started" && e.itemId === "h4") as any;
      expect(started).toMatchObject({ origin: "engine", input: { command: "bun app.ts", cwd: p } });
      // the fake app-server's spawn env can turn the env relief off (engineEnvDenied marks every interpreter text, on base
      // too, which made this row pass on 73d6335ec): cleared, so only the folder the call names decides
      forgetEngineEnv();
      noteEnginePath("t-h4", process.env.PATH);
      noteToolStartOutside("t-h4", started, scratch);
      expect(turnOutsideRead("t-h4")).toBe("interpreter");
      // control: the same call naming the turn's own folder (no bunfig.toml there) stays clean
      beginOutsideTurn("t-h4-turn", "codex-gate", undefined, false);
      noteEnginePath("t-h4-turn", process.env.PATH);
      noteToolStartOutside("t-h4-turn", { ...started, input: { ...started.input, cwd: scratch } }, scratch);
      expect(turnOutsideRead("t-h4-turn")).toBeNull();
    } finally {
      forgetOutsideState();
    }
  });

  it("NOLIMITS 1.0.19 U8: a fileChange on a marked turn registers its path; a fresh chat reading it marks downloaded file", async () => {
    setCodexFloorsForTests({ retired: [0, 200, 0], gate: [0, 300, 0] });
    await create();
    const out = join(scratch, "out.md");
    writeFileSync(out, "x\n");
    expect(wireOutsideStore(fileOutsideStore(join(scratch, "outside-state.jsonl")))).toBe(true);
    try {
      beginOutsideTurn("t-u8", "codex-gate", undefined, false);
      markTurnOutside("t-u8", "web page");
      await run("t-u8", [{ kind: "apply_patch", id: "u8", patch: `*** Begin Patch\n*** Update File: ${out}\n+y\n*** End Patch`, escalate: true }]);
      const started = recorder.events.find((e: any) => e.type === "item.started" && e.itemId === "u8") as any;
      expect(started).toMatchObject({ origin: "engine", input: { changes: [{ path: out }] }, callKey: "u8" });
      noteToolStartOutside("t-u8", started, scratch);
      beginOutsideTurn("t-u8-fresh", "codex-gate", undefined, false);
      // Isolate file provenance from the fake app-server's launch environment, as in the H4 row above.
      // The environment guard is covered separately; it must not mask the downloaded-file assertion.
      forgetEngineEnv();
      // a fresh chat's engine is spawned (spawnCli notes its PATH for the thread) before any of its tools is judged
      // pnpm's inherited PATH can contain inaccessible host-only directories in an isolated container.
      // This provenance fixture uses the system reader, not an unresolved or workspace-local executable.
      const read = process.platform === "win32" ? "type" : "cat";
      noteEnginePath("t-u8-fresh", process.platform === "win32" ? scratch : "/usr/bin:/bin");
      noteToolStartOutside("t-u8-fresh", { origin: "engine", title: read, toolIdentity: { name: "shell" }, input: { command: `${read} "${out}"` } }, scratch);
      expect(turnOutsideRead("t-u8-fresh"), JSON.stringify({ env: engineEnvDenied(), reason: scanFailClosed.reason, branches: scanFailClosed.interpreterBranches })).toBe("downloaded file");
    } finally {
      forgetOutsideState();
    }
  });

  it("NOLIMITS-CODEX-EDIT: a native file-change approval nothing announced stays a card that says what it lacks", async () => {
    setCodexFloorsForTests({ retired: [0, 200, 0], gate: [0, 300, 0] });
    process.env.FAKE_CODEX_MODE = "approval";
    process.env.FAKE_CODEX_APPROVAL = JSON.stringify({ method: "item/fileChange/requestApproval", params: { itemId: "ghost", reason: "needs to write" } });
    await create();
    await instance.adapter.sendTurn({ threadId: "t-native-unread", text: "go", cwd: scratch } as never);
    const opened = await recorder.until((e) => e.type === "request.opened");
    expect(opened).toMatchObject({ tool: "edit", toolInputMissing: "changes" });
    expect((opened as { toolCall?: unknown }).toolCall).toBeUndefined();
    await instance.adapter.respondToRequest("t-native-unread", opened.requestId!, { behavior: "deny" });
    await recorder.until((e) => e.type === "turn.completed");
    delete process.env.FAKE_CODEX_APPROVAL;
  });

  it("answers a call that reaches the approval path after the hook with the hook's decision, one card", async () => {
    await create();
    const r = await run("t-once", [{ kind: "shell", id: "e1", command: "pip install x", cwd: scratch, escalate: true }]);
    expect(r.done).toMatchObject({ ok: true });
    expect(r.opened).toHaveLength(1);
    expect(r.dump().decision).toMatchObject({ decision: "accept" });
    // a hook deny is final on the approval path too: nothing runs and nothing asks again
    const denied = await run("t-once-deny", [{ kind: "shell", id: "e2", command: "pip install y", cwd: scratch, escalate: true, runAnyway: true }], () => ({ behavior: "deny" }));
    expect(denied.opened).toHaveLength(1);
  });

  it("keeps the gate on a retained app-server: one handshake, one token per child, and every call still asked", async () => {
    const log = join(scratch, "calls-warm.log");
    process.env.FAKE_CODEX_CALL_LOG = log;
    await create();
    const warm = { warmIdentity: { botId: "b-warm", audience: "owner" as const } };
    const tools = [{ kind: "shell", id: "w1", command: "ls", cwd: scratch }]; // the SAME tools both turns: the warm key's env must not change
    const first = await run("t-warm", tools, () => ({ behavior: "allow" }), warm);
    expect(first.opened.map((e) => e.tool)).toEqual(["shell"]);
    const firstPid = first.dump().pid;
    const home = first.dump().env.CODEX_HOME as string;
    const envFile = first.dump().env.MURAGE_CODEX_HOOK_ENV as string;
    expect(dirname(envFile)).toBe(join(home, "hook-env"));
    const tokenOne = readFileSync(envFile, "utf8");
    let tokenTwo = "";
    // Rev 8: a retained child's canonical env bytes and expected hash stay
    // fixed; generation checks and stale-turn denial bind each delivery.
    const second = await run("t-warm", tools, () => {
      tokenTwo = readFileSync(envFile, "utf8");
      return { behavior: "deny" };
    }, { ...warm, resumeCursor: "codex-thread-1" });
    expect(second.done).toMatchObject({ ok: true });
    expect(second.opened.map((e) => e.tool)).toEqual(["shell"]);
    expect(second.dump().hookLog.at(-1)).toMatchObject({ id: "w1", verdict: "deny" });
    expect(second.dump().pid).toBe(firstPid); // real reuse, under the real settle probe
    expect(second.dump().env.MURAGE_CODEX_HOOK_ENV).toBe(envFile);
    expect(second.dump().env.MURAGE_CODEX_HOOK_ENV_SHA256).toBe(first.dump().env.MURAGE_CODEX_HOOK_ENV_SHA256);
    expect(tokenTwo).toMatch(/TOKEN=/);
    expect(tokenTwo).toBe(tokenOne);
    expect(createHash("sha256").update(tokenTwo).digest("hex")).toBe(second.dump().env.MURAGE_CODEX_HOOK_ENV_SHA256);
    const handshakes = readFileSync(log, "utf8").split("\n").filter((l) => l.startsWith(`${first.dump().pid} `) && l.endsWith(" initialize"));
    expect(handshakes).toHaveLength(1);
  });

  // F4 design 2a (Astra r1 #2): a Stop before SessionStart is the user's Stop, never a refused turn
  it("F5b: Stop during the unanswered turn/start on a gated process before SessionStart => cancelled at once, no error card", async () => {
    process.env.FAKE_CODEX_HOOKS = "dead";
    process.env.FAKE_CODEX_TURNSTART_SILENT = "plain";
    process.env.MURAGE_CODEX_HOOK_LIVENESS_MS = "8000";
    const log = join(scratch, "calls-f5b.log");
    process.env.FAKE_CODEX_CALL_LOG = log;
    try {
      await create();
      const sent = await instance.adapter.sendTurn({ threadId: "t-f5b", text: "go", cwd: scratch, integrations: { agents: AGENTS } } as never);
      const end = Date.now() + 5_000;
      while (!(existsSync(log) && readFileSync(log, "utf8").includes(" turn/start")) && Date.now() < end) await new Promise((r) => setTimeout(r, 20));
      const stoppedAt = Date.now();
      await instance.adapter.interruptTurn("t-f5b");
      const done: any = await recorder.until((e: any) => e.type === "turn.completed" && e.turnId === sent.turnId);
      expect(done).toMatchObject({ ok: true, stopReason: "cancelled" });
      expect(Date.now() - stoppedAt).toBeLessThan(4_000);
      expect(recorder.events.some((e: any) => e.type === "runtime.error" && e.turnId === sent.turnId)).toBe(false);
    } finally {
      delete process.env.FAKE_CODEX_TURNSTART_SILENT;
    }
  }, 20_000);

  // B13 (Fable r1, Astra): a Stop during the wider hooks/list wait is the user's Stop: cancelled at once, no card, no relaunch
  it("F5c: Stop during the long hooks/list wait => cancelled at once, no error card, no relaunch, no thread/start", async () => {
    // a 2 s first bound and a 6 s wider one: a Stop that only landed at the bound would take ~6 s, not well under 2.5 s
    process.env.MURAGE_CODEX_HOOKS_LIST_MS = "2000";
    process.env.FAKE_CODEX_HOOKS_DELAY_MS = "30000";
    const log = join(scratch, "calls-f5c.log");
    process.env.FAKE_CODEX_CALL_LOG = log;
    await recreate("codex-cli 0.164.0");
    const sent = await instance.adapter.sendTurn({ threadId: "t-f5c", text: "go", cwd: scratch, integrations: { agents: AGENTS } } as never);
    // the wait line opens when the first bound runs out: the driver is inside the wider wait now
    const chip: any = await recorder.until((e: any) => e.turnId === sent.turnId && e.type === "item.started" && String(e.itemId).startsWith("hooks-"));
    const stoppedAt = Date.now();
    await instance.adapter.interruptTurn("t-f5c");
    const done: any = await recorder.until((e: any) => e.type === "turn.completed" && e.turnId === sent.turnId);
    expect(done).toMatchObject({ ok: true, stopReason: "cancelled" });
    expect(Date.now() - stoppedAt).toBeLessThan(2_500);
    // Astra r2: the wait line is closed on the Stop path too, so no working dots outlive the turn
    await recorder.until((e: any) => e.type === "item.completed" && e.itemId === chip.itemId);
    const mine = recorder.events.filter((e: any) => e.turnId === sent.turnId);
    expect(mine.some((e: any) => e.type === "runtime.error")).toBe(false);
    expect(mine.some((e: any) => e.type === "turn.retrying")).toBe(false);
    const methods = readFileSync(log, "utf8").split("\n").filter(Boolean).map((line) => line.split(" ")[1]);
    expect(methods).not.toContain("thread/start");
    expect(methods).not.toContain("turn/start");
  }, 20_000);

  // STOP-NONACP: a Stop while the hook gate listens (before the engine is spawned) spawned the engine and wrote `initialize` anyway
  it("STOP-NONACP: a Stop during the hook gate's listen spawns no engine and writes no initialize: the stopped pair", async () => {
    const log = join(scratch, "calls-prestop-gate.log");
    process.env.FAKE_CODEX_CALL_LOG = log;
    await recreate("codex-cli 0.164.0");
    const realListen = CodexHookGate.prototype.listen;
    const spy = vi.spyOn(CodexHookGate.prototype, "listen").mockImplementation(async function (this: CodexHookGate) {
      await instance.adapter.interruptTurn("t-prestop-gate");
      return realListen.call(this);
    });
    try {
      const sent = await instance.adapter.sendTurn({ threadId: "t-prestop-gate", text: "go", cwd: scratch, integrations: { agents: AGENTS } } as never);
      const done: any = await recorder.until((e: any) => e.type === "turn.completed" && e.turnId === sent.turnId);
      expect(done).toMatchObject({ ok: true, stopReason: "cancelled" });
      expect(spy).toHaveBeenCalled();
      await new Promise((resolve) => setTimeout(resolve, 300));
      const lines = existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(Boolean).map((l) => l.split(" ") as [string, string]) : [];
      const listers = new Set(lines.filter(([, m]) => m === "model/list").map(([pid]) => pid));
      // no engine process wrote `initialize` for the turn (the model-list refresh process also initializes, and lists models)
      expect(lines.filter(([pid, m]) => m === "initialize" && !listers.has(pid))).toEqual([]);
      expect(lines.filter(([, m]) => m === "thread/start" || m === "thread/resume" || m === "turn/start")).toEqual([]);
      expect(recorder.events.some((e: any) => e.turnId === sent.turnId && e.type === "runtime.error")).toBe(false);
    } finally { spy.mockRestore(); delete process.env.FAKE_CODEX_CALL_LOG; }
  }, 20_000);

  it("STOP-NONACP: a Stop during the hook gate's listen, then the listen rejects: still the stopped pair", async () => {
    await recreate("codex-cli 0.164.0");
    const spy = vi.spyOn(CodexHookGate.prototype, "listen").mockImplementation(async function (this: CodexHookGate) {
      await instance.adapter.interruptTurn("t-prestop-gate-rej");
      throw new Error("listen failed");
    });
    try {
      const sent = await instance.adapter.sendTurn({ threadId: "t-prestop-gate-rej", text: "go", cwd: scratch, integrations: { agents: AGENTS } } as never);
      const done: any = await recorder.until((e: any) => e.type === "turn.completed" && e.turnId === sent.turnId);
      expect(done).toMatchObject({ ok: true, stopReason: "cancelled" });
      expect(recorder.events.filter((e: any) => e.turnId === sent.turnId).map((e: any) => e.type)).toEqual(["turn.started", "turn.completed"]);
    } finally { spy.mockRestore(); }
  }, 20_000);

  // STOP-NONACP r2 (a): after a retry the active entry is a later attempt's handle, so the thread stayed busy once the relaunch ended on a Stop
  it("STOP-NONACP: a Stop during a relaunch's setup frees the thread: the next send is not refused as already running", async () => {
    process.env.FAKE_CODEX_LAUNCH_CRASHES = "1";
    process.env.FAKE_CODEX_STATE = join(scratch, "launch-crash-prestop-retry");
    process.env.FAKE_CODEX_RETRY_SCALE = "0.001";
    await create();
    const realScope = scopedHome.awaitScopeStart;
    let calls = 0;
    const spy = vi.spyOn(scopedHome, "awaitScopeStart").mockImplementation(async (...args: any[]) => {
      calls++;
      if (calls === 2) { void instance.adapter.interruptTurn("t-prestop-retry").catch(() => {}); await new Promise((resolve) => setTimeout(resolve, 50)); }   // the relaunch's setup
      return (realScope as any)(...args);
    });
    try {
      const first = await instance.adapter.sendTurn({ threadId: "t-prestop-retry", text: "go", cwd: scratch });
      const done: any = await recorder.until((e: any) => e.type === "turn.completed" && e.turnId === first.turnId);
      expect(done).toMatchObject({ ok: true, stopReason: "cancelled" });
      expect(calls).toBeGreaterThanOrEqual(2);
      expect(instance.adapter.hasSession("t-prestop-retry")).toBe(false);
      spy.mockRestore();
      const second = await instance.adapter.sendTurn({ threadId: "t-prestop-retry", text: "again", cwd: scratch });   // pre-fix: throws "already running"
      await recorder.until((e: any) => e.type === "session.started" && e.turnId === second.turnId);   // the fake engine then waits on an approval: the turn is live
      expect(instance.adapter.hasSession("t-prestop-retry")).toBe(true);
      await instance.adapter.interruptTurn("t-prestop-retry");
      expect(await recorder.until((e: any) => e.type === "turn.completed" && e.turnId === second.turnId)).toMatchObject({ ok: true, stopReason: "cancelled" });
    } finally { spy.mockRestore(); delete process.env.FAKE_CODEX_LAUNCH_CRASHES; delete process.env.FAKE_CODEX_STATE; delete process.env.FAKE_CODEX_RETRY_SCALE; }
  }, 20_000);

  // STOP-NONACP: a dispose before the slot (CLOSE-STOP-1014: ends as the engine closing, never the owner's Stop; the listeners are cleared by then, so only the engine's calls are observable)
  it("STOP-NONACP: a dispose before the dispatch slot launches no engine and writes no prompt", async () => {
    const log = join(scratch, "calls-predispose.log");
    process.env.FAKE_CODEX_CALL_LOG = log;
    try {
      await create();
      const sending = instance.adapter.sendTurn({ threadId: "t-predispose", text: "go", cwd: scratch });
      const closing = instance.dispose();
      await sending.catch(() => {});
      await closing.catch(() => {});
      await new Promise((resolve) => setTimeout(resolve, 500));
      const methods = existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(Boolean).map((l) => l.split(" ")[1]) : [];
      expect(methods.filter((m) => m === "thread/start" || m === "thread/resume" || m === "turn/start")).toEqual([]);
      expect(instance.adapter.hasSession("t-predispose")).toBe(false);
    } finally { delete process.env.FAKE_CODEX_CALL_LOG; }
  }, 20_000);

  // F4 design 2c (03-1): two conversations of one bot, each with its own app-server, each hook reaching its own turn
  it("F11: two concurrent conversations of one gated bot => each process's hook reads its own socket and token, and each approval lands on its own turn", async () => {
    process.env.FAKE_CODEX_SESSION_DELAY_MS = "600";
    await create();
    process.env.FAKE_CODEX_TOOLS = JSON.stringify([{ kind: "shell", id: "c1", command: "ls", cwd: scratch }]);
    const warm = { warmIdentity: { botId: "b-pair", audience: "owner" as const } };
    const [a, b] = await Promise.all(["t-pair-a", "t-pair-b"].map((threadId) =>
      instance.adapter.sendTurn({ threadId, text: "go", cwd: scratch, integrations: { agents: AGENTS }, ...warm } as never)));
    const answered = new Set<string>();
    const settled = new Map<string, any>();
    const own = new Map<string, string>([[a!.turnId, "t-pair-a"], [b!.turnId, "t-pair-b"]]);
    while (settled.size < 2) {
      const e: any = await recorder.until((ev: any) => own.has(ev.turnId) && ((ev.type === "request.opened" && !answered.has(ev.requestId)) || (ev.type === "turn.completed" && !settled.has(ev.turnId))));
      if (e.type === "turn.completed") { settled.set(e.turnId, e); continue; }
      answered.add(e.requestId);
      expect(await instance.adapter.respondToRequest(own.get(e.turnId)!, e.requestId, { behavior: "allow" })).toBe("allowed-once");
    }
    expect(settled.get(a!.turnId)).toMatchObject({ ok: true });
    expect(settled.get(b!.turnId)).toMatchObject({ ok: true });
    const opened = recorder.events.filter((e: any) => e.type === "request.opened" && own.has(e.turnId)) as any[];
    expect(opened.map((e) => own.get(e.turnId)).sort()).toEqual(["t-pair-a", "t-pair-b"]);
  }, 30_000);

  // F4 design 2a (Astra r2 #1): Stop revokes the turn's authority before the kill is awaited
  it("F20: Stop with a held kill while a PreToolUse decision is pending => the pending call is denied, a fresh delivery is refused, a late approval answer is ignored", async () => {
    await create();
    process.env.FAKE_CODEX_TOOLS = JSON.stringify([{ kind: "shell", id: "s1", command: "ls", cwd: scratch }, { kind: "shell", id: "s2", command: "pwd", cwd: scratch }]);
    const dumpPath = join(scratch, "dump-f20.json");
    process.env.FAKE_CODEX_DUMP = dumpPath;
    const sent = await instance.adapter.sendTurn({ threadId: "t-f20", text: "go", cwd: scratch, releaseBinding: null } as never);
    const opened: any = await recorder.until((e: any) => e.type === "request.opened" && e.turnId === sent.turnId);
    const kill = vi.spyOn(procs, "killCliTree").mockImplementation(() => {});
    const confirm = vi.spyOn(procs, "awaitCliTreeStopped").mockResolvedValue(false);
    try {
      await expect(instance.adapter.interruptTurn("t-f20")).rejects.toThrow(/still pending/);
      expect(await instance.adapter.respondToRequest("t-f20", opened.requestId, { behavior: "allow" })).toBe("unavailable");
      const end = Date.now() + 8_000;
      const log = () => { try { return JSON.parse(readFileSync(dumpPath, "utf8")).hookLog as any[]; } catch { return []; } };
      while (log().length < 2 && Date.now() < end) await new Promise((r) => setTimeout(r, 25));
      expect(log().find((h) => h.id === "s1")).toMatchObject({ verdict: "deny" });
      // the refused delivery is the script's printed deny with a clean exit (U18: the one form every Windows shell keeps)
      expect(log().find((h) => h.id === "s2")).toMatchObject({ verdict: "deny", reason: expect.stringContaining("Murage blocked this call") });
      expect(recorder.events.some((e: any) => e.type === "request.opened" && e.turnId === sent.turnId && e.requestId !== opened.requestId)).toBe(false);
    } finally {
      kill.mockRestore();
      confirm.mockRestore();
      await instance.adapter.interruptTurn("t-f20").catch(() => {});
    }
  }, 30_000);

  // Rule 67
  it("stops the turn when Codex starts a call the hook never reached, and carries the line to the next turn", async () => {
    const log = join(scratch, "calls-trip.log");
    process.env.FAKE_CODEX_CALL_LOG = log;
    await create();
    const r = await run("t-trip", [{ kind: "shell", id: "x1", command: "cat /etc/hostname", cwd: scratch, hook: false }], () => null);
    const line = "Codex ran `cat /etc/hostname` without Murage's check; the turn was stopped";
    expect(r.done).toMatchObject({ ok: false, stopReason: "gate_incident" });
    expect(recorder.events.find((e: any) => e.type === "runtime.error")).toMatchObject({ message: line });
    expect(readFileSync(log, "utf8")).toContain("turn/interrupt");
    expect(r.dump().interrupted).toBe(true);
    await flushDecisionLog(DATA_DIR);
    // GrokBuild case 19: the decision row names the tool, never the command (the live error above still shows it)
    const decisions = readFileSync(join(DATA_DIR, "decisions.ndjson"), "utf8");
    expect(decisions).not.toContain("cat /etc/hostname");
    const rows = decisions.split("\n").filter(Boolean).map((l) => JSON.parse(l)).filter((row) => row.threadId === "t-trip" && row.source === "observed");
    expect(rows.at(-1)).toMatchObject({ threadId: "t-trip", tool: "shell", summary: "shell", source: "observed", decision: "auto-denied" });
    // the next turn re-runs the handshake on a fresh process and its prompt carries the line
    writeFileSync(log, "");
    const next = await run("t-trip", [], () => null);
    expect(next.done).toMatchObject({ ok: true });
    const turnStart = next.dump().calls.find((c: any) => c.method === "turn/start");
    expect(turnStart.params.input[0].text.startsWith(line)).toBe(true);
    expect(readFileSync(log, "utf8").split("\n").filter((l) => l.endsWith(" hooks/list")).length).toBeGreaterThanOrEqual(1);
    // and only that turn
    const third = await run("t-trip", [], () => null);
    expect(third.dump().calls.find((c: any) => c.method === "turn/start").params.input[0].text).not.toContain("without Murage's check");
  });

  it("stops the turn when Codex runs a call the hook denied", async () => {
    await create();
    const r = await run("t-denied-ran", [{ kind: "shell", id: "d1", command: "rm -rf build", cwd: scratch, runAnyway: true }], () => ({ behavior: "deny" }));
    expect(r.done).toMatchObject({ ok: false, stopReason: "gate_incident" });
    expect(recorder.events.find((e: any) => e.type === "runtime.error")).toMatchObject({ message: expect.stringContaining("rm -rf build") });
  });

  it("keeps the tripwire off a turn that is not gated", async () => {
    await create("codex-cli 0.147.0");
    const r = await run("t-legacy-free", [{ kind: "shell", id: "l1", command: "ls", cwd: scratch, hook: false }], () => null);
    expect(r.done).toMatchObject({ ok: true });
    expect(r.dump().calls.map((c: any) => c.method)).not.toContain("hooks/list");
  });

  // The coordinator's regression proof: nothing that was gated before runs unchecked now
  it("still puts every shell, patch and MCP call of an Ask, Auto and Full access bot, fullAuto or not, in front of a card or the gate", async () => {
    for (const fullAuto of [false, true]) {
      await recreate("codex-cli 0.150.0", { fullAuto });
      for (const [name, flags] of [["ask", { routeAsks: true }], ["auto", { routeAsks: true }], ["full", { stopLine: true }], ["bare", {}]] as const) {
        const tools = [
          { kind: "shell", id: "s1", command: "rm -rf build", cwd: scratch },
          { kind: "apply_patch", id: "p1", cwd: scratch, patch: ["*** Begin Patch", "*** Add File: /etc/murage-test", "+x", "*** End Patch"].join("\n") },
          { kind: "mcp", id: "m1", server: "agents", tool: "publish_site", input: {} },
        ];
        const r = await run(`t-reg-${fullAuto}-${name}`, tools, () => ({ behavior: "deny" }), flags);
        expect(r.done).toMatchObject({ ok: true });
        // each of the three reached Murage's ask path before it could run, and none started
        expect(r.opened.map((e) => e.tool)).toEqual(["shell", "edit", "publish_site"]);
        expect(r.dump().hookLog.map((h: any) => h.verdict)).toEqual(["deny", "deny", "deny"]);
        expect(recorder.events.some((e: any) => e.type === "item.started" && e.origin === "engine" && ["s1", "p1", "m1"].includes(e.itemId) && e.turnId === r.sent.turnId)).toBe(false);
        expect(r.dump().calls.find((c: any) => c.method === "turn/start").params.approvalPolicy).toBe("on-request");
      }
    }
  });
  // ---- STOP-NONACP-DISPOSE (s4, codex): the stop gate's rows. Tests here share a describe whose afterEach does not clear every
  // FAKE_CODEX_* name: each test deletes what it sets.
  describe("STOP-NONACP-DISPOSE: the stop gate", () => {
    const callsLog = () => join(scratch, "calls-gate.log");
    const logLines = () => (existsSync(callsLog()) ? readFileSync(callsLog(), "utf8").split("\n").filter(Boolean) : []);
    const count = (method: string) => logLines().filter((l) => l.endsWith(` ${method}`)).length;
    const endings = (turnId: string) => recorder.events.filter((e: any) => e.turnId === turnId && e.type === "turn.completed");
    const errorsOf = (turnId: string) => recorder.events.filter((e: any) => e.turnId === turnId && e.type === "runtime.error");
    const startsOf = (turnId: string) => recorder.events.filter((e: any) => e.turnId === turnId && e.type === "turn.started");
    const CLOSED = "closed before it finished its reply";
    afterEach(() => {
      delete process.env.FAKE_CODEX_CALL_LOG;
      delete process.env.MURAGE_PROVIDER_CLOSE_MS;
      delete process.env.FAKE_CODEX_TOOLS;
      delete process.env.FAKE_CODEX_DUMP;
    });

    /** Holds every process stop: killCliTree records instead of killing, awaitCliTreeStopped waits for release() and then runs the real stop. */
    const holdStops = () => {
      const realKill = procs.killCliTree;
      const realStopped = procs.awaitCliTreeStopped;
      const held: any[] = [];
      let open!: () => void;
      const released = new Promise<void>((resolve) => { open = resolve; });
      const kill = vi.spyOn(procs, "killCliTree").mockImplementation((child: any) => { held.push(child); });
      const stopped = vi.spyOn(procs, "awaitCliTreeStopped").mockImplementation(async (child: any) => { await released; return realStopped(child); });
      return { release: () => { for (const child of held) realKill(child); open(); }, restore: () => { kill.mockRestore(); stopped.mockRestore(); open(); } };
    };

    it("control: a plain turn starts once and ends once, ok, and an idle dispose resolves at once with no event", async () => {
      await create();
      const r = await run("t-gate-plain", []);
      expect(r.done).toMatchObject({ ok: true });
      expect(startsOf(r.sent.turnId)).toHaveLength(1);
      expect(endings(r.sent.turnId)).toHaveLength(1);
      expect(errorsOf(r.sent.turnId)).toEqual([]);
      await recreate();
      const before = recorder.events.length;
      const startedAt = Date.now();
      await instance.dispose();
      expect(Date.now() - startedAt).toBeLessThan(1_000);
      expect(recorder.events.length).toBe(before);
    }, 30_000);

    it("X1 the stop handler's continuation (terminate, then the root close) completes despite its own mark: one stopped pair, the thread is free", async () => {
      await create();
      process.env.FAKE_CODEX_TOOLS = JSON.stringify([{ kind: "shell", id: "x1", command: "ls", cwd: scratch }]);
      const sent = await instance.adapter.sendTurn({ threadId: "t-x1", text: "go", cwd: scratch, integrations: { agents: AGENTS } } as never);
      await recorder.until((e: any) => e.type === "request.opened" && e.turnId === sent.turnId);
      await instance.adapter.interruptTurn("t-x1");
      expect(endings(sent.turnId)).toEqual([expect.objectContaining({ ok: true, stopReason: "cancelled" })]);
      expect(startsOf(sent.turnId)).toHaveLength(1);
      expect(errorsOf(sent.turnId)).toEqual([]);
      expect(instance.adapter.hasSession("t-x1")).toBe(false);
    }, 30_000);

    it("X3 a turn on a retained warm process, Stop lands before turn/start: the stopped pair and no turn/start write", async () => {
      process.env.FAKE_CODEX_CALL_LOG = callsLog();
      await create();
      const warm = { warmIdentity: { botId: "b-x3", audience: "owner" as const } };
      const first = await run("t-x3", [], () => ({ behavior: "allow" }), warm);
      expect(first.done).toMatchObject({ ok: true });
      const initialises = count("initialize");
      const turnStarts = count("turn/start");
      expect(turnStarts).toBe(1);
      const realTrust = codexHookModule.trustHooks;
      const held = gate();
      const trust = vi.spyOn(codexHookModule, "trustHooks").mockImplementation(async (...args: Parameters<typeof realTrust>) => { await held.promise; return realTrust(...args); });
      const stops = holdStops();
      try {
        // the reuse: the hooks/list check is the last await before turn/start, and the Stop lands while it is held
        const sent = await instance.adapter.sendTurn({ threadId: "t-x3", text: "again", cwd: scratch, releaseBinding: null, integrations: {}, ...warm, resumeCursor: "codex-thread-1" } as never);
        await vi.waitFor(() => expect(trust).toHaveBeenCalled());
        void instance.adapter.interruptTurn("t-x3").catch(() => {});
        held.open();
        await new Promise((resolve) => setTimeout(resolve, 500));
        // the process is still alive (its stop is held), so a write would show in the engine's own log
        expect(count("turn/start")).toBe(turnStarts);
        stops.release();
        const done: any = await recorder.until((e: any) => e.type === "turn.completed" && e.turnId === sent.turnId);
        expect(done).toMatchObject({ ok: true, stopReason: "cancelled" });
        expect(startsOf(sent.turnId)).toHaveLength(1);
        expect(endings(sent.turnId)).toHaveLength(1);
        expect(errorsOf(sent.turnId)).toEqual([]);
        expect(count("turn/start")).toBe(turnStarts);
        expect(count("initialize")).toBe(initialises);
      } finally { stops.restore(); trust.mockRestore(); held.open(); }
    }, 40_000);

    it("DT2 dispose while the detached startup holds, after sendTurn returned, 200 ms deadline: one closing receipt before dispose resolves, nothing spawned", async () => {
      process.env.FAKE_CODEX_CALL_LOG = callsLog();
      process.env.MURAGE_PROVIDER_CLOSE_MS = "200";
      await create();
      const held = gate();
      const realArgs = localInject.codexLocalProviderArgs;
      const spy = vi.spyOn(localInject, "codexLocalProviderArgs").mockImplementation(async (...args: Parameters<typeof realArgs>) => { await held.promise; return realArgs(...args); });
      try {
        const sent = await instance.adapter.sendTurn({ threadId: "t-dt2", text: "go", cwd: scratch });
        await vi.waitFor(() => expect(spy).toHaveBeenCalled());
        const startedAt = Date.now();
        await instance.dispose();
        expect(Date.now() - startedAt).toBeLessThan(3_000);
        // delivered before dispose resolved (the listeners clear with it): the engine closing, once
        expect(startsOf(sent.turnId)).toHaveLength(1);
        expect(errorsOf(sent.turnId)).toEqual([expect.objectContaining({ message: expect.stringContaining(CLOSED) })]);
        expect(endings(sent.turnId)).toEqual([expect.objectContaining({ ok: false, stopReason: "exit_before_result" })]);
        held.open();
        await new Promise((resolve) => setTimeout(resolve, 500));
        expect(count("thread/start") + count("thread/resume") + count("turn/start")).toBe(0);
        expect(instance.adapter.hasSession("t-dt2")).toBe(false);
      } finally { spy.mockRestore(); held.open(); }
    }, 30_000);

    it("U2 dispose with an unconfirmed child stop: one closing receipt, dispose rejects with today's message, the listeners stay attached", async () => {
      process.env.MURAGE_PROVIDER_CLOSE_MS = "200";
      await create();
      process.env.FAKE_CODEX_TOOLS = JSON.stringify([{ kind: "shell", id: "u2", command: "ls", cwd: scratch }]);
      const sent = await instance.adapter.sendTurn({ threadId: "t-u2", text: "go", cwd: scratch, integrations: { agents: AGENTS } } as never);
      await recorder.until((e: any) => e.type === "request.opened" && e.turnId === sent.turnId);
      const held: ChildProcess[] = [];
      const kill = vi.spyOn(procs, "killCliTree").mockImplementation(child => { held.push(child); });
      const confirm = vi.spyOn(procs, "awaitCliTreeStopped").mockResolvedValue(false);
      try {
        await expect(instance.dispose()).rejects.toThrow("listeners remain attached");
        // the receipt was delivered by the settle before the throw
        expect(endings(sent.turnId)).toEqual([expect.objectContaining({ ok: false, stopReason: "exit_before_result" })]);
        // (the engine's own "did not close after Stop" line may precede it: it is the unconfirmed stop, not an ending)
        expect(errorsOf(sent.turnId).filter((e: any) => String(e.message).includes(CLOSED))).toHaveLength(1);
        // the listeners are kept: a send after the failed dispose still reaches the recorder (the gate is closed, so it ends closing)
        const later = await instance.adapter.sendTurn({ threadId: "t-u2-later", text: "go", cwd: scratch });
        expect(endings(later.turnId)).toEqual([expect.objectContaining({ ok: false, stopReason: "exit_before_result" })]);
      } finally { kill.mockRestore(); confirm.mockRestore(); for (const child of held) { procs.killCliTree(child); await procs.awaitCliTreeStopped(child); } }
    }, 30_000);

    it("STOP-NONACP s6 P1: a spawn that throws synchronously ends the turn once, with an error; a later Stop and Stop All end nothing twice", async () => {
      await create();
      const realSpawnCli = procs.spawnCli;
      const spy = vi.spyOn(procs, "spawnCli").mockImplementation((cli, args, ...rest) => {
        if (args.includes("app-server")) throw new Error("spawn failed (s6)");
        return realSpawnCli(cli, args, ...rest);
      });
      try {
        const sent = await instance.adapter.sendTurn({ threadId: "t-s6-spawn", text: "go", cwd: scratch });
        await recorder.until((e: any) => e.type === "turn.completed" && e.turnId === sent.turnId);
        await instance.adapter.interruptTurn("t-s6-spawn").catch(() => {});
        await instance.adapter.stopAll!().catch(() => {});
        await new Promise((resolve) => setTimeout(resolve, 300));
        expect(spy).toHaveBeenCalled();
        expect(endings(sent.turnId)).toEqual([expect.objectContaining({ ok: false })]);
        expect(errorsOf(sent.turnId)).toHaveLength(1);
      } finally { spy.mockRestore(); }
    }, 30_000);

    it("STOP-NONACP s7 P1 retireAfterExit (crash before turn/start): the replacement spawn throws synchronously after the retire; the turn ends once with an error, live is false, no dispose timeout is needed", async () => {
      process.env.FAKE_CODEX_LAUNCH_CRASHES = "1";
      process.env.FAKE_CODEX_STATE = join(scratch, "s7-launch-crash");
      process.env.FAKE_CODEX_RETRY_SCALE = "0.001";
      await create();
      const realSpawnCli = procs.spawnCli;
      let appServers = 0;
      const spy = vi.spyOn(procs, "spawnCli").mockImplementation((cli, args, ...rest) => {
        if (args.includes("app-server") && ++appServers >= 2) throw new Error("replacement spawn failed (s7)");
        return realSpawnCli(cli, args, ...rest);
      });
      try {
        const sent = await instance.adapter.sendTurn({ threadId: "t-s7-crash", text: "go", cwd: fixtureBotFolder() });
        await recorder.until((e: any) => e.type === "turn.completed" && e.turnId === sent.turnId, 8_000);
        await instance.adapter.interruptTurn("t-s7-crash").catch(() => {});
        await instance.adapter.stopAll!().catch(() => {});
        await new Promise((resolve) => setTimeout(resolve, 300));
        expect(appServers).toBeGreaterThanOrEqual(2);
        expect(endings(sent.turnId)).toEqual([expect.objectContaining({ ok: false })]);
        expect(errorsOf(sent.turnId)).toHaveLength(1);
      } finally { spy.mockRestore(); delete process.env.FAKE_CODEX_LAUNCH_CRASHES; delete process.env.FAKE_CODEX_TRANSIENTS; delete process.env.FAKE_CODEX_STATE; }
    }, 30_000);

    it("STOP-NONACP s7 P1 retireAndRelaunch (transient turn/start failure): the replacement spawn throws synchronously after the retire; the turn ends once with an error, live is false, no dispose timeout is needed", async () => {
      process.env.FAKE_CODEX_TRANSIENTS = "1";
      process.env.FAKE_CODEX_STATE = join(scratch, "s7-transient");
      process.env.FAKE_CODEX_RETRY_SCALE = "0.001";
      await create();
      const realSpawnCli = procs.spawnCli;
      let appServers = 0;
      const spy = vi.spyOn(procs, "spawnCli").mockImplementation((cli, args, ...rest) => {
        if (args.includes("app-server") && ++appServers >= 2) throw new Error("replacement spawn failed (s7)");
        return realSpawnCli(cli, args, ...rest);
      });
      try {
        const sent = await instance.adapter.sendTurn({ threadId: "t-s7-transient", text: "go", cwd: fixtureBotFolder() });
        await recorder.until((e: any) => e.type === "turn.completed" && e.turnId === sent.turnId, 8_000);
        await instance.adapter.interruptTurn("t-s7-transient").catch(() => {});
        await instance.adapter.stopAll!().catch(() => {});
        await new Promise((resolve) => setTimeout(resolve, 300));
        expect(appServers).toBeGreaterThanOrEqual(2);
        expect(endings(sent.turnId)).toEqual([expect.objectContaining({ ok: false })]);
        expect(errorsOf(sent.turnId)).toHaveLength(1);
      } finally { spy.mockRestore(); delete process.env.FAKE_CODEX_LAUNCH_CRASHES; delete process.env.FAKE_CODEX_TRANSIENTS; delete process.env.FAKE_CODEX_STATE; }
    }, 30_000);

    it("STOP-NONACP s7 control: a normal relaunch after a pre-start exit ends the turn exactly once and ok, and a later Stop and Stop All end nothing", async () => {
      process.env.FAKE_CODEX_LAUNCH_CRASHES = "1";
      process.env.FAKE_CODEX_STATE = join(scratch, "s7-control");
      process.env.FAKE_CODEX_TOOLS = "[]";
      process.env.FAKE_CODEX_RETRY_SCALE = "0.001";
      await create();
      const realSpawnCli = procs.spawnCli;
      let appServers = 0;
      const spy = vi.spyOn(procs, "spawnCli").mockImplementation((cli, args, ...rest) => {
        if (args.includes("app-server")) appServers++;
        return realSpawnCli(cli, args, ...rest);
      });
      try {
        const sent = await instance.adapter.sendTurn({ threadId: "t-s7-control", text: "go", cwd: fixtureBotFolder() });
        await recorder.until((e: any) => e.type === "turn.completed" && e.turnId === sent.turnId, 8_000);
        await instance.adapter.interruptTurn("t-s7-control").catch(() => {});
        await instance.adapter.stopAll!().catch(() => {});
        await new Promise((resolve) => setTimeout(resolve, 300));
        expect(appServers).toBeGreaterThanOrEqual(2);
        expect(recorder.events.filter((e: any) => e.type === "turn.retrying")).toHaveLength(1);
        expect(endings(sent.turnId)).toEqual([expect.objectContaining({ ok: true })]);
        expect(errorsOf(sent.turnId)).toHaveLength(0);
      } finally { spy.mockRestore(); delete process.env.FAKE_CODEX_LAUNCH_CRASHES; delete process.env.FAKE_CODEX_TRANSIENTS; delete process.env.FAKE_CODEX_STATE; }
    }, 30_000);

    it("STOP-NONACP s7 M-LIVE-CX: a turn started through gate.launch is live: it stays in the gate after startup, a Stop ends it once as cancelled, and no did-not-start error is raised", async () => {
      process.env.FAKE_CODEX_TOOLS = JSON.stringify([{ kind: "shell", id: "s7live", command: "ls", cwd: scratch }]);
      await create();
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      try {
        const sent = await instance.adapter.sendTurn({ threadId: "t-s7-live", text: "go", cwd: scratch, integrations: { agents: AGENTS } } as never);
        await recorder.until((e: any) => e.type === "request.opened" && e.turnId === sent.turnId);
        // startup has finished and the turn waits on an approval: the gate still owns it, and nothing has ended it
        await new Promise((resolve) => setTimeout(resolve, 300));
        expect(endings(sent.turnId)).toHaveLength(0);
        expect(warn.mock.calls.some((c) => String(c[0]).includes("detached startup ended without launching"))).toBe(false);
        await instance.adapter.interruptTurn("t-s7-live");
        await recorder.until((e: any) => e.type === "turn.completed" && e.turnId === sent.turnId);
        await new Promise((resolve) => setTimeout(resolve, 300));
        expect(endings(sent.turnId)).toEqual([expect.objectContaining({ ok: true, stopReason: "cancelled" })]);
        expect(errorsOf(sent.turnId)).toHaveLength(0);
      } finally { warn.mockRestore(); delete process.env.FAKE_CODEX_TOOLS; }
    }, 30_000);

    it("LR1 a late rejection after the turn was settled closing: one ending only, never a second one", async () => {
      process.env.MURAGE_PROVIDER_CLOSE_MS = "200";
      await create();
      // a live turn whose child stop never confirms keeps dispose rejecting, so the listeners stay and a second ending would be heard
      process.env.FAKE_CODEX_TOOLS = JSON.stringify([{ kind: "shell", id: "lr1", command: "ls", cwd: scratch }]);
      const live = await instance.adapter.sendTurn({ threadId: "t-lr1-live", text: "go", cwd: scratch, integrations: { agents: AGENTS } } as never);
      await recorder.until((e: any) => e.type === "request.opened" && e.turnId === live.turnId);
      const held = gate();
      const spy = vi.spyOn(localInject, "codexLocalProviderArgs").mockImplementation(async () => { await held.promise; throw new Error("late provider failure"); });
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      // sweep-1021 N1: swallowing a late rejection is a note (nothing is lost), not a warning
      const info = vi.spyOn(console, "info").mockImplementation(() => {});
      const heldChildren: ChildProcess[] = [];
      const kill = vi.spyOn(procs, "killCliTree").mockImplementation(child => { heldChildren.push(child); });
      const confirm = vi.spyOn(procs, "awaitCliTreeStopped").mockResolvedValue(false);
      try {
        const sent = await instance.adapter.sendTurn({ threadId: "t-lr1", text: "go", cwd: scratch });
        await vi.waitFor(() => expect(spy).toHaveBeenCalled());
        await expect(instance.dispose()).rejects.toThrow("listeners remain attached");
        expect(endings(sent.turnId)).toEqual([expect.objectContaining({ ok: false, stopReason: "exit_before_result" })]);
        held.open();
        await vi.waitFor(() => expect(info.mock.calls.some((c) => String(c[0]).includes("late rejection after the turn ended"))).toBe(true));
        expect(warn.mock.calls.some((c) => String(c[0]).includes("late rejection after the turn ended"))).toBe(false);
        await new Promise((resolve) => setTimeout(resolve, 300));
        expect(endings(sent.turnId)).toHaveLength(1);
        expect(errorsOf(sent.turnId)).toHaveLength(1);
        expect(instance.adapter.hasSession("t-lr1")).toBe(false);
      } finally { spy.mockRestore(); warn.mockRestore(); info.mockRestore(); kill.mockRestore(); confirm.mockRestore(); for (const child of heldChildren) { procs.killCliTree(child); await procs.awaitCliTreeStopped(child); } held.open(); }
    }, 30_000);

    it.each(["Stop", "dispose"] as const)("USAGE-1 codex %s on a live turn that already reported usage keeps it on the final turn.completed", async (kind) => {
      const gateFile = join(scratch, `usage1-${kind}-gate`);
      writeFileSync(gateFile, "");
      process.env.FAKE_CODEX_EXIT_MID_TURN = gateFile;
      process.env.FAKE_CODEX_USAGE_MID_TURN = "1";
      process.env.FAKE_CODEX_STATE = join(scratch, `usage1-${kind}`);
      try {
        await create();
        const sent = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: `t-usage1-${kind}`, text: "go" });
        await recorder.until((e: any) => e.type === "thread.token-usage.updated" && e.turnId === sent.turnId);
        if (kind === "Stop") await instance.adapter.interruptTurn(`t-usage1-${kind}`);
        else await instance.dispose();
        if (kind === "Stop") expect(endings(sent.turnId)).toEqual([expect.objectContaining({ ok: true, stopReason: "cancelled", usage: { input: 11, output: 2 } })]);
        else expect(endings(sent.turnId)).toEqual([expect.objectContaining({ ok: false, stopReason: "exit_before_result", usage: { input: 11, output: 2 } })]);
      } finally { delete process.env.FAKE_CODEX_EXIT_MID_TURN; delete process.env.FAKE_CODEX_USAGE_MID_TURN; delete process.env.FAKE_CODEX_STATE; }
    }, 30_000);

    it("USAGE-1 codex drain timeout: a dispose whose child stop never confirms ends through the gate's settleOutstanding with the usage already reported, once", async () => {
      const gateFile = join(scratch, "usage1-drain-gate");
      writeFileSync(gateFile, "");
      process.env.FAKE_CODEX_EXIT_MID_TURN = gateFile;
      process.env.FAKE_CODEX_USAGE_MID_TURN = "1";
      process.env.FAKE_CODEX_STATE = join(scratch, "usage1-drain");
      process.env.MURAGE_PROVIDER_CLOSE_MS = "200";
      let kill: ReturnType<typeof vi.spyOn> | undefined;
      let confirm: ReturnType<typeof vi.spyOn> | undefined;
      try {
        await create();
        const sent = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-usage1-drain", text: "go" });
        await recorder.until((e: any) => e.type === "thread.token-usage.updated" && e.turnId === sent.turnId);
        kill = vi.spyOn(procs, "killCliTree").mockImplementation(() => {});
        confirm = vi.spyOn(procs, "awaitCliTreeStopped").mockResolvedValue(false);
        await expect(instance.dispose()).rejects.toThrow("listeners remain attached");
        // the one ending, delivered by the gate's settle before the throw, with the usage the turn had already reported
        expect(endings(sent.turnId)).toEqual([expect.objectContaining({ ok: false, stopReason: "exit_before_result", usage: { input: 11, output: 2 } })]);
        await new Promise((resolve) => setTimeout(resolve, 300));
        expect(endings(sent.turnId)).toHaveLength(1);
      } finally {
        kill?.mockRestore(); confirm?.mockRestore();
        delete process.env.FAKE_CODEX_EXIT_MID_TURN; delete process.env.FAKE_CODEX_USAGE_MID_TURN; delete process.env.FAKE_CODEX_STATE; delete process.env.MURAGE_PROVIDER_CLOSE_MS;
      }
    }, 30_000);

    it("F1 a Stop after a gate incident keeps gate_incident: the turn's own end, not the stopped pair", async () => {
      await create();
      process.env.FAKE_CODEX_TOOLS = JSON.stringify([{ kind: "shell", id: "f1", command: "rm -rf build", cwd: scratch, runAnyway: true }]);
      const sent = await instance.adapter.sendTurn({ threadId: "t-f1", text: "go", cwd: scratch, integrations: { agents: AGENTS } } as never);
      const opened: any = await recorder.until((e: any) => e.type === "request.opened" && e.turnId === sent.turnId);
      const stops = holdStops();
      try {
        await instance.adapter.respondToRequest("t-f1", opened.requestId, { behavior: "deny" });
        await recorder.until((e: any) => e.type === "runtime.error" && e.turnId === sent.turnId && String(e.message).includes("rm -rf build"));
        // the incident's settle waits on the held child stop; the owner's Stop lands in that window
        void instance.adapter.interruptTurn("t-f1").catch(() => {});
        await new Promise((resolve) => setTimeout(resolve, 300));
        stops.release();
        const done: any = await recorder.until((e: any) => e.type === "turn.completed" && e.turnId === sent.turnId);
        expect(done).toMatchObject({ ok: false, stopReason: "gate_incident" });
        expect(endings(sent.turnId)).toHaveLength(1);
      } finally { stops.restore(); }
    }, 30_000);
  });
});

useOutsideStoreFixture();
