// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// q1024-fuigobump: the bundled Fuigo (scripts/prepare-fuigo.mjs FUIGO_VERSION) decides whether prompt-scoped warm reuse
// can turn on. From 1.0.48 Fuigo's initialize answer advertises `fuigo/promptScope: 1` (core.ts promptScopeAdvertised),
// so with `warm.acpReuse` ON a Fuigo process is parked and reused with every prompt carrying its own id; with the flag
// OFF (its default, flip owned by MAIN) nothing changes from 1.0.43: no prompt id is sent and no frame is classified.
// The engine's initialize answer is the REAL one captured from each release binary (__fixtures__/fuigo-init), replayed by
// the fake ACP CLI (FAKE_ACP_INIT_CAPTURE). Real ACP core, real pool, processes counted by FAKE_ACP_SPAWN_LOG, prompts
// read back whole from FAKE_ACP_RPC_FULL_LOG. No mock of the code under test.
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { FUIGO_VERSION } from "../../../scripts/prepare-fuigo.mjs";
import { ensureDirs, NATIVE_DIR } from "../../config.ts";
import type { ProviderInstance, SendTurnInput } from "../../contracts.ts";
import { removeTempDir } from "../../testing/cleanup.ts";
import { recordAdmittedEvents as recordEvents, type EventRecorder } from "../../testing/admitted-events.ts";
import { fixtureBotFolder } from "../../testing/bot-folder-fixture.ts";
import { setWarmAcpReuseSource } from "../warm-acp-reuse-flag.ts";
import { setWarmS2rSource } from "../warm-s2r-flag.ts";
import { createAcpDriver, resetAcpMcpReadinessForTests, type AcpSupport } from "./core.ts";

const FAKE_CLI = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "testing", "fake-acp-cli.ts");
const capturePath = (version: string) => fileURLToPath(new URL(`./__fixtures__/fuigo-init/initialize-${version}.json`, import.meta.url));
const SESSION = "fake-acp-session";
/** A listed engine method with promptId null that reports a subagent: work, never idle. */
const SUBAGENT_FRAME = { method: "_fuigo/session_notification", params: { update: { sessionUpdate: "subagent_started", subagentId: "sa-idle" }, _meta: { promptId: null, originPromptId: null } } };
/** Shaped like the Fuigo row: pooled sessions on, MCP readiness announced. */
const SUPPORT = {
  driverKind: "fuigoAgent",
  fluxReach: () => "elsewhere" as const,
  displayName: "Fuigo Bump Test",
  models: { default: "m-one", options: [{ id: "m-one", label: "One" }] },
  defaultCli: "fake-fuigo-bump",
  nativeSource: "fuigobump.acp",
  loginNote: "never reached",
  spawnArgs: (_config, turn) => ["agent", ...(turn.model ? ["-m", turn.model] : []), "stdio"],
  pickAuthMethod: (methods) => methods[0]?.id ?? null,
  authFailure: "continue",
  isAuthenticated: () => true,
  mcpReadyNotification: "_fuigo/mcp_initialized",
  pooledSessions: true,
} satisfies AcpSupport;
const Driver = createAcpDriver(SUPPORT);
/** As Fuigo ships (fuigo.ts): a kept engine whose connectors did not change announces nothing, its list answers instead. */
const ConnectorDriver = createAcpDriver({ ...SUPPORT, mcpListMethod: "_fuigo/mcp/list" });
/** The model also pinned on the session unless the session already reports it, with the argv model left out so a model change
 *  can keep the process: with session/set_model as the real Fuigo row does (fuigo.ts configureSession; MAIN-RULING n4:24407 term
 *  (1)), or with session/set_config_option (CfgDriver, the setter MAIN-RULING D5 n4:24026 named). */
const setDriver = (setter: "session/set_model" | "session/set_config_option", passRefusal = false) => createAcpDriver({ ...SUPPORT, spawnArgs: (_config, _turn, ctx) => { delete ctx?.env?.FUIGO_DEFAULT_MODEL; return ["agent", "stdio"]; },
  models: { default: "m-one", options: [{ id: "m-one", label: "One" }, { id: "m-two", label: "Two" }] },
  async configureSession({ request, sessionId, turn, currentModelId }) {
    if (!turn.model || (currentModelId && currentModelId === turn.model)) return;
    const set = request(setter, setter === "session/set_model" ? { sessionId, modelId: turn.model } : { sessionId, configId: "model", value: turn.model });
    // passRefusal: a cold engine's -32602 refusal lets the turn run, as the flux-auto pick does (q1026-coldmodel fuigo.ts:817,
    // MAIN-RULING n4:24296); any other error still fails the turn
    await (passRefusal ? set.catch((error: { code?: unknown }) => { if (error?.code !== -32602) throw error; }) : set);
  } });
const SetDriver = setDriver("session/set_model");
const CfgDriver = setDriver("session/set_config_option");
const PassRefusalDriver = setDriver("session/set_model", true);
const IDLE_MCP = fileURLToPath(new URL("../../testing/fake-idle-mcp.mjs", import.meta.url));
const NULL_META = { promptId: null, originPromptId: null };
/** The real 1.0.51 `_fuigo/mcp/server_status` shape (keys name, reason, sessionId, source, status, tools), promptId null. */
const serverStatus = (name: string, status = "ready", tools: string[] | null = ["proof_echo"]) =>
  ({ method: "_fuigo/mcp/server_status", params: { name, status, reason: "initialized", source: "local", sessionId: SESSION, ...(tools ? { tools } : {}), _meta: NULL_META } });
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === "EPERM"; } };
async function until(check: () => boolean, what: string, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

// The opt-in ACP pool is off on Windows (acpPoolingEnabled): there every ACP turn is its own process already.
describe.skipIf(process.platform === "win32")("bundled Fuigo prompt scope gates warm reuse (real captured initialize, real pool)", () => {
  let instance: ProviderInstance | undefined;
  let recorder: EventRecorder;
  let scratch: string;
  let spawnLog: string;
  let rpcLog: string;
  let infoLines: string[] = [];
  let infoSpy: ReturnType<typeof vi.spyOn> | undefined;
  const spawns = () => (existsSync(spawnLog) ? readFileSync(spawnLog, "utf8").split("\n").filter(Boolean).map(Number) : []);
  const prompts = () => (existsSync(rpcLog) ? readFileSync(rpcLog, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as { method: string; params: any }) : [])
    .filter((row) => row.method === "session/prompt");
  const turn = async (input: Omit<SendTurnInput, "threadId" | "cwd">) => {
    const { turnId } = await instance!.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-fuigobump", ...input });
    await recorder.until((event) => event.type === "turn.completed" && event.turnId === turnId);
    await instance!.adapter.awaitTurnTeardown?.("t-fuigobump", turnId);
    return recorder.events.find((event) => event.type === "turn.completed" && event.turnId === turnId);
  };
  const start = async (version: string, acpReuse: boolean | undefined) => {
    process.env.FAKE_ACP_INIT_CAPTURE = version.endsWith(".json") ? version : capturePath(version);
    setWarmAcpReuseSource(() => (acpReuse === undefined ? {} : { warmAcpReuse: acpReuse }));
    instance = await Driver.create({ instanceId: "fuigobump", displayName: "Fuigo Bump", environment: {}, enabled: true, config: { cli: FAKE_CLI, fullAuto: false } });
    recorder = recordEvents(instance.adapter);
  };
  /** Two turns on one thread, the engine answering initialize with `version`'s real capture (or a capture file path). */
  const twoTurns = async (version: string, acpReuse: boolean | undefined, between?: () => Promise<void>) => {
    await start(version, acpReuse);
    expect(await turn({ text: "one" })).toMatchObject({ ok: true });
    await between?.();
    expect(await turn({ text: "two", resumeCursor: SESSION })).toMatchObject({ ok: true });
    return { spawned: spawns().length, promptIds: prompts().map((row) => row.params?._meta?.promptId ?? null) };
  };

  beforeEach(() => {
    ensureDirs();
    chmodSync(FAKE_CLI, 0o755);
    scratch = mkdtempSync(join(tmpdir(), "murage-fuigobump-"));
    spawnLog = join(scratch, "spawns.log");
    rpcLog = join(scratch, "rpc-full.log");
    process.env.FAKE_ACP_SPAWN_LOG = spawnLog;
    process.env.FAKE_ACP_RPC_FULL_LOG = rpcLog;
    Object.assign(process.env, { FAKE_ACP_MCP_READY: "1", FAKE_ACP_MCP_READY_METHOD: SUPPORT.mcpReadyNotification });
    process.env.MURAGE_ACP_POOL = "1";
    infoLines = [];
    infoSpy = vi.spyOn(console, "info").mockImplementation((...args: unknown[]) => { infoLines.push(args.map(String).join(" ")); });
  });
  afterEach(async () => {
    setWarmAcpReuseSource(() => undefined);
    setWarmS2rSource(() => undefined);
    for (const name of ["FAKE_ACP_SPAWN_LOG", "FAKE_ACP_RPC_FULL_LOG", "FAKE_ACP_MCP_READY", "FAKE_ACP_MCP_READY_METHOD", "FAKE_ACP_MCP_CONNECT", "FAKE_ACP_MCP_READY_AFTER_LIST", "FAKE_ACP_MCP_BATCH", "MURAGE_ACP_POOL", "FAKE_ACP_INIT_CAPTURE", "FAKE_ACP_RAW_IN_LOG",
      "FAKE_ACP_PSCOPE_IDLE_LATE_MS", "FAKE_ACP_PSCOPE_IDLE_EXTRA", "FAKE_ACP_OUTPUT_LOG", "FAKE_ACP_MODELS", "FAKE_ACP_PSCOPE_ECHO_VALUE", "FAKE_ACP_PSCOPE_EXTRA_LATE_MS",
      "FAKE_ACP_SET_MODEL_GATE", "FAKE_ACP_SET_MODEL_GATE_ANSWER", "FAKE_ACP_DUMP"]) delete process.env[name];
    infoSpy?.mockRestore();
    recorder?.stop();
    const pids = spawns();
    await instance?.dispose();
    instance = undefined;
    await until(() => pids.every((pid) => !alive(pid)), "every engine process to exit");
    resetAcpMcpReadinessForTests();
    await removeTempDir(scratch);
  });

  // W-PIN: every version move brings the real initialize capture of the release it bundles (a new release can change the
  // capability set this gate reads), and the bundled release advertises prompt scope.
  it("W-PIN the bundled Fuigo's real initialize capture is present and advertises prompt scope", () => {
    expect(existsSync(capturePath(FUIGO_VERSION)), `capture the initialize answer of fuigo ${FUIGO_VERSION}`).toBe(true);
    const capture = JSON.parse(readFileSync(capturePath(FUIGO_VERSION), "utf8"));
    expect(capture.result._meta.agentVersion).toBe(FUIGO_VERSION);
    expect(capture.result.agentCapabilities._meta["fuigo/promptScope"], "W-PIN bundled release advertises prompt scope").toBe(1);
  });

  // W-ON: `warm.acpReuse` ON with the real 1.0.51 capture (the kept-engine floor, MAIN-RULING n4:22545): turn 2 adopts
  // turn 1's parked process and every prompt carries its own id. On 1.0.43 (no capability) the process is never parked, so
  // turn 2 spawns. Mutants: promptScopeAdvertised false, the prompt-scoped park dropped, prompt ids never minted (the reused
  // turn's frames then carry no id of its own, so the process is retired) -> RED at "W-ON reused".
  it("W-ON flag ON: a Fuigo 1.0.51 process is reused, every prompt carrying its own prompt id", async () => {
    const run = await twoTurns("1.0.51", true);
    expect(run.spawned, "W-ON reused").toBe(1);
    expect(run.promptIds.filter((id) => typeof id === "string" && id.length > 0), "W-ON prompt ids").toHaveLength(2);
    expect(new Set(run.promptIds).size).toBe(2);
    expect(infoLines.filter((line) => line.startsWith("acp frame-stale-prompt"))).toEqual([]);
  });

  // W-OFF (guard): flag written false with the bundled release that advertises prompt scope: prompts are exactly as on
  // 1.0.43, with no prompt id and no frame classified. Mutant: the flag dropped from the Fuigo eligibility
  // (core.ts scopedFuigoRequested) -> RED at "W-OFF no prompt id". P15 (MAIN-RULING :35008) moved the unwritten default to ON
  // for Fuigo on Mac and Linux, so this guard now holds the written OFF; W-DEFAULT below holds the new default.
  it("W-OFF flag written false: the bundled Fuigo's prompts carry no prompt id (prompt scope stays gated)", async () => {
    const run = await twoTurns(FUIGO_VERSION, false);
    expect(run.promptIds, "W-OFF no prompt id").toEqual([null, null]);
    expect(infoLines.filter((line) => line.startsWith("acp frame-stale-prompt"))).toEqual([]);
  });

  // W-DEFAULT (P15, MAIN-RULING :35008): flag unwritten on Mac or Linux reads ON for Fuigo, so the bundled release is reused
  // and each prompt carries its own prompt id.
  it.skipIf(process.platform !== "linux" && process.platform !== "darwin")("W-DEFAULT flag unwritten on Mac or Linux: the bundled Fuigo is reused, each prompt with its own id", async () => {
    const run = await twoTurns(FUIGO_VERSION, undefined);
    expect(run.spawned, "W-DEFAULT reused").toBe(1);
    expect(new Set(run.promptIds.filter((id) => typeof id === "string" && id.length > 0)).size, "W-DEFAULT prompt ids").toBe(2);
  });

  // W-CAP (control): flag ON with the real 1.0.43 capture (no capability): never parked for prompt-scoped reuse, so turn 2
  // spawns and no prompt id is sent. Mutant: promptScopeAdvertised true for any answer (ids sent to an engine that never
  // stamps frames) -> RED at "W-CAP no prompt id".
  it("W-CAP flag ON with a release that does not advertise prompt scope (real 1.0.43 capture): no reuse, no prompt id", async () => {
    const run = await twoTurns("1.0.43", true);
    expect(run.spawned, "W-CAP not reused").toBe(2);
    expect(run.promptIds, "W-CAP no prompt id").toEqual([null, null]);
  });

  // W-FLOOR (MAIN-RULING P15 FLOOR n4:22545): a kept engine needs Fuigo 1.0.51, read from the version the engine reports
  // (1.0.51 advertises no capability 1.0.50 lacks). Flag ON: the real 1.0.50 capture runs cold (turn 2 spawns, no prompt id),
  // and so does a capture whose version is missing (unknown). 1.0.51 -> kept is W-ON. Base: 1.0.50 has prompt scope, so
  // it is scoped and parked. Mutant: keptFuigoFloorMet true for any answer -> RED at "W-FLOOR 1.0.50 cold".
  it("W-FLOOR flag ON: Fuigo 1.0.50 and an engine with no reported version are never kept", async () => {
    const old = await twoTurns("1.0.50", true);
    expect(old.promptIds, "W-FLOOR 1.0.50 cold").toEqual([null, null]);
    expect(old.spawned, "W-FLOOR 1.0.50 spawns").toBe(2);
    expect(infoLines.filter((line) => line.startsWith("acp frame-stale-prompt"))).toEqual([]);
  });
  it("W-FLOOR flag ON: an engine whose initialize reports no version is never kept (unknown = cold)", async () => {
    const capture = JSON.parse(readFileSync(capturePath("1.0.51"), "utf8"));
    delete capture.result._meta.agentVersion;
    const unknown = join(scratch, "initialize-unknown.json");
    writeFileSync(unknown, JSON.stringify(capture));
    const run = await twoTurns(unknown, true);
    expect(run.promptIds, "W-FLOOR unknown cold").toEqual([null, null]);
    expect(run.spawned, "W-FLOOR unknown spawns").toBe(2);
  });

  /** The same late frames plus one more that is not idle; the parked process must be closed for it. */
  const lateWith = async (extra: unknown) => {
    const outLog = join(scratch, "out.log");
    process.env.FAKE_ACP_OUTPUT_LOG = outLog;
    process.env.FAKE_ACP_PSCOPE_IDLE_LATE_MS = "150";
    if (extra) process.env.FAKE_ACP_PSCOPE_IDLE_EXTRA = JSON.stringify(extra);
    return twoTurns("1.0.51", true, async () => {
      // never throws: an engine retired before its late frames (the base) fails at the row's assertion, not here
      await until(() => existsSync(outLog) && readFileSync(outLog, "utf8").includes("_fuigo/queue/changed"), "the late idle frames").catch(() => undefined);
      await new Promise((resolve) => setTimeout(resolve, 300));
    });
  };

  // W-LATE (P15 REOPENED n4:23776, ASTRA pass 2 on b908734d66): the real engine's idle notifications (hooks_changed,
  // sessions/changed, queue/changed) and the config_option_update echo, all promptId null, may arrive after the process
  // parked. The parked reader (core.ts idleLine) reads and ignores them: turn 2 still adopts the kept process. Base
  // (b908734d66): the parked reader closes it on hooks_changed (post-turn-activity), so turn 2 spawns. Mutant: the
  // parked reader's engineIdle exemption removed -> RED at "W-LATE kept after late idle frames".
  it("W-LATE flag ON: idle notifications arriving after the park do not retire the kept 1.0.51 process", async () => {
    const run = await lateWith(undefined);
    expect(run.spawned, "W-LATE kept after late idle frames").toBe(1);
    expect(infoLines.filter((line) => line.startsWith("acp frame-stale-prompt"))).toEqual([]);
  });

  // W-LATE-WORK (self-review r46 H2): a listed method carrying work (a subagent) after the park closes the parked process
  // (post-turn-activity), so turn 2 spawns. Mutant: the session_notification kind list skipped -> RED at "W-LATE-WORK closed".
  it("W-LATE-WORK flag ON: a listed notification carrying work after the park closes the kept process", async () => {
    const run = await lateWith(SUBAGENT_FRAME);
    expect(run.spawned, "W-LATE-WORK closed").toBe(2);
  });

  // W-LATE-UNLISTED (self-review r46 H1, MAIN-RULING n4:23776 "anything else without a promptId still closes it"): an
  // unlisted engine notification with promptId null and no update, after the park, closes the parked process. Base
  // (d58e998fb6): the parked reader only closed on frames with an update, so the process was kept. Mutant: the parked
  // reader's no-update close removed -> RED at "W-LATE-UNLISTED closed".
  it("W-LATE-UNLISTED flag ON: an unlisted notification with no promptId after the park closes the kept process", async () => {
    const run = await lateWith({ method: "_fuigo/unlisted/changed", params: { _meta: { promptId: null, originPromptId: null } } });
    expect(run.spawned, "W-LATE-UNLISTED closed").toBe(2);
  });

  // W-LATE-UNLISTED-UPDATE (ASTRA r46 on 2c0c5fd8b8): an unlisted method with promptId null whose update is metadata-shaped
  // (session_info_update) after the park also closes the parked process; it never passes as trailing metadata. Base
  // (2c0c5fd8b8): kept. Mutant: the parked reader's promptless close removed -> RED at "W-LATE-UNLISTED-UPDATE closed".
  it("W-LATE-UNLISTED-UPDATE flag ON: an unlisted notification with a metadata update and no promptId after the park closes the kept process", async () => {
    const run = await lateWith({ method: "_fuigo/unlisted/changed", params: { update: { sessionUpdate: "session_info_update", title: "x" }, _meta: { promptId: null, originPromptId: null } } });
    expect(run.spawned, "W-LATE-UNLISTED-UPDATE closed").toBe(2);
  });

  const TITLE = "Fixture parked title";
  const TITLE_KIND = "session_info_update";
  const titleFrame = {
    method: "session/update",
    params: { sessionId: SESSION, _meta: NULL_META, update: { sessionUpdate: TITLE_KIND, title: TITLE } },
  };
  const { params: titleParams } = titleFrame;
  const nativePath = join(NATIVE_DIR, "t-fuigobump.ndjson");
  const nativeTrace = () => existsSync(nativePath) ? readFileSync(nativePath, "utf8") : "";
  const titleTurn = async (index: number, kind = TITLE_KIND) => {
    const offset = nativeTrace().length;
    expect(await turn({ text: `turn ${index + 1}`, ...(index ? { resumeCursor: SESSION } : {}) })).toMatchObject({ ok: true });
    const trace = () => nativeTrace().slice(offset);
    const frame = JSON.stringify({ sessionUpdate: kind }).slice(0, -1);
    await until(() => trace().includes(frame), "the driver to read the late update");
    const park = trace().indexOf('"acpPool":"park"');
    expect(park, "the native process parked before the update").toBeGreaterThanOrEqual(0);
    expect(trace().indexOf(frame), "the update arrived at the parked reader").toBeGreaterThan(park);
    return trace();
  };
  const startWithTitle = async (frame: unknown) => {
    process.env.FAKE_ACP_PSCOPE_EXTRA_LATE_MS = "179";
    process.env.FAKE_ACP_PSCOPE_IDLE_EXTRA = JSON.stringify(frame);
    await start("1.0.51", true);
  };

  it("W-TITLE keeps one process across ten successful turns with its own parked title", async () => {
    await startWithTitle(titleFrame);
    const traces: string[] = [];
    for (let index = 0; index < 10; index++) traces.push(await titleTurn(index));
    expect(spawns(), "own parked title keeps the engine for ten turns").toHaveLength(1);
    expect(prompts()).toHaveLength(10);
    expect(JSON.stringify([traces, recorder.events, readFileSync(rpcLog, "utf8")]), "parked title is discarded").not.toContain(TITLE);
  });

  const TITLE_NEGATIVES = [
    ["foreign session", { ...titleFrame, params: { ...titleParams, sessionId: "other-fixture-session" } }],
    ["missing session", { ...titleFrame, params: { _meta: NULL_META, update: titleParams.update } }],
    ["extra update key", { ...titleFrame, params: { ...titleParams, update: { ...titleParams.update, extra: true } } }],
    ["extra param key", { ...titleFrame, params: { ...titleParams, extra: true } }],
    ["non-null promptId", { ...titleFrame, params: { ...titleParams, _meta: { ...NULL_META, promptId: "other-fixture-prompt" } } }],
    ["non-null originPromptId", { ...titleFrame, params: { ...titleParams, _meta: { ...NULL_META, originPromptId: "other-fixture-prompt" } } }],
    ["work", { ...titleFrame, params: { ...titleParams, update: { ...titleParams.update, toolCallId: "fixture-call" } } }],
    ["request id", { ...titleFrame, id: 991 }],
    ["non-string title", { ...titleFrame, params: { ...titleParams, update: { ...titleParams.update, title: 17 } } }],
    ["different method", { ...titleFrame, method: "_fuigo/queue/changed" }],
    ["summary", { ...titleFrame, params: { ...titleParams, update: { ...titleParams.update, sessionUpdate: "session_summary_generated" } } }],
  ] as const;
  it.each(TITLE_NEGATIVES)("W-TITLE rejects %s at the parked reader", async (name, frame) => {
    await startWithTitle(frame);
    await titleTurn(0, frame.params.update.sessionUpdate);
    expect(infoLines.filter((line) => line.startsWith("acp close thread=t-fuigobump reason=post-turn-activity frame=")), name).toHaveLength(1);
    const [retired] = spawns();
    await until(() => !alive(retired), "the retired process to exit");
    expect(await turn({ text: "next turn", resumeCursor: SESSION })).toMatchObject({ ok: true });
    expect(spawns()).toHaveLength(2);
  });

  // W-TITLE-INTURN (MAIN-RULING :43465 Linux app canary: the real 1.0.52 sends its title on a new chat right after the
  // turn_completed, before the park): the same exact frame (n4:25834 (1)) read by the dispatch is dropped and the process
  // stays fit. Base (19ab0e4c16): frame-stale-prompt marks it unfit, so turn 2 spawns. Mutant: the dispatch's
  // isExactTitleFrame pass removed -> RED at "W-TITLE-INTURN kept". Every other shape still retires it (the rows below).
  it("W-TITLE-INTURN its own title right after turn_completed keeps the process and is discarded", async () => {
    process.env.FAKE_ACP_PSCOPE_IDLE_EXTRA = JSON.stringify(titleFrame);
    const run = await twoTurns("1.0.51", true);
    expect(run.spawned, "W-TITLE-INTURN kept").toBe(1);
    expect(infoLines.filter((line) => line.startsWith("acp frame-stale-prompt")), "W-TITLE-INTURN no stale frame").toEqual([]);
    expect(JSON.stringify([recorder.events, readFileSync(rpcLog, "utf8")]), "W-TITLE-INTURN title discarded").not.toContain(TITLE);
  });
  // A foreign session's frame and queue/changed (engine idle, n4:23776) are settled by the dispatch before this check on base
  // and tip alike; the shared predicate's session and method clauses are guarded by the parked rows above.
  const SETTLED_BEFORE = new Set(["foreign session", "different method"]);
  it.each(TITLE_NEGATIVES.filter(([name]) => !SETTLED_BEFORE.has(name)))("W-TITLE-INTURN rejects %s right after turn_completed", async (name, frame) => {
    process.env.FAKE_ACP_PSCOPE_IDLE_EXTRA = JSON.stringify(frame);
    const run = await twoTurns("1.0.51", true);
    expect(run.spawned, `W-TITLE-INTURN ${name} retired`).toBe(2);
  });

  // W-HOOKS (OPUS :24380, ASTRA :24324 High 2): a promptless hooks_changed or plugins_changed that lists hooks or plugins is
  // the project's config changing, not the engine idling: after the park, or during the prompt, it retires the process. Base
  // (56798a13e5): any hooks_changed/plugins_changed is idle (kept). Mutants: the hooks check dropped -> RED at the two hooks rows;
  // the plugins check dropped -> RED at "W-PLUGINS retired".
  const HOOKS_FRAME = { method: "_fuigo/session_notification", params: { sessionId: SESSION, update: { sessionUpdate: "hooks_changed", hooks: [{ event: "PreToolUse", command: "fixture-hook" }], project_trusted: true }, _meta: NULL_META } };
  const PLUGINS_FRAME = { method: "_fuigo/session_notification", params: { sessionId: SESSION, update: { sessionUpdate: "plugins_changed", plugins: [{ name: "fixture-plugin" }] }, _meta: NULL_META } };
  it("W-HOOKS-LATE flag ON: a promptless hooks_changed listing hooks after the park retires the process", async () => {
    const run = await lateWith(HOOKS_FRAME);
    expect(run.spawned, "W-HOOKS-LATE retired").toBe(2);
  });
  it("W-HOOKS-INTURN flag ON: a promptless hooks_changed listing hooks during the prompt retires the process", async () => {
    process.env.FAKE_ACP_PSCOPE_IDLE_EXTRA = JSON.stringify(HOOKS_FRAME);
    const run = await twoTurns("1.0.51", true);
    expect(run.spawned, "W-HOOKS-INTURN retired").toBe(2);
  });
  it("W-PLUGINS flag ON: a promptless plugins_changed listing plugins retires the process", async () => {
    const run = await lateWith(PLUGINS_FRAME);
    expect(run.spawned, "W-PLUGINS retired").toBe(2);
  });

  /** MAIN-RULING P15 D5 (n4:24026, n4:24407): three turns on one kept 1.0.51 process, turn 2 changing the model, which Murage sets
   *  with session/set_model (or set_config_option, `driver`) and the engine echoes as a config_option_update with promptId null (inline, or after the park). */
  const modelTurns = async (late = false, driver = SetDriver) => {
    const outLog = join(scratch, "out.log");
    process.env.FAKE_ACP_OUTPUT_LOG = outLog;
    process.env.FAKE_ACP_MODELS = "m-one,m-two";
    if (late) process.env.FAKE_ACP_PSCOPE_IDLE_LATE_MS = "150";
    process.env.FAKE_ACP_INIT_CAPTURE = capturePath("1.0.51");
    setWarmAcpReuseSource(() => ({ warmAcpReuse: true }));
    instance = await driver.create({ instanceId: "fuigobump-echo", displayName: "Fuigo Bump", environment: {}, enabled: true, config: { cli: FAKE_CLI, fullAuto: false } });
    recorder = recordEvents(instance.adapter);
    const echoes = () => (existsSync(outLog) ? readFileSync(outLog, "utf8").split("config_option_update").length - 1 : 0);
    const setsNow = () => (existsSync(rpcLog) ? readFileSync(rpcLog, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as { method: string; params: any }) : [])
      .filter((row) => row.method === "session/set_model" || row.method === "session/set_config_option")
      .map((row) => (row.method === "session/set_model" ? `model=${row.params?.modelId}` : `${row.params?.configId}=${row.params?.value}`));
    // each turn's own echo has arrived (inline, or after the park) before the next turn; never throws: a missing echo fails at
    // the row's echo count, not here
    const settled = async () => { if (late) { await until(() => echoes() >= setsNow().length, "the late echo").catch(() => undefined); await new Promise((resolve) => setTimeout(resolve, 100)); } };
    expect(await turn({ text: "one", model: "m-one" })).toMatchObject({ ok: true });
    await settled();
    expect(await turn({ text: "two", model: "m-two", resumeCursor: SESSION })).toMatchObject({ ok: true });
    await settled();
    expect(await turn({ text: "three", model: "m-two", resumeCursor: SESSION })).toMatchObject({ ok: true });
    await settled();
    const sets = setsNow();
    return { spawned: spawns().length, sets, echoes: echoes() };
  };

  // W-ECHO (D5, guard): the echo of Murage's own model set on the kept process is status: turn 3 still adopts it. The sets and
  // their echoes really happen (positive controls). Mutant: configEcho never matches -> RED at "W-ECHO kept".
  it("W-ECHO flag ON: the echo of Murage's own model set keeps the 1.0.51 process", async () => {
    const run = await modelTurns();
    expect(run.sets, "W-ECHO Murage set m-two").toContain("model=m-two");
    expect(run.echoes, "W-ECHO the engine echoed each set").toBe(run.sets.length);
    expect(run.spawned, "W-ECHO kept").toBe(1);
  });

  // W-ECHO-CFG (D5, n4:24407 "one row stays on set_config_option"): the same echo of a session/set_config_option keeps the process.
  // Mutant: the set_config_option record dropped from writeTo -> RED at "W-ECHO-CFG kept".
  it("W-ECHO-CFG flag ON: the echo of Murage's own session/set_config_option keeps the 1.0.51 process", async () => {
    const run = await modelTurns(false, CfgDriver);
    expect(run.sets, "W-ECHO-CFG Murage set m-two").toContain("model=m-two");
    expect(run.echoes, "W-ECHO-CFG the engine echoed each set").toBe(run.sets.length);
    expect(run.spawned, "W-ECHO-CFG kept").toBe(1);
  });

  // W-ECHO-LATE (D5, guard): the same echo arriving after the park is read by the parked reader against the set this process took.
  // Mutant: the parked reader's checks dropped (configEcho absent) -> RED at "W-ECHO-LATE kept".
  it("W-ECHO-LATE flag ON: the echo of Murage's own set arriving after the park keeps the process", async () => {
    const run = await modelTurns(true);
    expect(run.sets).toContain("model=m-two");
    expect(run.echoes, "W-ECHO-LATE the engine echoed each set").toBe(run.sets.length);
    expect(run.spawned, "W-ECHO-LATE kept").toBe(1);
  });

  // W-ECHO-VALUE (D5): an echo whose value is not the one Murage set is stale: the process retires and turn 3 spawns. Base
  // (12860ac7bd): any promptless config_option_update is status, so it is kept. Mutant: match the option id only -> RED.
  it("W-ECHO-VALUE flag ON: an echo with another value than Murage set retires the process", async () => {
    process.env.FAKE_ACP_PSCOPE_ECHO_VALUE = "m-one";
    const run = await modelTurns();
    expect(run.sets).toContain("model=m-two");
    expect(run.spawned, "W-ECHO-VALUE retired").toBe(2);
  });

  // W-ECHO-UNSENT (D5, ASTRA on 12860ac7bd core.ts:3190): a config_option_update Murage never set (no session/set_config_option on
  // this process) is stale and retires it. Base: kept. Mutant: configEcho true without a matching set -> RED at "W-ECHO-UNSENT retired".
  it("W-ECHO-UNSENT flag ON: a config_option_update with no set from Murage retires the process", async () => {
    process.env.FAKE_ACP_PSCOPE_IDLE_EXTRA = JSON.stringify({ method: "session/update", params: { sessionId: SESSION, update: { sessionUpdate: "config_option_update", configOptions: [{ id: "model", currentValue: "m-one" }] }, _meta: NULL_META } });
    const run = await twoTurns("1.0.51", true);
    expect(run.spawned, "W-ECHO-UNSENT retired").toBe(2);
  });

  // W-ECHO-WORK (ASTRA on 12860ac7bd core.ts:721): a status kind carrying work (a tool call id) is stale. Base: kept. Mutant: the
  // classifier's carriesWork guard removed -> RED at "W-ECHO-WORK retired".
  it("W-ECHO-WORK flag ON: a promptless status kind that carries a tool call retires the process", async () => {
    process.env.FAKE_ACP_PSCOPE_IDLE_EXTRA = JSON.stringify({ method: "session/update", params: { sessionId: SESSION, update: { sessionUpdate: "available_commands_update", toolCallId: "tc-hidden", availableCommands: [] }, _meta: NULL_META } });
    const run = await twoTurns("1.0.51", true);
    expect(run.spawned, "W-ECHO-WORK retired").toBe(2);
  });

  // W-ECHO-COLD (D5, self-review r47 H1): turn 1 is cold, so its model set and the set's echo pass before classification is on;
  // after the park the engine sends a promptless config_option_update of its own that shows the same model. No set of Murage's
  // is waiting for it: stale, the parked process retires and turn 2 spawns. Base (1de1112954): the cold set stayed pending and
  // vouched for it (kept). Mutant: the pre-classification consume removed -> RED at "W-ECHO-COLD retired".
  it("W-ECHO-COLD flag ON: a promptless config update after the park is stale even when a cold turn set that model", async () => {
    process.env.FAKE_ACP_MODELS = "m-one,m-two";
    process.env.FAKE_ACP_PSCOPE_EXTRA_LATE_MS = "150";
    process.env.FAKE_ACP_PSCOPE_IDLE_EXTRA = JSON.stringify({ method: "session/update", params: { sessionId: SESSION, update: { sessionUpdate: "config_option_update", configOptions: [{ id: "model", currentValue: "m-two" }] }, _meta: NULL_META } });
    const outLog = join(scratch, "out.log");
    process.env.FAKE_ACP_OUTPUT_LOG = outLog;
    process.env.FAKE_ACP_INIT_CAPTURE = capturePath("1.0.51");
    setWarmAcpReuseSource(() => ({ warmAcpReuse: true }));
    instance = await SetDriver.create({ instanceId: "fuigobump-cold", displayName: "Fuigo Bump", environment: {}, enabled: true, config: { cli: FAKE_CLI, fullAuto: false } });
    recorder = recordEvents(instance.adapter);
    expect(await turn({ text: "one", model: "m-two" })).toMatchObject({ ok: true });
    // never throws: the late frame that never comes fails at the positive control below
    await until(() => existsSync(outLog) && readFileSync(outLog, "utf8").split("config_option_update").length - 1 >= 2, "the late update").catch(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(readFileSync(outLog, "utf8").split("config_option_update").length - 1, "W-ECHO-COLD echo + late update sent").toBe(2);
    expect(await turn({ text: "two", model: "m-two", resumeCursor: SESSION })).toMatchObject({ ok: true });
    expect(spawns().length, "W-ECHO-COLD retired").toBe(2);
  });

  // W-ECHO-REFUSED (MAIN-RULING n4:24407 term (2)): the engine refuses turn 1's session/set_model m-two with -32602 (the turn runs,
  // as a cold flux-auto pick does), then after the park sends a promptless config_option_update naming m-two. A refused set vouches
  // for nothing: stale, the parked process retires and turn 2 spawns. Declared pre-fix = term (1) alone (ec950e34d7): the refused set
  // stayed pending and vouched for it (kept). Mutant: the refused-set removal dropped -> RED at "W-ECHO-REFUSED retired".
  it("W-ECHO-REFUSED flag ON: a promptless config update naming a model whose set the engine refused retires the process", async () => {
    const gate = join(scratch, "set-model-gate");
    writeFileSync(gate, "");
    process.env.FAKE_ACP_SET_MODEL_GATE = gate;
    process.env.FAKE_ACP_SET_MODEL_GATE_ANSWER = "refuse";
    process.env.FAKE_ACP_DUMP = join(scratch, "dump");
    process.env.FAKE_ACP_MODELS = "m-one,m-two";
    process.env.FAKE_ACP_PSCOPE_EXTRA_LATE_MS = "150";
    process.env.FAKE_ACP_PSCOPE_IDLE_EXTRA = JSON.stringify({ method: "session/update", params: { sessionId: SESSION, update: { sessionUpdate: "config_option_update", configOptions: [{ id: "model", currentValue: "m-two" }] }, _meta: NULL_META } });
    const outLog = join(scratch, "out.log");
    process.env.FAKE_ACP_OUTPUT_LOG = outLog;
    process.env.FAKE_ACP_INIT_CAPTURE = capturePath("1.0.51");
    setWarmAcpReuseSource(() => ({ warmAcpReuse: true }));
    instance = await PassRefusalDriver.create({ instanceId: "fuigobump-refused", displayName: "Fuigo Bump", environment: {}, enabled: true, config: { cli: FAKE_CLI, fullAuto: false } });
    recorder = recordEvents(instance.adapter);
    expect(await turn({ text: "one", model: "m-two" })).toMatchObject({ ok: true });
    // never throws: the late frame that never comes fails at the positive control below
    await until(() => existsSync(outLog) && readFileSync(outLog, "utf8").includes("config_option_update"), "the late update").catch(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 150));
    // positive controls: the set really was refused (no echo of it) and the late update really was sent
    expect(JSON.parse(readFileSync(`${process.env.FAKE_ACP_DUMP}.setmodel.json`, "utf8")), "W-ECHO-REFUSED set_model m-two sent").toEqual(["m-two"]);
    expect(readFileSync(outLog, "utf8").split("config_option_update").length - 1, "W-ECHO-REFUSED late update only").toBe(1);
    expect(await turn({ text: "two", model: "m-two", resumeCursor: SESSION })).toMatchObject({ ok: true });
    expect(spawns().length, "W-ECHO-REFUSED retired").toBe(2);
  });

  // W-ECHO-CURRENT (MAIN-RULING n4:24407 term (3), OPUS :24380 Medium): turn 1 sets m-two with session/set_model; the engine accepts
  // it and echoes it during the prompt stamped with that prompt's own id, then sends a promptless config_option_update naming m-two.
  // The stamped echo consumed the set, so the promptless one has no set to answer: stale, the process retires and turn 2 spawns.
  // Declared pre-fix = terms (1)+(2) (9cd1deefe2): the stamped echo returned 'current' and left the set pending, so the promptless
  // update consumed it as status (kept). Mutant: consume only promptless echoes -> RED at "W-ECHO-CURRENT retired".
  it("W-ECHO-CURRENT flag ON: an echo stamped with the current prompt id consumes its set, so a later promptless one retires", async () => {
    process.env.FAKE_ACP_MODELS = "m-one";
    const update = { sessionUpdate: "config_option_update", configOptions: [{ id: "model", currentValue: "m-two" }] };
    // the first frame carries no _meta: the fake stamps it with the prompt id of the prompt it is answering
    process.env.FAKE_ACP_PSCOPE_IDLE_EXTRA = JSON.stringify([{ method: "session/update", params: { sessionId: SESSION, update } },
      { method: "session/update", params: { sessionId: SESSION, update, _meta: NULL_META } }]);
    const outLog = join(scratch, "out.log");
    process.env.FAKE_ACP_OUTPUT_LOG = outLog;
    process.env.FAKE_ACP_INIT_CAPTURE = capturePath("1.0.51");
    setWarmAcpReuseSource(() => ({ warmAcpReuse: true }));
    instance = await SetDriver.create({ instanceId: "fuigobump-current", displayName: "Fuigo Bump", environment: {}, enabled: true, config: { cli: FAKE_CLI, fullAuto: false } });
    recorder = recordEvents(instance.adapter);
    expect(await turn({ text: "one", model: "m-two" })).toMatchObject({ ok: true });
    // positive controls: Murage set m-two, and the engine's two updates went out, the first stamped with turn 1's prompt id
    const sets = readFileSync(rpcLog, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as { method: string; params: any }).filter((row) => row.method === "session/set_model");
    expect(sets.map((row) => row.params?.modelId), "W-ECHO-CURRENT set m-two").toEqual(["m-two"]);
    const echoes = readFileSync(outLog, "utf8").split("\n").filter((line) => line.includes("config_option_update")).map((line) => JSON.parse(line).params?._meta?.promptId);
    expect(echoes, "W-ECHO-CURRENT stamped echo, then promptless").toEqual([prompts()[0]?.params?._meta?.promptId, null]);
    expect(typeof echoes[0], "W-ECHO-CURRENT first echo stamped").toBe("string");
    expect(await turn({ text: "two", model: "m-two", resumeCursor: SESSION })).toMatchObject({ ok: true });
    expect(spawns().length, "W-ECHO-CURRENT retired").toBe(2);
  });

  /** MAIN-RULING P15 D6 (n4:24026): two turns with the owner's connector `notes` mounted; `frame` follows each turn's own frames. */
  const connectorTurns = async (frame: unknown, second = "notes", late = false) => {
    process.env.FAKE_ACP_PSCOPE_IDLE_EXTRA = JSON.stringify(frame);
    // the engine holds its connectors, as the real one does: an engine that lost them is never taken again
    Object.assign(process.env, { FAKE_ACP_MCP_CONNECT: "1", FAKE_ACP_MCP_READY_AFTER_LIST: "1", FAKE_ACP_MCP_BATCH: "1" });
    if (late) process.env.FAKE_ACP_PSCOPE_EXTRA_LATE_MS = "150";
    process.env.FAKE_ACP_INIT_CAPTURE = capturePath("1.0.51");
    // the decided owner's mounted turn on a prompt-scoped Fuigo pools only with both flags (MAIN-RULING n4:20700, core.ts mountedReuse)
    setWarmAcpReuseSource(() => ({ warmAcpReuse: true }));
    setWarmS2rSource(() => ({ warmS2r: true }));
    instance = await ConnectorDriver.create({ instanceId: "fuigobump-mcp", displayName: "Fuigo Bump", environment: {}, enabled: true, config: { cli: FAKE_CLI, fullAuto: false } });
    recorder = recordEvents(instance.adapter);
    const mount = (name: string) => ({ custom: { [name]: { command: process.execPath, args: [IDLE_MCP], env: {} } } });
    const owner = { botId: "bot-pscope", audience: "owner" as const, decidedOwner: true };
    expect(await turn({ text: "one", integrations: mount("notes"), warmIdentity: owner, hostPowerOwnerTurn: true })).toMatchObject({ ok: true });
    // the late frame(s) have arrived at the parked process before turn 2 (each one logs an acp close or nothing)
    if (late) await new Promise((resolve) => setTimeout(resolve, 400));
    expect(await turn({ text: "two", integrations: mount(second), warmIdentity: owner, hostPowerOwnerTurn: true, resumeCursor: SESSION })).toMatchObject({ ok: true });
    return { spawned: spawns().length, stale: infoLines.filter((line) => line.startsWith("acp frame-stale-prompt")) };
  };

  // W-SS (D6): a server_status for the connector in the session's config that the config predicate passes is status: kept. Base
  // (12860ac7bd): every promptless server_status is stale (R2 7/10 on the real 1.0.51). Mutant: serverStatus never passes -> RED.
  it("W-SS flag ON: a server_status for a mounted connector that the config predicate passes keeps the process", async () => {
    const run = await connectorTurns(serverStatus("notes"));
    expect(run.stale, "W-SS no stale frame").toEqual([]);
    expect(run.spawned, "W-SS kept").toBe(1);
  });

  /** MAIN-RULING n4:24298 + n4:24343, real 1.0.51 (r48 proof run proofR2b): after each mounted turn, once the turn's relay is
   *  closed, the engine reports it (unavailable / transport_closed) and then fails to restart that server itself (unavailable /
   *  restart_failed, with a free-text detail). The proof the rulings ask for did not hold, so no exception was added. */
  const relayClosedThenRestartFailed = [
    { method: "_fuigo/mcp/server_status", params: { name: "notes", status: "unavailable", reason: "transport_closed", source: "local", sessionId: SESSION, tools: null, _meta: NULL_META } },
    { method: "_fuigo/mcp/server_status", params: { name: "notes", status: "unavailable", reason: "restart_failed", detail: "attempt 1 of 3: MCP server 'notes' handshake failed: connection closed: initialize response", source: "local", sessionId: SESSION, tools: null, _meta: NULL_META } },
  ];

  // W-SS-TC (n4:24298 + n4:24343, guard: D6 stays as ruled on 1.0.51): the real post-turn pair after the park retires the
  // process, so a mounted turn runs cold. Mutant: serverStatus always passes -> RED at "W-SS-TC retired".
  it("W-SS-TC flag ON: the real 1.0.51 transport_closed + restart_failed after a mounted turn retires the process", async () => {
    const run = await connectorTurns(relayClosedThenRestartFailed, "notes", true);
    expect(run.spawned, "W-SS-TC retired").toBe(2);
  });

  // W-SS-OUTSIDE (D6 row 1, guard): a server outside the config (no tool list, so the predicate alone would pass it) retires the
  // process. Mutant: the session-config name check dropped -> RED at "W-SS-OUTSIDE retired".
  it("W-SS-OUTSIDE flag ON: a server_status for a server outside the session's config retires the process", async () => {
    const run = await connectorTurns(serverStatus("elsewhere", "ready", null));
    expect(run.spawned, "W-SS-OUTSIDE retired").toBe(2);
  });

  // W-SS-FAILED (D6 row 3, guard): a failed status for the mounted connector retires the process. Mutant: the config predicate
  // dropped (name check only) -> RED at "W-SS-FAILED retired".
  it("W-SS-FAILED flag ON: a failed server_status for the mounted connector retires the process", async () => {
    const run = await connectorTurns(serverStatus("notes", "failed"));
    expect(run.spawned, "W-SS-FAILED retired").toBe(2);
  });

  // W-SS-CHANGED (D6 row 2, guard): turn 2 mounts another connector (a changed config) while the status frames still name the old
  // one: turn 2 never adopts the process that served the old config, it spawns. Held by the spawn contract (the mounted servers
  // are in contractKey), not by the status check; recorded as a guard with no targeted mutant of this lane's code.
  it("W-SS-CHANGED flag ON: a changed connector config never adopts the process of the old config", async () => {
    const run = await connectorTurns(serverStatus("notes"), "notes-b");
    expect(run.spawned, "W-SS-CHANGED retired").toBe(2);
    expect(infoLines.filter((line) => line.startsWith("acp dispatch thread=t-fuigobump")).map((line) => line.includes("process=reused")), "W-SS-CHANGED no adoption").toEqual([false, false]);
  });

  // W-WORK (guard, Opus self-review H1 on 82b5083001): a listed idle method that carries work is not idle. A
  // `_fuigo/session_notification` with promptId null reporting a subagent still retires the process (frame-stale-prompt),
  // so turn 2 spawns. Mutant: the session_notification kind list skipped (any kind idle, the 82b5083001 rule) -> RED at
  // "W-WORK retired".
  it("W-WORK flag ON: a listed engine notification that carries work (a subagent) still retires the process", async () => {
    process.env.FAKE_ACP_PSCOPE_IDLE_EXTRA = JSON.stringify(SUBAGENT_FRAME);
    const run = await twoTurns("1.0.51", true);
    expect(run.spawned, "W-WORK retired").toBe(2);
    // each turn's engine sends the work frame once; the idle frames beside it never count as stale
    const stale = infoLines.filter((line) => line.startsWith("acp frame-stale-prompt"));
    expect(stale.map((line) => line.includes("method=_fuigo/session_notification")), "W-WORK reason").toEqual([true, true]);
  });

  // W-WIRE (guard, Fuigo 1.0.47 drops JSON array lines, payloads with embedded line breaks and lines over 64 MiB): every
  // line Murage writes to the bundled Fuigo is one JSON object, a prompt with line breaks included. Read on the raw stdin
  // bytes before any parse. Mutants: engineJsonLine batches ([value]) or pretty-prints -> RED at "W-WIRE one object per line".
  it("W-WIRE every line Murage writes to Fuigo is a single JSON object, a multi-line prompt included", async () => {
    const rawLog = join(scratch, "raw-in.log");
    process.env.FAKE_ACP_RAW_IN_LOG = rawLog;
    process.env.FAKE_ACP_INIT_CAPTURE = capturePath(FUIGO_VERSION);
    instance = await Driver.create({ instanceId: "fuigobump-wire", displayName: "Fuigo Bump", environment: {}, enabled: true, config: { cli: FAKE_CLI, fullAuto: false } });
    recorder = recordEvents(instance.adapter);
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-fuigobump-wire", text: "line one\nline two\r\nline three" });
    const raw = () => (existsSync(rawLog) ? readFileSync(rawLog, "utf8").split("\n").filter(Boolean).map((row) => JSON.parse(row) as string) : []);
    await until(() => raw().some((line) => line.includes("session/prompt")), "the prompt line", 3_000).catch(() => undefined);
    const shape = (line: string) => { try { const value = JSON.parse(line); return value !== null && typeof value === "object" && !Array.isArray(value) ? "object" : "other"; } catch { return "unparsed"; } };
    const lines = raw();
    expect(lines.length).toBeGreaterThan(0);
    expect(lines.map(shape), "W-WIRE one object per line").toEqual(lines.map(() => "object"));
    expect(lines.every((line) => Buffer.byteLength(line) < 64 * 1024 * 1024)).toBe(true);
    const prompt = lines.map((line) => JSON.parse(line)).find((value) => value.method === "session/prompt");
    expect(JSON.stringify(prompt?.params?.prompt), "W-WIRE prompt text intact").toContain("line one\\nline two\\r\\nline three");
  });

  // W-BIG (Fuigo 1.0.47 drops a client line over 64 MiB unread, so its request would never be answered): a prompt over the
  // limit never reaches the engine and the turn ends with the visible reason instead of waiting. Base: the line is written.
  // Mutant: the ACP line cap removed (approval-delivery.ts) -> RED at "W-BIG never written".
  it("W-BIG a prompt line over 64 MiB is never written to Fuigo; the turn ends with the reason", async () => {
    const rawLog = join(scratch, "raw-in-big.log");
    process.env.FAKE_ACP_RAW_IN_LOG = rawLog;
    process.env.FAKE_ACP_INIT_CAPTURE = capturePath(FUIGO_VERSION);
    instance = await Driver.create({ instanceId: "fuigobump-big", displayName: "Fuigo Bump", environment: {}, enabled: true, config: { cli: FAKE_CLI, fullAuto: false } });
    recorder = recordEvents(instance.adapter);
    const { turnId } = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-fuigobump-big", text: "x".repeat(64 * 1024 * 1024 + 1) });
    const sizesNow = () => (existsSync(rawLog) ? readFileSync(rawLog, "utf8").split("\n").filter(Boolean).map((row) => Buffer.byteLength(JSON.parse(row) as string)) : []);
    // Bounded: the turn ends (refused) or the oversized line reaches the engine (base), whichever comes first. The wait
    // never throws, so a refusal that is dropped (no turn end) still fails at the assertions below, not at a timeout.
    await until(() => recorder.events.some((event) => event.type === "turn.completed" && event.turnId === turnId) || sizesNow().some((bytes) => bytes > 64 * 1024 * 1024), "the turn to end or the line to arrive", 20_000).catch(() => undefined);
    const sizes = sizesNow();
    expect(sizes.filter((bytes) => bytes > 64 * 1024 * 1024), "W-BIG never written").toEqual([]);
    const events = recorder.events.filter((event) => event.turnId === turnId);
    expect(events.find((event) => event.type === "turn.completed"), "W-BIG turn ends not ok").toMatchObject({ ok: false });
    expect(JSON.stringify(events), "W-BIG reason shown").toContain("too large for the engine");
  });
});
