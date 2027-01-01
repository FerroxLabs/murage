import { c11FixtureIntegrations } from "../../testing/c11-mount-fixture.ts";
import { fileURLToPath as fixtureFilePath } from "node:url";
const IDLE_MCP = fixtureFilePath(new URL("../../testing/fake-idle-mcp.mjs", import.meta.url));
import { useOutsideStoreFixture } from "../../testing/outside-store-fixture.ts";
import { fixtureBotFolder } from "../../testing/bot-folder-fixture.ts";
// The ACP engine process pool (upstream 4b0dabc6, #1575), against the shared
// fake ACP CLI. One process per thread is kept between turns ONLY when
// nothing that matters changed, and it is closed on every path that retires
// a thread: a contract change, a reset (#1562), an interrupt, an idle
// timeout, its own crash, stopAll and dispose. Each test counts real
// processes (FAKE_ACP_SPAWN_LOG) and real requests (FAKE_ACP_RPC_LOG), so a
// "reuse" that quietly respawned, or a "close" that left a process behind,
// fails here.
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { appendFileSync, chmodSync, existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";

import { ensureDirs } from "../../config.ts";
import type { ProviderInstance, RuntimeEvent, SendTurnInput } from "../../contracts.ts";
import { removeTempDir } from "../../testing/cleanup.ts";
import { recordAdmittedEvents as recordEvents, type EventRecorder } from "../../testing/admitted-events.ts";
import { fixtureCredentialFingerprint } from "../../testing/fixture-dump.ts";
import { ProviderStopUnconfirmedError } from "../child-teardown.ts";
import { openCodeDestinationAnswer } from "../../opencode-destination.ts";
import { PrewarmRefused, warmPool } from "../warm-pool.ts";
import { cacheEnvFromProcess, markMountIncomplete, markMountReady } from "../../connector-cache.ts";
import { acpPoolingEnabled, createAcpDriver, resetAcpMcpReadinessForTests, type AcpSupport } from "./core.ts";
import { removeTempDirSync } from "../../testing/cleanup.ts";

// A close that never reports the process gone, switched on by one test (everything else passes through).
const stopHook = vi.hoisted(() => ({ hang: null as null | Promise<boolean> }));
vi.mock("../../procs.ts", async (original) => {
  const actual = await original<typeof import("../../procs.ts")>();
  return { ...actual, awaitCliTreeStopped: (...args: Parameters<typeof actual.awaitCliTreeStopped>) => (stopHook.hang ? stopHook.hang : actual.awaitCliTreeStopped(...args)) };
});

const FAKE_CLI = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "testing", "fake-acp-cli.ts");

/** A pooled harness shaped like Fuigo: the model rides argv, MCP readiness is
 *  announced, and a sign-in method is advertised. */
const POOL_SUPPORT: AcpSupport = {
  driverKind: "poolTest",
  fluxReach: () => "elsewhere" as const, // U05: a fixture engine that never reaches Flux
  displayName: "Pool Test",
  asksBeforeReads: true,
  models: { default: "m-one", options: [{ id: "m-one", label: "One" }, { id: "m-two", label: "Two" }] },
  defaultCli: "fake-pool",
  nativeSource: "pool.acp",
  loginNote: "never reached",
  spawnArgs: (_config, turn) => ["agent", ...(turn.model ? ["-m", turn.model] : []), "stdio"],
  pickAuthMethod: (methods) => methods[0]?.id ?? null,
  authFailure: "continue",
  isAuthenticated: () => true,
  mcpReadyNotification: "_fuigo/mcp_initialized",
  pooledSessions: true,
};
const PoolDriver = createAcpDriver(POOL_SUPPORT);
/** The same harness without the opt-in: every turn is its own process. */
const UnpooledDriver = createAcpDriver({ ...POOL_SUPPORT, driverKind: "unpooledTest", pooledSessions: false });

const SESSION = "fake-acp-session";
/** A zombie has exited: it only waits to be reaped, and in a container whose
 *  PID 1 is no init a killed orphan is never reaped. kill(pid, 0) still
 *  succeeds on one, so the state decides. */
const zombie = (pid: number) => {
  try {
    return execFileSync("ps", ["-o", "stat=", "-p", String(pid)], { windowsHide: true, encoding: "utf8" }).trim().startsWith("Z");
  } catch {
    // ps finds no such process when a zombie is reaped between the kill probe and ps: a pid that is gone now is not alive
    try {
      process.kill(pid, 0);
      return false;
    } catch {
      return true;
    }
  }
};
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
  return process.platform === "win32" || !zombie(pid);
};
async function until(check: () => boolean, what: string, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

// The generic poolTest driver can opt in on POSIX. Windows qualifies only Fuigo in fuigo-warm-real-1026.test.ts.
describe.skipIf(process.platform === "win32")("ACP process pool (fake CLI)", () => {
  let instance: ProviderInstance | undefined;
  let recorder: EventRecorder;
  let scratch: string;
  let spawnLog: string;
  let rpcLog: string;
  let infoLines: string[] = [];
  let infoSpy: ReturnType<typeof vi.spyOn> | undefined;
  const logged = (text: string) => infoLines.some((line) => line.includes(text));
  /** The reused process was closed for a child it should not carry. Windows has no argv probe, so there the
   *  same close is reported as an unavailable probe (or by the park check) rather than pre-prompt-leftover. */
  const closedForLeftover = () => logged("acp close thread=t-pool reason=pre-prompt-leftover")
    || (process.platform === "win32" && (logged("acp close thread=t-pool reason=process probe unavailable") || logged("acp close thread=t-pool reason=post-turn-descendant")));
  /** Windows' process listing (PowerShell) takes seconds, so an activity window sized for POSIX lapses mid-turn. */
  const windowMs = (posix: number) => String(process.platform === "win32" ? 5_000 : posix);

  const spawns = () => (existsSync(spawnLog) ? readFileSync(spawnLog, "utf8").split("\n").filter(Boolean).map(Number) : []);
  const rpc = () => (existsSync(rpcLog)
    ? readFileSync(rpcLog, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as { pid: number; method: string; noReplay?: true; agentsToken?: string })
    : []);
  const calls = (method: string) => rpc().filter((entry) => entry.method === method);

  const create = async (driver = PoolDriver) => {
    instance = await driver.create({
      instanceId: "pool-test",
      displayName: "Pool Test",
      environment: {},
      enabled: true,
      config: { cli: FAKE_CLI, fullAuto: false },
    });
    recorder = recordEvents(instance.adapter);
    return instance;
  };
  /** A fresh capability token per turn, the way the harness mints them. */
  const agents = (): NonNullable<SendTurnInput["integrations"]> => ({
    agents: { command: process.execPath, args: [IDLE_MCP], env: { MURAGE_COMMS_TOKEN: `turn-${randomUUID()}`, FIXTURE_REVISION_RECEIPT: join(scratch, "mount-receipts.jsonl") } },
  });
  /** An agents server the fake really runs (as `sleep 300`), with a fresh token per turn. */
  const mcpAgents = (): NonNullable<SendTurnInput["integrations"]> => ({
    agents: { command: "sleep", args: ["300"], env: { MURAGE_COMMS_TOKEN: `turn-${randomUUID()}`, FIXTURE_REVISION_RECEIPT: join(scratch, "mount-receipts.jsonl") } },
  });
  const turn = async (input: Omit<SendTurnInput, "threadId"> & { threadId?: string }) => {
    const { turnId } = await instance!.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-pool", ...input });
    const done = await recorder.until((event) => event.type === "turn.completed" && event.turnId === turnId);
    return { turnId, done: done as Extract<RuntimeEvent, { type: "turn.completed" }> };
  };

  it.each(["stopAll", "dispose"] as const)("%s drains other threads before reporting an unconfirmed destination stop", async action => {
    // Each case uses two threads: a held probe and another with either an
    // active pooled turn or an idle pooled child. Exercise both ownership states.
    for (const state of ["active", "idle"] as const) {
      const gate = join(scratch, `gate-${state}`);
      process.env.FAKE_ACP_MODE = "echo-gated";
      process.env.FAKE_ACP_GATE_FILE = gate;
      appendFileSync(gate, "open");
      let entered!: () => void;
      const entry = new Promise<void>(resolve => { entered = resolve; });
      const failure = new ProviderStopUnconfirmedError("poolTest", { closeConfirmed: false, reason: "timeout" });
      await create(createAcpDriver({ ...POOL_SUPPORT, effectiveDestination: async ctx => {
        if (ctx.model === "m-two") {
          entered();
          await new Promise<void>((_resolve, reject) => {
            ctx.signal.addEventListener("abort", () => reject(failure), { once: true });
          });
        }
        return openCodeDestinationAnswer({}, { memoryOff: false });
      } }));
      expect((await turn({ threadId: "other", text: "park", model: "m-one" })).done).toMatchObject({ ok: true });
      const pid = spawns().at(-1)!;
      expect(alive(pid)).toBe(true);
      let turnId: string | undefined;
      if (state === "active") {
        rmSync(gate);
        const prompts = calls("session/prompt").length;
        ({ turnId } = await instance!.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "other", text: "held", model: "m-one", resumeCursor: SESSION }));
        await until(() => calls("session/prompt").length > prompts, "other thread's active prompt");
        expect(calls("session/prompt").at(-1)!.pid).toBe(pid);
      }
      const send = instance!.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "probe", text: "probe", model: "m-two" });
      // STOP-FENCE r3.2 line 124: a send stopped by Stop All before its turn started resolves to the stopped receipt; dispose still rejects with the probe failure.
      const rejected = action === "stopAll" ? expect(send).resolves.toEqual({ turnId: expect.any(String) }) : expect(send).rejects.toBe(failure);
      await entry;
      const stop = action === "stopAll" ? instance!.adapter.stopAll!() : instance!.dispose();
      await expect(stop).rejects.toBe(failure);
      await rejected;
      if (action === "stopAll") {
        const { turnId: stoppedTurn } = await send;
        expect(recorder.events.filter((event) => event.type === "turn.started" && event.turnId === stoppedTurn)).toHaveLength(1);
        expect(recorder.events.filter((event) => event.type === "turn.completed" && event.turnId === stoppedTurn)).toEqual([expect.objectContaining({ type: "turn.completed", threadId: "probe", stopReason: "cancelled" })]);
      }
      // Check at return: reporting the probe error must wait for child closure.
      expect(alive(pid)).toBe(false);
      if (turnId) expect(recorder.events).toEqual(expect.arrayContaining([
        // Stop All ends the turn as a cancel (ok, cancelled), as grok-setmodel T11 pins;
        // dispose ends it as the engine closing (not ok), as T12 pins.
        expect.objectContaining(action === "stopAll" ? { type: "turn.completed", turnId, ok: true, stopReason: "cancelled" } : { type: "turn.completed", turnId, ok: false }),
      ]));
      await instance!.dispose();
      recorder.stop();
    }
  });

  // X4 stop path (Astra acct2 BLOCK on 159bca1eb, defect a): interrupt and reset start child cleanup in the same tick and await
  // the destination probe beside the close waits, so a probe that rejects, times out or never settles cannot skip or delay it.
  const parkedChildWithHeldProbe = async (probe: "reject" | "slow") => {
    const gate = join(scratch, `gate-int-${probe}`);
    process.env.FAKE_ACP_MODE = "echo-gated";
    process.env.FAKE_ACP_GATE_FILE = gate;
    appendFileSync(gate, "open");
    let entered!: () => void;
    const entry = new Promise<void>(resolve => { entered = resolve; });
    let release!: () => void;
    const failure = new ProviderStopUnconfirmedError("poolTest", { closeConfirmed: false, reason: "timeout" });
    await create(createAcpDriver({ ...POOL_SUPPORT, effectiveDestination: async ctx => {
      if (ctx.model === "m-two") {
        entered();
        if (probe === "reject") await new Promise<never>((_resolve, reject) => { ctx.signal.addEventListener("abort", () => reject(failure), { once: true }); });
        else await new Promise<void>(resolve => { release = resolve; }); // ignores the abort signal: settles only when released
      }
      return openCodeDestinationAnswer({}, { memoryOff: false });
    } }));
    expect((await turn({ text: "park", model: "m-one" })).done).toMatchObject({ ok: true });
    const pid = spawns().at(-1)!;
    expect(alive(pid)).toBe(true);
    const send = instance!.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-pool", text: "probe", model: "m-two" });
    await entry;
    return { pid, send, failure, release: () => release() };
  };
  it.each(["interrupt", "reset"] as const)("T-INT-PROBE-REJECT: %s closes the parked child even when the destination probe rejects", async action => {
    const { pid, send, failure } = await parkedChildWithHeldProbe("reject");
    // STOP-FENCE r3.2 line 124: interrupt and reset before the turn started end the send as the stopped receipt; the stop call itself still rejects with the probe failure.
    const sendReceipt = expect(send).resolves.toEqual({ turnId: expect.any(String) });
    const stop = action === "interrupt" ? instance!.adapter.interruptTurn("t-pool") : instance!.adapter.resetSession!("t-pool");
    await expect(stop).rejects.toBe(failure);
    await sendReceipt;
    const { turnId: stoppedTurn } = await send;
    expect(recorder.events.filter((event) => event.type === "turn.started" && event.turnId === stoppedTurn)).toHaveLength(1);
    expect(recorder.events.filter((event) => event.type === "turn.completed" && event.turnId === stoppedTurn)).toEqual([expect.objectContaining({ stopReason: "cancelled" })]);
    expect(alive(pid)).toBe(false);
  });
  it.each(["interrupt", "reset"] as const)("T-INT-PROBE-SLOW: %s closes the parked child while the probe is still unsettled (one budget, not two)", async action => {
    const { pid, send, release } = await parkedChildWithHeldProbe("slow");
    // STOP-FENCE r3.2 line 124: interrupt and reset before the turn started end the send as the stopped receipt.
    const sendReceipt = expect(send).resolves.toEqual({ turnId: expect.any(String) });
    const stop = (action === "interrupt" ? instance!.adapter.interruptTurn("t-pool") : instance!.adapter.resetSession!("t-pool")).then(() => "ok", () => "err");
    await until(() => !alive(pid), "the parked child to close while the probe is unsettled");
    release();
    await stop;
    await sendReceipt;
    const { turnId: stoppedTurn } = await send;
    expect(recorder.events.filter((event) => event.type === "turn.started" && event.turnId === stoppedTurn)).toHaveLength(1);
    expect(recorder.events.filter((event) => event.type === "turn.completed" && event.turnId === stoppedTurn)).toEqual([expect.objectContaining({ stopReason: "cancelled" })]);
  });

  beforeEach(() => {
    ensureDirs();
    chmodSync(FAKE_CLI, 0o755);
    scratch = mkdtempSync(join(tmpdir(), "murage-acp-pool-"));
    spawnLog = join(scratch, "spawns.log");
    rpcLog = join(scratch, "rpc.log");
    process.env.FAKE_ACP_SPAWN_LOG = spawnLog;
    process.env.FAKE_ACP_RPC_LOG = rpcLog;
    process.env.FAKE_ACP_MCP_READY = "1";
    // per-turn is the default for 1.0; this file exercises the opt-in pool. Cross-thread spares are off.
    process.env.MURAGE_ACP_POOL = "1";
    process.env.MURAGE_WARM_POOL_MIN_FREE_MB = "0"; // the free memory of the machine running this is not under test
    infoLines = [];
    infoSpy = vi.spyOn(console, "info").mockImplementation((...args: unknown[]) => { infoLines.push(args.map(String).join(" ")); });
  });

  afterEach(async () => {
    resetAcpMcpReadinessForTests();
    for (const name of ["FAKE_ACP_SPAWN_LOG", "FAKE_ACP_RPC_LOG", "FAKE_ACP_MCP_READY", "FAKE_ACP_MODE",
      "FAKE_ACP_REJECT_LIVE_LOAD", "MURAGE_ACP_POOL_IDLE_MS", "MURAGE_ACP_POOL", "MURAGE_ACP_POOL_MAX", "MURAGE_WARM_ACTIVITY_WINDOW_MS", "MURAGE_PREWARM_WAIT_MS", "MURAGE_ACP_MCP_READY_MS", "MURAGE_WARM_POOL_BUDGET_MB", "MURAGE_WARM_POOL_MIN_FREE_MB", "FAKE_ACP_GATE_FILE", "FAKE_ACP_UNIQUE_SESSIONS", "FAKE_ACP_LATE_FRAMES_MS", "FAKE_ACP_LATE_FRAMES_FILE", "FAKE_ACP_LATE_REPLY_LOG", "FAKE_ACP_LATE_SHAPE", "FAKE_ACP_CHILD_PID_FILE", "FAKE_ACP_MCP_CHILD_LOG", "MURAGE_ACP_CROSS_THREAD_SPARE", "FAKE_ACP_NAMED_UPDATES", "FAKE_ACP_INIT_DELAY_MS", "FAKE_ACP_CHILD_DELAY_MS", "MURAGE_WARM_MAX_AGE_MS", "FAKE_ACP_LOAD_NULL", "FAKE_ACP_MCP_READY_NEW_ONLY"]) delete process.env[name];
    infoSpy?.mockRestore();
    recorder?.stop();
    const pids = spawns();
    await instance?.dispose();
    instance = undefined;
    // nothing any test started may outlive the instance
    await until(() => pids.every((pid) => !alive(pid)), "every engine process to exit");
    await removeTempDir(scratch);
  });

  it("c11-review-4 parked process keeps its markers until reset teardown", async () => {
    const log = join(scratch, "catalog.jsonl");
    const driver = createAcpDriver({ ...POOL_SUPPORT, mcpReadyNotification: undefined, mcpListedWait: true });
    const c11Spec = { catalogs: { agents: ["served"] }, native: 11, limit: 100 };
    instance = await driver.create({ instanceId: "marker-lifetime", displayName: "Fixture", enabled: true,
      config: { cli: FAKE_CLI, fullAuto: false }, environment: { FAKE_ACP_MODE: "c11-budget", FAKE_C11_LOG: log,
        FAKE_C11_SPEC: JSON.stringify(c11Spec) } });
    recorder = recordEvents(instance.adapter);
    const first = await turn({ text: "park", integrations: c11FixtureIntegrations(agents(), c11Spec, scratch) });
    expect(first.done).toMatchObject({ ok: true });
    await instance!.adapter.awaitTurnTeardown!("t-pool", first.turnId);
    const markers = readFileSync(log, "utf8").trim().split("\n").map(line => JSON.parse(line)).filter(row => row.event === "catalog").map(row => row.marker);
    expect(markers).toHaveLength(1);
    // MAIN RULING INT-CONFLICT-DEFAULT eb01447e7d: mounted consuming generations are single-use; retain the exact process/argv/cleanup checks.
    expect(markers.every(path => !existsSync(path))).toBe(true);
    expect(alive(spawns()[0]!)).toBe(false);
    await instance.adapter.resetSession!("t-pool");
    await expect.poll(() => markers.filter(path => existsSync(path))).toEqual([]);
  });

  it("c11-review-6 recomputes a budget replacement contract before parking and adoption", async () => {
    const { REQUIRED_CONTROLS } = await import("./opencode-tool-budget.ts");
    const log = join(scratch, "budget.jsonl"), key = randomUUID().replaceAll("-", "").repeat(2);
    const seen: string[] = [];
    let extra: Record<string, string> = {};
    const driver = createAcpDriver({ ...POOL_SUPPORT, mcpReadyNotification: undefined, mcpListedWait: true,
      toolBudget: { routeKey: () => key }, models: { default: "opencode/mock", options: [] },
      transformEnv: env => { env.OPENCODE_CONFIG_CONTENT = JSON.stringify({ permission: { "*": "ask", ...extra } }); },
      // MAIN RULING INT-CONFLICT-DEFAULT eb01447e7d: mounted turns never enter the pool fingerprint; observe the actual launch contract instead.
      spawnArgs: (config, turn, context) => { seen.push(context!.env!.OPENCODE_CONFIG_CONTENT!); return POOL_SUPPORT.spawnArgs(config, turn, context); },
      spawnFingerprint: env => { seen.push(env.OPENCODE_CONFIG_CONTENT!); return env.OPENCODE_CONFIG_CONTENT!; } });
    const c11Spec = { native: 11, limit: 40, awaitCatalogExit: true,
        catalogs: { agents: REQUIRED_CONTROLS.filter(n => n !== "project_propose"), murage_connectors: Array.from({ length: 25 }, (_, i) => `tool${i}`) } };
    instance = await driver.create({ instanceId: key, displayName: "Fixture", enabled: true, config: { cli: FAKE_CLI, fullAuto: false },
      environment: { FAKE_ACP_MODE: "c11-budget", FAKE_C11_LOG: log, FAKE_C11_SPEC: JSON.stringify(c11Spec) } });
    recorder = recordEvents(instance.adapter);
    const integration = c11FixtureIntegrations({ ...agents(), composio: { command: process.execPath, args: [IDLE_MCP], env: {} } }, c11Spec, scratch);
    expect((await turn({ text: "replace within this turn", integrations: integration })).done).toMatchObject({ ok: true });
    expect(spawns()).toHaveLength(2);
    const rows = () => readFileSync(log, "utf8").trim().split("\n").map(line => JSON.parse(line));
    const replacement = rows().filter(row => row.event === "spawn")[1].overlay;
    expect(replacement.permission["murage_connectors_*"]).toBe("deny");
    expect(JSON.parse(seen.at(-1)!)).toEqual(replacement);
    expect((await turn({ text: "adopt matching replacement", resumeCursor: "c11-session", integrations: integration })).done).toMatchObject({ ok: true });
    // MAIN RULING INT-CONFLICT-DEFAULT eb01447e7d: mounted consuming generations are single-use; retain the exact process/argv/cleanup checks.
    expect(spawns(), infoLines.join("\n")).toHaveLength(3);
    extra = { unused_tool: "deny" };
    expect((await turn({ text: "different final contract", resumeCursor: "c11-session", integrations: integration })).done).toMatchObject({ ok: true });
    expect(spawns()).toHaveLength(4);
    extra = {};
    expect((await turn({ text: "empty extra restrictions", resumeCursor: "c11-session", integrations: integration })).done).toMatchObject({ ok: true });
    expect(spawns()).toHaveLength(5);
    expect(rows().filter(row => row.event === "prompt").map(row => row.count)).toEqual([51, 36, 36, 36, 36]);
  });

  /** C11 note 3.1 section 6.4: one spawnArgs per spawn. The launch computes argv once for the cold spawn; every other spawn
   * (budget replace, replaceReused) recomputes it from the env as it is then, whatever process the turn started on. */
  const argvRig = (extra: Partial<AcpSupport> = {}, extraArgv?: (priorCalls: number) => string[]) => {
    const calls: Array<{ env: Record<string, string | undefined>; argv: string[] }> = [];
    const spawnArgs: AcpSupport["spawnArgs"] = (_config, turn, ctx) => {
      // argv rides the spawn contract, so it must be a pure function of the env it was computed from
      const argv = ["agent", "--cfg", createHash("sha256").update(ctx?.env?.OPENCODE_CONFIG_CONTENT ?? "").digest("hex").slice(0, 12), ...(turn.model ? ["-m", turn.model] : []), ...(extraArgv?.(calls.length) ?? []), "stdio"];
      calls.push({ env: { ...(ctx?.env ?? {}) }, argv });
      return argv;
    };
    return { calls, support: { ...POOL_SUPPORT, spawnArgs, ...extra } as AcpSupport };
  };

  it("S-1 an adopted pooled process that the engine's lowered limit then replaces gets argv recomputed from the post-budget env", async () => {
    const { REQUIRED_CONTROLS } = await import("./opencode-tool-budget.ts");
    const log = join(scratch, "s1.jsonl"), key = randomUUID().replaceAll("-", "").repeat(2);
    const { calls, support } = argvRig({ mcpReadyNotification: undefined, mcpListedWait: true, toolBudget: { routeKey: () => key }, models: { default: "opencode/mock", options: [] },
      transformEnv: env => { env.OPENCODE_CONFIG_CONTENT = JSON.stringify({ permission: { "*": "ask" } }); } });
    const c11Spec = { native: 11, limit: 40, limitAfterPrompt: 34, awaitCatalogExit: true,
        catalogs: { agents: REQUIRED_CONTROLS.filter(n => n !== "project_propose"), murage_connectors: Array.from({ length: 25 }, (_, i) => `tool${i}`) } };
    instance = await createAcpDriver(support).create({ instanceId: key, displayName: "Fixture", enabled: true, config: { cli: FAKE_CLI, fullAuto: false },
      environment: { FAKE_ACP_MODE: "c11-budget", FAKE_C11_LOG: log, FAKE_C11_SPEC: JSON.stringify(c11Spec) } });
    recorder = recordEvents(instance.adapter);
    const integration = c11FixtureIntegrations({ ...agents(), composio: { command: process.execPath, args: [IDLE_MCP], env: {} } }, c11Spec, scratch);
    const rows = () => readFileSync(log, "utf8").trim().split("\n").map(line => JSON.parse(line));
    const overlays = () => rows().filter(row => row.event === "spawn").map(row => row.overlay);
    expect((await turn({ text: "first turn replaces within the turn", integrations: integration })).done).toMatchObject({ ok: true });
    expect(spawns()).toHaveLength(2);
    expect(calls).toHaveLength(2);
    // The next mounted generation starts fresh. The lower provider limit still requires a budget replacement.
    expect((await turn({ text: "adopt, then the lowered limit replaces it", resumeCursor: "c11-session", integrations: integration })).done, infoLines.join("\n")).toMatchObject({ ok: true });
    // MAIN RULING INT-CONFLICT-DEFAULT eb01447e7d: mounted consuming generations are single-use; retain the exact process/argv/cleanup checks.
    expect(spawns(), infoLines.join("\n")).toHaveLength(4);
    const [, second, , third] = overlays();
    expect(third, JSON.stringify([second, third])).not.toEqual(second);
    // One argv computation per actual spawn: each turn has a launch and a budget replacement.
    expect(calls).toHaveLength(4);
    expect(JSON.parse(calls[3]!.env.OPENCODE_CONFIG_CONTENT!)).toEqual(third);
    // and the process that was spawned carries that call's argv, not the launch-time one
    const spawnedArgv = rows().filter(row => row.event === "spawn").map(row => row.argv);
    expect(spawnedArgv[3]).toEqual(calls[3]!.argv);
    expect(spawnedArgv[3]).not.toEqual(calls[2]!.argv);
    expect(JSON.parse(calls[2]!.env.OPENCODE_CONFIG_CONTENT!)).toEqual(second);
  });

  it("S-2 adopt, then the engine refuses the live load, then replaceReused: argv is recomputed for the replacement", async () => {
    process.env.FAKE_ACP_REJECT_LIVE_LOAD = "1";
    // Equal logical argv does not allow a mounted generation to adopt the previous process.
    const { calls, support } = argvRig({}, priorCalls => priorCalls >= 2 ? ["--replacement"] : []);
    await create(createAcpDriver(support));
    await turn({ text: "one", integrations: agents() });
    expect(calls).toHaveLength(1);
    const { done } = await turn({ text: "two", resumeCursor: SESSION, integrations: agents() });
    expect(done).toMatchObject({ ok: true });
    expect(spawns()).toHaveLength(2);
    // Each mounted generation computes and uses exactly one launch contract.
    // MAIN RULING INT-CONFLICT-DEFAULT eb01447e7d: mounted consuming generations are single-use; retain the exact process/argv/cleanup checks.
    expect(calls, infoLines.join("\n") + JSON.stringify(calls.map(c=>c.argv))).toHaveLength(2);
    expect(rpc().filter(entry => entry.method === "initialize").map(entry => entry.pid)).toEqual(spawns());
    // The fresh process carries its own launch argv, with no speculative replacement call.
    const initialized = rpc().filter(entry => entry.method === "initialize") as Array<{ argv?: string[] }>;
    expect(initialized.map(entry => entry.argv)).toEqual([calls[0]!.argv, calls[1]!.argv]);
    expect(calls[1]!.argv).toContain("stdio");
    expect(calls[1]!.argv).not.toContain("--replacement");
  });

  it("S-3 guard: a cold launch calls spawnArgs once, and a cold launch followed by a budget replace calls it twice", async () => {
    const { REQUIRED_CONTROLS } = await import("./opencode-tool-budget.ts");
    const log = join(scratch, "s3.jsonl"), key = randomUUID().replaceAll("-", "").repeat(2);
    const { calls, support } = argvRig({ mcpReadyNotification: undefined, mcpListedWait: true, toolBudget: { routeKey: () => key }, models: { default: "opencode/mock", options: [] },
      transformEnv: env => { env.OPENCODE_CONFIG_CONTENT = JSON.stringify({ permission: { "*": "ask" } }); } });
    const c11Spec = { native: 11, limit: 40, awaitCatalogExit: true,
        catalogs: { agents: REQUIRED_CONTROLS.filter(n => n !== "project_propose"), murage_connectors: Array.from({ length: 25 }, (_, i) => `tool${i}`) } };
    instance = await createAcpDriver(support).create({ instanceId: key, displayName: "Fixture", enabled: true, config: { cli: FAKE_CLI, fullAuto: false },
      environment: { FAKE_ACP_MODE: "c11-budget", FAKE_C11_LOG: log, FAKE_C11_SPEC: JSON.stringify(c11Spec) } });
    recorder = recordEvents(instance.adapter);
    const integration = c11FixtureIntegrations({ ...agents(), composio: { command: process.execPath, args: [IDLE_MCP], env: {} } }, c11Spec, scratch);
    expect((await turn({ text: "replace within this turn", integrations: integration })).done).toMatchObject({ ok: true });
    expect(spawns()).toHaveLength(2);
    expect(calls).toHaveLength(2);
  });

  it("c11-pool-contract rejects a parked restriction set for changed and empty sets", async () => {
    const { applyOpenCodeTurnPermission, applyToolCatalogDenies } = await import("./opencode-go.ts");
    let restrictions: Array<readonly [string, "deny"]> = [["alpha_a", "deny"]];
    const seen: string[] = [];
    const driver = createAcpDriver({ ...POOL_SUPPORT, driverKind: "c11Pool", transformEnv: env => { applyOpenCodeTurnPermission(env); applyToolCatalogDenies(env, restrictions); }, spawnFingerprint: env => { seen.push(env.OPENCODE_CONFIG_CONTENT!); return env.OPENCODE_CONFIG_CONTENT!; } });
    await create(driver);
    expect((await turn({ text: "D1" })).done).toMatchObject({ ok: true });
    expect(spawns()).toHaveLength(1);
    restrictions = [["alpha_b", "deny"]];
    expect((await turn({ text: "D2", resumeCursor: SESSION })).done).toMatchObject({ ok: true });
    expect(spawns()).toHaveLength(2);
    restrictions = [];
    expect((await turn({ text: "empty", resumeCursor: SESSION })).done).toMatchObject({ ok: true });
    expect(spawns()).toHaveLength(3);
    const permissions = [...new Set(seen)].map(value => JSON.parse(value).permission);
    expect(permissions).toHaveLength(3);
    expect(permissions[0].alpha_a).toBe("deny");
    expect(permissions[1].alpha_b).toBe("deny");
    expect(permissions[1].alpha_a).toBeUndefined();
    expect(permissions[2].alpha_a).toBeUndefined(); expect(permissions[2].alpha_b).toBeUndefined();
  });

  it("reuses one process across two turns: one spawn, one handshake, the new tokens over session/load", async () => {
    await create();
    const first = agents(), second = agents();
    expect((await turn({ text: "one", integrations: first })).done).toMatchObject({ ok: true });
    const { turnId, done } = await turn({ text: "two", resumeCursor: SESSION, integrations: second });
    expect(done).toMatchObject({ ok: true, stopReason: null });

    // MAIN RULING INT-CONFLICT-DEFAULT eb01447e7d: consuming mounted turns are single-use; unmounted pool controls remain.
    expect(spawns()).toHaveLength(2);
    expect(calls("initialize")).toHaveLength(2);
    expect(calls("authenticate")).toHaveLength(2);
    expect(calls("session/new")).toHaveLength(1);
    expect(calls("session/prompt")).toHaveLength(2);
    // MAIN RULING INT-CONFLICT-DEFAULT eb01447e7d: the rotated capability reaches the fresh server peer and stays off the native wire.
    const peers = readFileSync(join(scratch, "mount-receipts.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
    expect(peers.at(-1).capability).toBe(fixtureCredentialFingerprint(second.agents!.env.MURAGE_COMMS_TOKEN));
    expect(calls("session/load").every(row => row.agentsToken === undefined)).toBe(true);
    // The native continuation uses the requested session on the fresh child.
    expect(calls("session/load")).toEqual([
      expect.objectContaining({ pid: spawns()[1] }),
    ]);
    expect(recorder.events.filter((event) => event.type === "session.started")).toMatchObject([
      { sessionId: SESSION },
      { sessionId: SESSION, turnId },
    ]);
    // the reused turn still waited for its re-established servers
    expect(recorder.events.some((event) => event.type === "runtime.error")).toBe(false);
  });

  it("prompts the live session directly when its servers did not change", async () => {
    await create();
    await turn({ text: "one" });
    expect((await turn({ text: "two", resumeCursor: SESSION })).done).toMatchObject({ ok: true });
    expect(spawns()).toHaveLength(1);
    expect(calls("session/load")).toHaveLength(0);
    expect(calls("session/prompt")).toHaveLength(2);
  });

  it("a parked turn's teardown is released at once, so the harness frees its resources", async () => {
    await create();
    const { turnId } = await turn({ text: "one" });
    await expect(instance!.adapter.awaitTurnTeardown!("t-pool", turnId)).resolves.toEqual({ closeConfirmed: true });
    expect(alive(spawns()[0]!)).toBe(true);
  });

  it.each([
    ["cwd", { cwd: "b" }],
    ["model", { model: "m-two" }],
  ] as const)("a changed spawn contract (%s) closes the old process and spawns a new one", async (_name, change) => {
    await create();
    const dirs = { a: mkdtempSync(join(scratch, "a-")), b: mkdtempSync(join(scratch, "b-")) };
    await turn({ text: "one", cwd: dirs.a, model: "m-one" });
    const [firstPid] = spawns();
    const next = "cwd" in change ? { cwd: dirs.b, model: "m-one" } : { cwd: dirs.a, model: change.model };
    expect((await turn({ text: "two", resumeCursor: SESSION, ...next })).done).toMatchObject({ ok: true });
    expect(spawns()).toHaveLength(2);
    await until(() => !alive(firstPid!), "the replaced process to exit");
    expect(calls("initialize")).toHaveLength(2);
  });

  it("a changed engine environment is a different contract", async () => {
    await create();
    await turn({ text: "one" });
    const [firstPid] = spawns();
    // e.g. a rotated Flux key that transformEnv hands the child
    process.env.MURAGE_POOL_TEST_MARK = "changed";
    try {
      expect((await turn({ text: "two", resumeCursor: SESSION })).done).toMatchObject({ ok: true });
    } finally {
      delete process.env.MURAGE_POOL_TEST_MARK;
    }
    expect(spawns()).toHaveLength(2);
    await until(() => !alive(firstPid!), "the replaced process to exit");
  });

  describe("reset paths never reach a process that holds the old session", () => {
    it("sessionReset (an edit, branch switch, memory refresh; #1562)", async () => {
      await create();
      await turn({ text: "one" });
      const [firstPid] = spawns();
      expect((await turn({ text: "two", resumeCursor: SESSION, sessionReset: true })).done).toMatchObject({ ok: true });
      expect(spawns()).toHaveLength(2);
      await until(() => !alive(firstPid!), "the reset process to exit");
      // the reset outranks the cursor: a brand-new native session
      expect(calls("session/new")).toHaveLength(2);
      expect(calls("session/load")).toHaveLength(0);
    });

    it("a turn that carries no cursor (a rebuilt context)", async () => {
      await create();
      await turn({ text: "one" });
      const [firstPid] = spawns();
      await turn({ text: "two" });
      expect(spawns()).toHaveLength(2);
      await until(() => !alive(firstPid!), "the dropped process to exit");
    });

    // Thread recall, design S5: a sealed thread dispatches sessionReset true with no cursor, turn after turn.
    it("a sealed thread's consecutive turns (sessionReset, no cursor) each close the pooled child and open a brand-new session", async () => {
      await create();
      await turn({ text: "before the seal" });
      for (const text of ["sealed one", "sealed two", "sealed three"]) {
        expect((await turn({ text, sessionReset: true })).done).toMatchObject({ ok: true });
      }
      const pids = spawns();
      expect(pids).toHaveLength(4);
      expect(new Set(pids).size).toBe(4);
      for (const pid of pids.slice(0, 3)) await until(() => !alive(pid), "the replaced pooled child to exit");
      expect(calls("session/new")).toHaveLength(4);
      expect(calls("session/load")).toHaveLength(0);
    });

    it("a cursor for another session", async () => {
      await create();
      await turn({ text: "one" });
      await turn({ text: "two", resumeCursor: "some-other-session" });
      expect(spawns()).toHaveLength(2);
    });

    it("resetSession closes the idle process and resolves after it exited", async () => {
      await create();
      await turn({ text: "one" });
      const [pid] = spawns();
      await instance!.adapter.resetSession!("t-pool");
      expect(alive(pid!)).toBe(false);
      await turn({ text: "two", resumeCursor: SESSION });
      expect(spawns()).toHaveLength(2);
    });

    it("resetSession during a turn keeps that turn from parking its process", async () => {
      process.env.FAKE_ACP_MODE = "permission";
      await create();
      const { turnId } = await instance!.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-pool", text: "go" });
      const opened = await recorder.until((event) => event.type === "request.opened" && event.turnId === turnId);
      await instance!.adapter.resetSession!("t-pool");
      await instance!.adapter.respondToRequest("t-pool", (opened as { requestId: string }).requestId, { behavior: "allow" });
      const done = await recorder.until((event) => event.type === "turn.completed" && event.turnId === turnId);
      expect(done).toMatchObject({ ok: true });
      await until(() => !alive(spawns()[0]!), "the reset turn's process to exit");
    });

    it("interruptTurn on an idle thread (Stop, bot delete, watchdog) closes it and confirms", async () => {
      await create();
      await turn({ text: "one" });
      const [pid] = spawns();
      await expect(instance!.adapter.interruptTurn("t-pool")).resolves.toEqual({ closeConfirmed: true });
      expect(alive(pid!)).toBe(false);
      await turn({ text: "two", resumeCursor: SESSION });
      expect(spawns()).toHaveLength(2);
    });
  });

  it("an idle process closes after MURAGE_ACP_POOL_IDLE_MS and the next turn resumes on a new one", async () => {
    process.env.MURAGE_ACP_POOL_IDLE_MS = "150";
    await create();
    await turn({ text: "one" });
    const [pid] = spawns();
    await until(() => !alive(pid!), "the idle process to close");
    const { done } = await turn({ text: "two", resumeCursor: SESSION });
    expect(done).toMatchObject({ ok: true });
    expect(spawns()).toHaveLength(2);
    // a new process resumes the recorded session, without its transcript replay
    expect(calls("session/load")).toEqual([expect.objectContaining({ noReplay: true })]);
  });

  it("a process that crashes while idle is dropped, and the next turn spawns cleanly", async () => {
    await create();
    await turn({ text: "one" });
    const [pid] = spawns();
    process.kill(pid!, "SIGKILL");
    await until(() => !alive(pid!), "the killed process to exit");
    const { done } = await turn({ text: "two", resumeCursor: SESSION });
    expect(done).toMatchObject({ ok: true });
    expect(spawns()).toHaveLength(2);
    expect(recorder.events.some((event) => event.type === "runtime.error")).toBe(false);
  });

  it("an engine that refuses to re-load its live session gets a fresh process in the same turn", async () => {
    process.env.FAKE_ACP_REJECT_LIVE_LOAD = "1";
    await create();
    await turn({ text: "one", integrations: agents() });
    const [firstPid] = spawns();
    const { done } = await turn({ text: "two", resumeCursor: SESSION, integrations: agents() });
    expect(done).toMatchObject({ ok: true });
    expect(spawns()).toHaveLength(2);
    await until(() => !alive(firstPid!), "the refusing process to exit");
    // The retired process receives no load; the fresh child alone resumes the requested session.
    const loads = calls("session/load");
    // MAIN RULING INT-CONFLICT-DEFAULT eb01447e7d: mounted consuming generations are single-use; retain the exact process/argv/cleanup checks.
    expect(loads.map((entry) => entry.pid)).toEqual([spawns()[1]]);
    expect(loads[0]).toMatchObject({ pid: spawns()[1] });
    expect(calls("session/new")).toHaveLength(1);
  });

  it("an interrupt on a reused process still cancels the turn, and closes the process", async () => {
    await create();
    await turn({ text: "one" });
    const [pid] = spawns();
    const { turnId } = await instance!.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-pool", text: "go __fixture_cancel_ack__", resumeCursor: SESSION });
    await recorder.until((event) => event.type === "content.delta" && event.turnId === turnId);
    expect(spawns()).toHaveLength(1);
    await expect(instance!.adapter.interruptTurn("t-pool", turnId)).resolves.toEqual({ closeConfirmed: true });
    const done = await recorder.until((event) => event.type === "turn.completed" && event.turnId === turnId);
    expect(done).toMatchObject({ ok: true, stopReason: "cancelled" });
    expect(calls("session/cancel")).toHaveLength(1);
    expect(alive(pid!)).toBe(false);
    // the next turn pays for a new process
    await turn({ text: "three", resumeCursor: SESSION });
    expect(spawns()).toHaveLength(2);
  });

  it("a failed turn never parks its process", async () => {
    process.env.FAKE_ACP_MODE = "fail-after-text";
    await create();
    const { done } = await turn({ text: "one" });
    expect(done).toMatchObject({ ok: false });
    await until(() => !alive(spawns()[0]!), "the failed turn's process to exit");
  });

  it.each(["stopAll", "dispose"] as const)("%s closes the pooled process", async (how) => {
    await create();
    await turn({ text: "one" });
    expect(spawns()).toHaveLength(1);
    if (how === "stopAll") await instance!.adapter.stopAll();
    else {
      await instance!.dispose();
      instance = undefined;
    }
    for (const pid of spawns()) expect(alive(pid)).toBe(false);
  });

  it("cross-thread spares off (the default): thread B never adopts A's process, and A's waits for A's next message", async () => {
    expect(process.env.MURAGE_ACP_CROSS_THREAD_SPARE).toBeUndefined();
    await create();
    await turn({ text: "one", threadId: "t-pool-a" });
    const [a] = spawns();
    await turn({ text: "one", threadId: "t-pool-b", resumeCursor: SESSION });
    expect(spawns()).toHaveLength(2);
    expect(spawns()[1]).not.toBe(a);
    expect(rpc().filter((entry) => entry.pid === a && entry.method === "session/load")).toHaveLength(0);
    await turn({ text: "two", threadId: "t-pool-a", resumeCursor: SESSION });
    expect(spawns()).toHaveLength(2); // A's next message ran on A's process
    expect(warmPool.idleCount()).toBe(2);
  });

  it("cross-thread spares off: A's late output and late permission request never reach B's handlers", async () => {
    expect(process.env.MURAGE_ACP_CROSS_THREAD_SPARE).toBeUndefined();
    process.env.FAKE_ACP_UNIQUE_SESSIONS = "1";
    process.env.FAKE_ACP_LATE_FRAMES_MS = "500";
    const lateLog = join(scratch, "late.log");
    process.env.FAKE_ACP_LATE_REPLY_LOG = lateLog;
    const gate = join(scratch, "gate");
    process.env.FAKE_ACP_MODE = "echo-gated";
    process.env.FAKE_ACP_GATE_FILE = gate;
    appendFileSync(gate, "open");
    await create();
    await turn({ threadId: "t-a", text: "one" });
    const [a] = spawns();
    rmSync(gate); // B's prompt stays open while A's session speaks late
    const { turnId } = await instance!.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-b", text: "two", resumeCursor: SESSION });
    await until(() => calls("session/prompt").length === 2, "B's prompt");
    expect(spawns()).toHaveLength(2);
    expect(calls("session/prompt")[1]!.pid).not.toBe(a);
    // A's late request (on A's own idle process) is refused and that process closed
    await until(() => !alive(a!), "A's process, which acted while idle, to close");
    appendFileSync(gate, "open");
    const done = await recorder.until((event) => event.type === "turn.completed" && event.turnId === turnId);
    expect(done).toMatchObject({ ok: true });
    const mine = recorder.events.filter((event) => event.threadId === "t-b");
    expect(JSON.stringify(mine)).not.toContain("LATE FRAME");
    expect(recorder.events.some((event) => event.type === "request.opened")).toBe(false);
  });

  it("post-turn tool activity closes the parked process at once, and it is never adopted again", async () => {
    await create();
    const { done } = await turn({ text: "go __fixture_tool_after_turn__" });
    expect(done).toMatchObject({ ok: true });
    const [pid] = spawns();
    await until(() => !alive(pid!), "the process that kept working after its turn to close");
    expect(logged("acp close thread=t-pool reason=post-turn-activity frame=tool_call")).toBe(true);
    expect(warmPool.idleCount()).toBe(0);
    await turn({ text: "two", resumeCursor: SESSION });
    expect(spawns()).toHaveLength(2);
  });

  it("Fuigo's own post-turn metadata (last_turn_summary, session_summary_generated, session_info_update) does not retire the parked process", async () => {
    await create();
    const { done } = await turn({ text: "go __fixture_summary_after_turn__" });
    expect(done).toMatchObject({ ok: true });
    const [pid] = spawns();
    await new Promise((resolve) => setTimeout(resolve, 1500)); // all three frames have arrived
    expect(alive(pid!)).toBe(true);
    expect(logged("post-turn-activity")).toBe(false);
    expect(warmPool.idleCount()).toBe(1);
    await turn({ text: "two", resumeCursor: SESSION });
    expect(spawns()).toHaveLength(1);
  });

  it.each(["toolCall", "prompt"] as const)("a last_turn_summary that carries a %s still retires the parked process", async (kind) => {
    process.env.FAKE_ACP_SMUGGLE = kind;
    onTestFinished(() => { delete process.env.FAKE_ACP_SMUGGLE; });
    await create();
    const { done } = await turn({ text: "go __fixture_summary_with_work__" });
    expect(done).toMatchObject({ ok: true });
    const [pid] = spawns();
    await until(() => !alive(pid!), "the process whose summary carried work to close");
    expect(logged("acp close thread=t-pool reason=post-turn-activity frame=last_turn_summary")).toBe(true);
    expect(warmPool.idleCount()).toBe(0);
  });

  it("a turn the engine starts on its own 2 s after end_turn (turn_completed) closes the parked process", async () => {
    await create();
    const { done } = await turn({ text: "go __fixture_wake_after_turn__" });
    expect(done).toMatchObject({ ok: true });
    const [pid] = spawns();
    await until(() => warmPool.idleCount() === 1, "the process to park");
    await until(() => !alive(pid!), "the self-woken process to close", 6_000);
    expect(logged("acp close thread=t-pool reason=post-turn-activity frame=turn_completed")).toBe(true);
    expect(warmPool.idleCount()).toBe(0);
  });

  it("a child process left running after end_turn closes the process and kills its whole tree", async () => {
    const childPidFile = join(scratch, "child.pid");
    process.env.FAKE_ACP_CHILD_PID_FILE = childPidFile;
    await create();
    const { done } = await turn({ text: "go __fixture_child_after_turn__" });
    expect(done).toMatchObject({ ok: true });
    await until(() => existsSync(childPidFile), "the leftover child to start");
    const leftover = Number(readFileSync(childPidFile, "utf8"));
    const [pid] = spawns();
    await until(() => logged("acp close thread=t-pool reason=post-turn-descendant"), "the process-tree guard to close it");
    await until(() => !alive(pid!), "the engine process to exit");
    await until(() => !alive(leftover), "the leftover child to be killed with its tree");
    expect(warmPool.idleCount()).toBe(0);
  });

  // The fake CLI uses a POSIX sleep fixture here. Native Windows argv is checked with the real Fuigo connector fixture.
  it.skipIf(process.platform === "win32")("MCP servers the engine replaces each turn are baseline: four replacing turns on one process, never closed as a leftover", async () => {
    const mcpLog = join(scratch, "mcp-children.log");
    process.env.FAKE_ACP_MCP_CHILD_LOG = mcpLog;
    const mcpChildren = () => (existsSync(mcpLog) ? readFileSync(mcpLog, "utf8").split("\n").filter(Boolean).map(Number) : []);
    await create();
    expect((await turn({ text: "one", integrations: mcpAgents() })).done).toMatchObject({ ok: true });
    // A fresh capability token each turn: session/load re-establishes the
    // servers and the engine replaces its MCP child (a new pid). A follow-up
    // adopts the parked process only once its park check passed, so one spawn
    // means every check found the replacement legitimate.
    for (const text of ["two", "three", "four"]) {
      expect((await turn({ text, resumeCursor: SESSION, integrations: mcpAgents() })).done).toMatchObject({ ok: true });
    }
    // unchanged servers: no reconnect, no new child; it proves the last
    // replacing turn's park check passed too
    const last = mcpAgents();
    expect((await turn({ text: "five", resumeCursor: SESSION, integrations: last })).done).toMatchObject({ ok: true });
    expect((await turn({ text: "six", resumeCursor: SESSION, integrations: last })).done).toMatchObject({ ok: true });
    // MAIN RULING INT-CONFLICT-DEFAULT eb01447e7d: mounted consuming generations are single-use; retain the exact process/argv/cleanup checks.
    expect(calls("session/load")).toHaveLength(5);
    const children = mcpChildren();
    // MAIN RULING INT-CONFLICT-DEFAULT eb01447e7d1 / b3fe1b3b60: one child at session/new, then load + fresh reconnect on each of five resumed turns.
    expect(children).toHaveLength(1 + 2 * 5);
    // MAIN RULING INT-CONFLICT-DEFAULT eb01447e7d1 / b3fe1b3b60: every launch is distinct and all eleven remain in the cleanup witness below.
    expect(new Set(children).size).toBe(1 + 2 * 5);
    await until(() => !alive(children.at(-1)!), "the last mounted engine's shim to close");
    expect(alive(children.at(-1)!)).toBe(false);
    expect(spawns()).toHaveLength(6);
    expect(calls("session/prompt")).toHaveLength(6);
    expect(logged("reason=post-turn-descendant")).toBe(false);
    expect(logged("reason=pre-prompt-leftover")).toBe(false);
    await instance!.dispose();
    instance = undefined;
    await until(() => children.every((pid) => !alive(pid)), "every MCP child to exit with the engine");
  });

  it("a child that starts after the park check passed is caught before the next prompt: closed, and the turn spawns fresh", async () => {
    const childPidFile = join(scratch, "later.pid");
    process.env.FAKE_ACP_CHILD_PID_FILE = childPidFile;
    process.env.FAKE_ACP_CHILD_DELAY_MS = "800";
    await create();
    expect((await turn({ text: "go __fixture_child_later__" })).done).toMatchObject({ ok: true });
    // the child appears well after the settle check passed and well before the 5 s parked sweep
    await until(() => existsSync(childPidFile) && readFileSync(childPidFile, "utf8").length > 0, "the late child to start");
    const later = Number(readFileSync(childPidFile, "utf8"));
    // Windows' listing takes longer than the 800 ms delay, so its park check may already see the child
    if (process.platform !== "win32") expect(logged("reason=post-turn-descendant")).toBe(false);
    const [first] = spawns();
    expect((await turn({ text: "two", resumeCursor: SESSION })).done).toMatchObject({ ok: true });
    expect(closedForLeftover()).toBe(true);
    expect(spawns()).toHaveLength(2);
    // the turn ran on the fresh process, never the one with the leftover
    expect(calls("session/prompt").at(-1)!.pid).toBe(spawns()[1]);
    await until(() => !alive(first!), "the process with the leftover to exit");
    await until(() => !alive(later), "the leftover child to be killed with its tree");
  });

  it("a fresh process replacing a rejected reused one keeps none of its session: a load answering null opens a new session", async () => {
    const childPidFile = join(scratch, "later.pid");
    process.env.FAKE_ACP_CHILD_PID_FILE = childPidFile;
    process.env.FAKE_ACP_CHILD_DELAY_MS = "800";
    // set before the first spawn (the env is part of the spawn contract); the
    // first turn sends no cursor, and the reused process loads nothing
    process.env.FAKE_ACP_LOAD_NULL = "1";
    await create();
    expect((await turn({ text: "go __fixture_child_later__" })).done).toMatchObject({ ok: true });
    await until(() => existsSync(childPidFile) && readFileSync(childPidFile, "utf8").length > 0, "the late child to start");
    const later = Number(readFileSync(childPidFile, "utf8"));
    expect((await turn({ text: "two", resumeCursor: SESSION })).done).toMatchObject({ ok: true });
    expect(closedForLeftover()).toBe(true);
    const fresh = spawns()[1]!;
    expect(fresh).toBeDefined();
    // the replacement tried the cursor, got null, and opened its own session
    expect(calls("session/load").filter((entry) => entry.pid === fresh)).toHaveLength(1);
    expect(calls("session/new").filter((entry) => entry.pid === fresh)).toHaveLength(1);
    expect(calls("session/prompt").at(-1)!.pid).toBe(fresh);
    await until(() => !alive(later), "the leftover child to be killed with its tree");
  });

  it("a reused process whose reconnected MCP servers never report ready is closed, and the turn spawns fresh", async () => {
    process.env.FAKE_ACP_MCP_READY_NEW_ONLY = "1";
    process.env.MURAGE_ACP_MCP_READY_MS = "300";
    await create();
    expect((await turn({ text: "one", integrations: agents() })).done).toMatchObject({ ok: true });
    const [first] = spawns();
    // a fresh token: session/load re-establishes the servers, and no ready arrives
    // MAIN RULING INT-CONFLICT-DEFAULT eb01447e7d: the fresh consuming generation refuses its unready mounts before prompt.
    expect((await turn({ text: "two", resumeCursor: SESSION, integrations: agents() })).done).toMatchObject({ ok: false, stopReason: "memory-refused" });
    // MAIN RULING INT-CONFLICT-DEFAULT eb01447e7d: mounted consuming generations are single-use; retain the exact process/argv/cleanup checks.
    expect(logged("acp close thread=t-pool reason=mcp-ready-timeout")).toBe(false);
    expect(spawns()).toHaveLength(2);
    expect(calls("session/prompt")).toHaveLength(1);
    expect(calls("session/prompt")[0]!.pid).toBe(first);
    await until(() => !alive(first!), "the rejected process to exit");
  });

  it("an engine older than MURAGE_WARM_MAX_AGE_MS is recycled at the next turn, never mid-turn", async () => {
    // set before the first spawn: the engine's env is part of its spawn contract
    process.env.MURAGE_WARM_MAX_AGE_MS = "3000";
    const started = Date.now();
    await create();
    expect((await turn({ text: "one" })).done).toMatchObject({ ok: true });
    const [first] = spawns();
    // parked young; idle past the age, nothing closes it until a turn boundary
    await new Promise((resolve) => setTimeout(resolve, Math.max(0, started + 3_200 - Date.now())));
    expect(alive(first!)).toBe(true);
    expect(logged("reason=max-age")).toBe(false);
    expect((await turn({ text: "two", resumeCursor: SESSION })).done).toMatchObject({ ok: true });
    expect(logged("acp close thread=t-pool reason=max-age")).toBe(true);
    expect(spawns()).toHaveLength(2);
    expect(calls("session/prompt").at(-1)!.pid).toBe(spawns()[1]);
    await until(() => !alive(first!), "the aged process to exit");
  });

  it("an engine the bridge handed only the stand-in tool list is recycled at the next turn (same session), and the fresh one is then pooled", async () => {
    const dir = mkdtempSync(join(tmpdir(), "murage-mount-"));
    const identity = "a".repeat(32);
    const composio = { command: process.execPath, args: [IDLE_MCP], env: { MURAGE_CONNECTOR_IDENTITY: identity, MURAGE_CONNECTOR_REVISION: "rev-1", MURAGE_CONNECTOR_TOOLS_CACHE_DIR: dir } } as unknown as NonNullable<SendTurnInput["integrations"]>["composio"];
    try {
      await create();
      expect((await turn({ text: "one", integrations: { composio } })).done).toMatchObject({ ok: true });
      const [first] = spawns();
      const ref = { cache: cacheEnvFromProcess({ MURAGE_CONNECTOR_TOOLS_CACHE_DIR: dir }), identity, revision: "rev-1", thread: "t-pool" };
      markMountIncomplete(ref);
      // Discovery keeps failing: five turns, the pooled engine stays (zero recycles).
      for (let n = 1; n <= 5; n++) {
        expect((await turn({ text: `wait ${n}`, resumeCursor: SESSION, integrations: { composio } })).done).toMatchObject({ ok: true });
        // MAIN RULING INT-CONFLICT-DEFAULT eb01447e7d: mounted consuming generations are single-use; retain the exact process/argv/cleanup checks.
        expect(spawns()).toHaveLength(n + 1);
      }
      expect(logged("reason=mount_incomplete")).toBe(false);
      // The real list is confirmed available: exactly one recycle.
      markMountReady(ref, "");
      expect((await turn({ text: "two", resumeCursor: SESSION, integrations: { composio } })).done).toMatchObject({ ok: true });
      expect(logged("acp close thread=t-pool reason=mount_incomplete")).toBe(false);
      expect(spawns()).toHaveLength(7);
      await until(() => !alive(first!), "the stand-in engine to exit");
      expect((await turn({ text: "three", resumeCursor: SESSION, integrations: { composio } })).done).toMatchObject({ ok: true });
      expect(spawns()).toHaveLength(8);
    } finally {
      removeTempDirSync(dir);
    }
  });

  it.each([
    ["a computer", { computer: { boxId: "box-1", token: `box-${randomUUID()}` } }],
    ["a browser", { browser: { command: process.execPath, args: [IDLE_MCP], env: {} } }],
  ] as const)("a turn that holds %s never parks its process", async (_name, integrations) => {
    await create();
    await turn({ text: "one", integrations: integrations as SendTurnInput["integrations"] });
    await until(() => !alive(spawns()[0]!), "the resource-holding turn's process to exit");
  });

  it("a bypass-permissions instance never parks its process", async () => {
    instance = await PoolDriver.create({
      instanceId: "pool-test-full", displayName: "Pool Test", environment: {}, enabled: true,
      config: { cli: FAKE_CLI, fullAuto: true },
    });
    recorder = recordEvents(instance.adapter);
    await turn({ text: "one" });
    await until(() => !alive(spawns()[0]!), "the bypass-permissions turn's process to exit");
  });

  it("an engine that asks for anything while idle is refused and closed", async () => {
    await create();
    const { turnId, done } = await turn({ text: "go __fixture_request_after_turn__" });
    expect(done).toMatchObject({ ok: true });
    await until(() => !alive(spawns()[0]!), "the process that acted while idle to exit");
    expect(logged("acp close thread=t-pool reason=post-turn-activity frame=session/request_permission")).toBe(true);
    // nobody was asked: the late request never became a card
    expect(recorder.events.filter((event) => event.type === "request.opened")).toHaveLength(0);
    expect(recorder.events.at(-1)).toMatchObject({ type: "turn.completed", turnId });
    await turn({ text: "two", resumeCursor: SESSION });
    expect(spawns()).toHaveLength(2);
  });

  it("MURAGE_ACP_POOL=1: one spare while active, and back to zero after the activity window", async () => {
    expect(process.env.MURAGE_ACP_POOL).toBe("1");
    process.env.MURAGE_WARM_ACTIVITY_WINDOW_MS = windowMs(3_000);
    await create();
    await turn({ text: "one" });
    await turn({ text: "two", resumeCursor: SESSION });
    expect(spawns()).toHaveLength(1);
    const [pid] = spawns();
    await until(() => warmPool.idleCount() === 1, "the spare to park");
    expect(alive(pid!)).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, Number(windowMs(3_000)) + 150));
    await warmPool.tick();
    await until(() => !alive(pid!), "the spare to be released after the window");
    expect(warmPool.idleCount()).toBe(0);
 }, 45_000);

  it.each([["unset", undefined], ["0", "0"], ["true", "true"]] as const)("the default config (MURAGE_ACP_POOL %s) keeps no spare: each turn spawns and closes its own process", async (_name, value) => {
    if (value === undefined) delete process.env.MURAGE_ACP_POOL; else process.env.MURAGE_ACP_POOL = value;
    await create();
    await turn({ text: "one" });
    const [first] = spawns();
    await until(() => !alive(first!), "the per-turn process to close");
    expect(warmPool.idleCount()).toBe(0);
    await turn({ text: "two", resumeCursor: SESSION });
    expect(spawns()).toHaveLength(2);
    expect(await instance!.adapter.prewarm!("t-pool")).toBe(false);
    expect(warmPool.idleCount()).toBe(0);
  });

  it("per turn, an ACP turn still counts as user activity, and a background one does not", async () => {
    delete process.env.MURAGE_ACP_POOL;
    const seen: string[] = [];
    const noteUser = vi.spyOn(warmPool, "noteUserActivity").mockImplementation(() => { seen.push("user"); });
    try {
      await create();
      await turn({ text: "one" });
      expect(seen).toEqual(["user"]);
      await turn({ text: "routine", background: true });
      expect(seen).toEqual(["user"]);
    } finally { noteUser.mockRestore(); }
  });

  // MAIN-RULING warm-active-only through the real send path (OPUS 38cebb4cde High): an owner turn wakes its own bot and maps
  // its thread on the shared warm pool; a non-owner (channel audience) turn wakes no bot and marks its thread non-owner.
  it("W-DRV-A: an owner turn wakes its bot on the warm pool and maps its thread; a non-owner turn wakes none", async () => {
    delete process.env.MURAGE_ACP_POOL;
    const bot = `acp-drv-${randomUUID()}`;
    await create();
    expect((await turn({ threadId: "t-drv-owner", text: "one", warmIdentity: { botId: bot, audience: "owner" } })).done).toMatchObject({ ok: true });
    expect(warmPool.activityFor("t-drv-owner")).toEqual({ bot, active: true, nonOwner: false }); // W-DRV-A:owner
    expect((await turn({ threadId: "t-drv-guest", text: "one", warmIdentity: { botId: `${bot}-guest`, audience: "non-owner" } })).done).toMatchObject({ ok: true });
    expect(warmPool.activityFor("t-drv-guest")).toEqual({ bot: undefined, active: false, nonOwner: true }); // W-DRV-A:non-owner
  });

  it("a candidate is unavailable until its park check succeeded: an immediate follow-up never adopts a process the check found unfit", async () => {
    const childPidFile = join(scratch, "child.pid");
    process.env.FAKE_ACP_CHILD_PID_FILE = childPidFile;
    await create();
    const first = await instance!.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-pool", text: "go __fixture_child_after_turn__" });
    await recorder.until((event) => event.type === "turn.completed" && event.turnId === first.turnId);
    // sent at once: the settle check of the parked process has not answered yet
    const second = await instance!.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-pool", text: "two", resumeCursor: SESSION });
    const done = await recorder.until((event) => event.type === "turn.completed" && event.turnId === second.turnId);
    expect(done).toMatchObject({ ok: true });
    const [pid] = spawns();
    // the leftover child made the first process unfit: the follow-up ran on a fresh one
    expect(spawns()).toHaveLength(2);
    expect(calls("session/prompt").map((entry) => entry.pid)).toEqual([pid, spawns()[1]]);
    expect(logged("acp close thread=t-pool reason=post-turn-descendant")).toBe(true);
    await until(() => !alive(pid!), "the unfit process to exit");
    const leftover = Number(readFileSync(childPidFile, "utf8"));
    await until(() => !alive(leftover), "the leftover child to be killed with its tree");
  });

  it("a clean park check lets an immediate follow-up adopt the process (after the check, with handlers attached only then)", async () => {
    await create();
    const first = await instance!.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-pool", text: "one" });
    await recorder.until((event) => event.type === "turn.completed" && event.turnId === first.turnId);
    const second = await instance!.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-pool", text: "two", resumeCursor: SESSION });
    const done = await recorder.until((event) => event.type === "turn.completed" && event.turnId === second.turnId);
    expect(done).toMatchObject({ ok: true });
    expect(spawns()).toHaveLength(1);
    expect(calls("initialize")).toHaveLength(1);
  });

  it("measures what a reused turn saves over a fresh one", async () => {
    const timeTurns = async (driver: typeof PoolDriver) => {
      await create(driver);
      const times: number[] = [];
      for (let i = 0; i < 4; i++) {
        // a person's gap between messages: the parked process's settle check has answered
        // by then (an immediate follow-up waits for it, by design)
        if (i) await new Promise((resolve) => setTimeout(resolve, 250));
        const started = performance.now();
        await turn({ text: `turn ${i}`, ...(i ? { resumeCursor: SESSION } : {}), integrations: {} });
        times.push(performance.now() - started);
      }
      await instance!.dispose();
      instance = undefined;
      recorder.stop();
      return times.slice(1);
    };
    const median = (values: number[]) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)]!;
    // a startup cost for the fake engine, as a real one has: reuse must save it
    process.env.FAKE_ACP_INIT_DELAY_MS = "1000";
    const fresh = median(await timeTurns(UnpooledDriver));
    const pooled = median(await timeTurns(PoolDriver));
    // The fake engine takes 1 s to answer initialize, which a reused turn never
    // sends: reuse must come out at least 200 ms ahead. The margin left covers
    // the reused turn's process listings (~30-40 ms of `ps` each on an idle Mac,
    // several hundred on a loaded one) and noise.
    const line = `[acp-pool] fake CLI turn, median of 3: fresh ${fresh.toFixed(0)} ms, reused ${pooled.toFixed(0)} ms, saved ${(fresh - pooled).toFixed(0)} ms`;
    console.info(line);
    if (process.env.ACP_POOL_MEASURE_FILE) appendFileSync(process.env.ACP_POOL_MEASURE_FILE, `${line}\n`);
    expect(pooled).toBeLessThan(fresh - 200);
  });

  describe("intent prewarm", () => {
    /** One user turn, then the pool's own idle timer closes its process: the next warm starts cold. */
    const goCold = async () => {
      process.env.MURAGE_ACP_POOL_IDLE_MS = "150";
      process.env.MURAGE_WARM_ACTIVITY_WINDOW_MS = "250";
      await create();
      await turn({ text: "one" });
      const [pid] = spawns();
      await until(() => !alive(pid!), "the idle process to close");
      process.env.MURAGE_ACP_POOL_IDLE_MS = "60000";
    };

    it("the fence runs right before the spawn with the cursor the launch resumes; a refusal spawns nothing and tells nobody", async () => {
      await goCold();
      const count = spawns().length;
      const before = recorder.events.length;
      expect(await instance!.adapter.prewarm!("t-pool", { fence: () => { throw new PrewarmRefused("cursor-moved"); } })).toBe(false);
      expect(spawns()).toHaveLength(count);
      expect(recorder.events.length).toBe(before);
      const fence = vi.fn();
      expect(await instance!.adapter.prewarm!("t-pool", { fence })).toBe(true);
      expect(fence.mock.calls).toEqual([[SESSION]]);
    });

    it("starts a cold engine once with its session established, sends no prompt, and announces nothing", async () => {
      await goCold();
      const before = recorder.events.length;
      expect(await instance!.adapter.prewarm!("t-pool")).toBe(true);
      expect(spawns()).toHaveLength(2);
      expect(calls("session/prompt")).toHaveLength(1);
      expect(recorder.events.slice(before).map((e) => e.type)).toEqual([]);
      expect(warmPool.idleCount()).toBe(1);
      // an engine already parked for the thread: nothing more to start
      expect(await instance!.adapter.prewarm!("t-pool")).toBe(false);
      expect(spawns()).toHaveLength(2);
    });

    it("holdIdle (a deleted conversation is being removed from the engine's files) closes the parked process, warms nothing while held, and allows it again after", async () => {
      await goCold();
      expect(await instance!.adapter.prewarm!("t-pool")).toBe(true);
      const parked = spawns()[1]!;
      const hold = await instance!.adapter.holdIdle!();
      expect(hold.confirmed).toBe(true);
      await until(() => !alive(parked), "the parked process to close for the hold");
      expect(warmPool.idleCount()).toBe(0);
      expect(await instance!.adapter.prewarm!("t-pool")).toBe(false);
      expect(spawns()).toHaveLength(2);
      hold.release();
      expect(await instance!.adapter.prewarm!("t-pool")).toBe(true);
      expect(spawns()).toHaveLength(3);
    });

    it("holdIdle also waits for every teardown still outstanding, not only the threads still pooled: a close in flight keeps the hold unconfirmed", async () => {
      process.env.MURAGE_PROVIDER_CLOSE_MS = "300";
      await create();
      await turn({ text: "one" }); // parked in the pool
      let reportGone!: (value: boolean) => void;
      stopHook.hang = new Promise<boolean>((resolve) => { reportGone = resolve; }); // the process is asked to go but not yet reported gone
      const stopping = instance!.adapter.interruptTurn("t-pool").catch(() => "unconfirmed"); // leaves the pool at once; its close is in flight
      const hold = await instance!.adapter.holdIdle!();
      expect(hold.confirmed).toBe(false); // nothing is pooled any more, but a process of this engine may still be writing
      hold.release();
      reportGone(true); // it does go in the end, so the instance can be disposed
      stopHook.hang = null;
      await stopping;
      delete process.env.MURAGE_PROVIDER_CLOSE_MS;
    });

    it("a prewarm admitted just before the hold leaves no live process behind: the hold waits for it, closes it, and is confirmed", async () => {
      await goCold();
      const before = spawns().length;
      const warming = instance!.adapter.prewarm!("t-pool"); // admitted: nothing is held yet
      const hold = await instance!.adapter.holdIdle!();
      expect(await warming).toBe(false); // it did not park: the hold closed it
      expect(hold.confirmed).toBe(true);
      for (const pid of spawns().slice(before)) expect(alive(pid)).toBe(false); // confirmed means gone, not asked to close
      expect(warmPool.idleCount()).toBe(0);
      hold.release();
      expect(await instance!.adapter.prewarm!("t-pool")).toBe(true);
    });

    it("is released when no send follows within the window", async () => {
      await goCold();
      expect(await instance!.adapter.prewarm!("t-pool")).toBe(true);
      const pid = spawns()[1]!;
      await new Promise((resolve) => setTimeout(resolve, 400));
      await warmPool.tick();
      await until(() => !alive(pid), "the unclaimed prewarm to be released");
      expect(warmPool.idleCount()).toBe(0);
    });

    it("prewarm then send reuses the engine: no second spawn, the turn is prompted on the held session", async () => {
      await goCold();
      process.env.MURAGE_WARM_ACTIVITY_WINDOW_MS = "60000"; // the send comes inside the prewarm's time, however slow the machine
      expect(await instance!.adapter.prewarm!("t-pool")).toBe(true);
      const { done } = await turn({ text: "two", resumeCursor: SESSION });
      expect(done).toMatchObject({ ok: true });
      expect(spawns()).toHaveLength(2);
      expect(calls("session/prompt")).toHaveLength(2);
    });

    it("prewarm then a changed contract (another model) recycles the process", async () => {
      await goCold();
      expect(await instance!.adapter.prewarm!("t-pool")).toBe(true);
      const held = spawns()[1]!;
      const { done } = await turn({ text: "two", resumeCursor: SESSION, model: "m-two" });
      expect(done).toMatchObject({ ok: true });
      expect(spawns()).toHaveLength(3);
      await until(() => !alive(held), "the stale prewarmed process to close");
    });

    it("a send that outwaits a slow prewarm takes over: the prewarm is cancelled and its slot freed, never 'already running'", async () => {
      // Warm a mount-free turn; hold initialization so the next send must take the pending warm over.
      process.env.MURAGE_ACP_POOL_IDLE_MS = "150";
      process.env.MURAGE_WARM_ACTIVITY_WINDOW_MS = "250";
      await create();
      await turn({ text: "one" });
      await until(() => !alive(spawns()[0]!), "the idle process to close");
      process.env.MURAGE_ACP_POOL_IDLE_MS = "60000";
      process.env.MURAGE_PREWARM_WAIT_MS = "100";
      delete process.env.FAKE_ACP_MCP_READY; // the warm's MCP servers never report ready: it stays starting
      process.env.MURAGE_ACP_MCP_READY_MS = "60000";
      process.env.FAKE_ACP_INIT_DELAY_MS = "1000";
      const warming = instance!.adapter.prewarm!("t-pool");
      await until(() => spawns().length === 2, "the prewarm's process to start");
      await new Promise((resolve) => setTimeout(resolve, 200)); // past the send's wait
      process.env.FAKE_ACP_MCP_READY = "1"; // the real send's own engine reports ready
      const { done } = await turn({ text: "two", resumeCursor: SESSION, integrations: agents() });
      expect(done).toMatchObject({ ok: true });
      await warming;
    });

    it("with no remembered args it is a no-op, and a routine turn leaves nothing to warm or keep", async () => {
      await create();
      expect(await instance!.adapter.prewarm!("t-unknown")).toBe(false);
      await turn({ threadId: "t-routine", text: "routine", background: true });
      expect(warmPool.idleCount()).toBe(0);
      expect(await instance!.adapter.prewarm!("t-routine")).toBe(false);
      expect(spawns()).toHaveLength(1);
    });
  });

  describe("with MURAGE_ACP_CROSS_THREAD_SPARE=1 the spare serves any thread's own session, and a running engine is never an idle spare", () => {
    // a moved process admits only frames naming its pinned session; the fixture names them all
    beforeEach(() => { process.env.MURAGE_ACP_CROSS_THREAD_SPARE = "1"; process.env.FAKE_ACP_NAMED_UPDATES = "1"; });

    it("a thread with no session of its own never takes another thread's process: session/new always gets a fresh one", async () => {
      await create();
      await turn({ threadId: "t-a", text: "one" });
      expect(spawns()).toHaveLength(1);
      const { done } = await turn({ threadId: "t-b", text: "two" });
      expect(done).toMatchObject({ ok: true });
      expect(spawns()).toHaveLength(2);
      expect(calls("session/new").map((entry) => entry.pid)).toEqual(spawns());
    });

    it.each([
      ["a frame naming no session", "sessionless"],
      ["a late helper of the earlier owner", "helper"],
    ] as const)("after a transfer, %s is refused under the new owner", async (_name, shape) => {
      process.env.FAKE_ACP_UNIQUE_SESSIONS = "1";
      process.env.FAKE_ACP_LATE_FRAMES_MS = "1";
      const speak = process.env.FAKE_ACP_LATE_FRAMES_FILE = join(scratch, "speak");
      process.env.FAKE_ACP_LATE_SHAPE = shape;
      const lateLog = join(scratch, "late.log");
      process.env.FAKE_ACP_LATE_REPLY_LOG = lateLog;
      const gate = join(scratch, "gate");
      process.env.FAKE_ACP_MODE = "echo-gated";
      process.env.FAKE_ACP_GATE_FILE = gate;
      appendFileSync(gate, "open");
      await create();
      await turn({ threadId: "t-a", text: "one" });
      rmSync(gate);
      const { turnId } = await instance!.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-b", text: "two", resumeCursor: "t-b-own-session" });
      await until(() => calls("session/prompt").length === 2, "t-b's prompt on the moved process");
      expect(spawns()).toHaveLength(1);
      appendFileSync(speak, "now");
      await until(() => existsSync(lateLog) && readFileSync(lateLog, "utf8").endsWith("\n"), "the late request to be answered");
      const reply = JSON.parse(readFileSync(lateLog, "utf8").trim()) as { result?: unknown; error?: { message?: string } };
      expect(reply.result).toBeUndefined();
      expect(reply.error?.message).toMatch(/not active/);
      appendFileSync(gate, "open");
      const done = await recorder.until((event) => event.type === "turn.completed" && event.turnId === turnId);
      expect(done).toMatchObject({ ok: true });
      const mine = recorder.events.filter((event) => event.threadId === "t-b");
      expect(JSON.stringify(mine)).not.toContain("LATE FRAME");
      expect(mine.some((event) => event.type === "request.opened")).toBe(false);
    });

    it("loads the target thread's own session with that thread's current MCP config", async () => {
      await create();
      await turn({ threadId: "t-a", text: "one", integrations: agents() });
      const second = agents();
      const { done } = await turn({ threadId: "t-b", text: "two", resumeCursor: SESSION, integrations: second });
      expect(done).toMatchObject({ ok: true });
      // MAIN RULING INT-CONFLICT-DEFAULT eb01447e7d: mounted generations cannot adopt a spare.
      expect(spawns()).toHaveLength(2);
      expect(calls("session/load")).toEqual([
        expect.objectContaining({ pid: spawns()[1] }),
      ]);
    });

    it("an incompatible spare (another model on the command line) is closed and a fresh process spawned", async () => {
      await create();
      await turn({ threadId: "t-a", text: "one", model: "m-one" });
      const [first] = spawns();
      const { done } = await turn({ threadId: "t-b", text: "two", model: "m-two", resumeCursor: SESSION });
      expect(done).toMatchObject({ ok: true });
      expect(spawns()).toHaveLength(2);
      await until(() => !alive(first!), "the incompatible spare to close");
    });

    it("the earlier owner's frames never reach the thread that took its process: output dropped, its request refused", async () => {
      process.env.FAKE_ACP_UNIQUE_SESSIONS = "1";
      process.env.FAKE_ACP_LATE_FRAMES_MS = "1";
      const speak = process.env.FAKE_ACP_LATE_FRAMES_FILE = join(scratch, "speak");
      const lateLog = join(scratch, "late.log");
      process.env.FAKE_ACP_LATE_REPLY_LOG = lateLog;
      const gate = join(scratch, "gate");
      process.env.FAKE_ACP_MODE = "echo-gated";
      process.env.FAKE_ACP_GATE_FILE = gate;
      appendFileSync(gate, "open");
      await create();
      await turn({ threadId: "t-a", text: "one" });
      rmSync(gate); // t-b's prompt stays open while t-a's session speaks late
      const { turnId } = await instance!.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-b", text: "two", resumeCursor: "t-b-own-session" });
      await until(() => calls("session/prompt").length === 2, "t-b's prompt on the moved process");
      expect(spawns()).toHaveLength(1);
      appendFileSync(speak, "now");
      await until(() => existsSync(lateLog) && readFileSync(lateLog, "utf8").endsWith("\n"), "the earlier session's late request to be answered");
      const reply = JSON.parse(readFileSync(lateLog, "utf8").trim()) as { result?: unknown; error?: { message?: string } };
      expect(reply.result).toBeUndefined();
      expect(reply.error?.message).toMatch(/not active/);
      appendFileSync(gate, "open");
      const done = await recorder.until((event) => event.type === "turn.completed" && event.turnId === turnId);
      expect(done).toMatchObject({ ok: true });
      const mine = recorder.events.filter((event) => event.threadId === "t-b");
      expect(JSON.stringify(mine)).not.toContain("LATE FRAME");
      expect(mine.some((event) => event.type === "request.opened")).toBe(false);
    });

    it.each([
      ["a late update and request naming the earlier owner's session", undefined],
      ["a late update and request naming no session", "sessionless"],
    ] as const)("while parked, %s retires the process (before the ownership filter)", async (_name, shape) => {
      process.env.FAKE_ACP_UNIQUE_SESSIONS = "1";
      process.env.FAKE_ACP_LATE_FRAMES_MS = "1";
      const speak = process.env.FAKE_ACP_LATE_FRAMES_FILE = join(scratch, "speak");
      if (shape) process.env.FAKE_ACP_LATE_SHAPE = shape;
      const lateLog = join(scratch, "late.log");
      process.env.FAKE_ACP_LATE_REPLY_LOG = lateLog;
      await create();
      await turn({ threadId: "t-a", text: "one" });
      const { done } = await turn({ threadId: "t-b", text: "two", resumeCursor: "t-b-own-session" });
      expect(done).toMatchObject({ ok: true });
      expect(spawns()).toHaveLength(1);
      const [pid] = spawns();
      // t-b's turn is over and the moved process is parked; t-a's session now speaks
      await until(() => warmPool.idleCount() === 1, "the moved process to park under t-b");
      appendFileSync(speak, "now");
      await until(() => !alive(pid!), "the parked process, which saw foreign activity, to be retired", 6_000);
      expect(logged("acp close thread=t-b reason=post-turn-activity frame=")).toBe(true);
      expect(warmPool.idleCount()).toBe(0);
      expect(recorder.events.some((event) => event.type === "request.opened")).toBe(false);
    });

    it("a process serving another thread leaves both pools when it exits, under the thread it serves now", async () => {
      await create();
      await turn({ threadId: "t-a", text: "one" });
      await turn({ threadId: "t-b", text: "two", resumeCursor: SESSION });
      expect(spawns()).toHaveLength(1);
      await until(() => warmPool.idleCount() === 1, "the moved process to park under t-b");
      const [pid] = spawns();
      process.kill(pid!, "SIGKILL");
      await until(() => !alive(pid!), "the moved process to exit");
      await until(() => warmPool.idleCount() === 0, "the shared warm pool to drop it");
      // nothing dead is left parked under t-b: its next warm starts a live engine
      expect(await instance!.adapter.prewarm!("t-b")).toBe(true);
      expect(spawns()).toHaveLength(2);
    });

    it("an engine adopted by a running turn is not evicted by pool pressure", async () => {
      const gate = join(scratch, "gate");
      process.env.FAKE_ACP_MODE = "echo-gated";
      process.env.FAKE_ACP_GATE_FILE = gate;
      appendFileSync(gate, "open");
      await create();
      await turn({ text: "one" });
      const [pid] = spawns();
      rmSync(gate); // the next turn holds open
      const { turnId } = await instance!.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-pool", text: "two", resumeCursor: SESSION });
      await until(() => calls("session/prompt").length === 2, "the second prompt to be in flight");
      process.env.MURAGE_WARM_POOL_BUDGET_MB = "1";
      await warmPool.tick();
      await warmPool.beforeSpawn();
      expect(alive(pid!)).toBe(true);
      expect(spawns()).toHaveLength(1);
      appendFileSync(gate, "open");
      const done = await recorder.until((event) => event.type === "turn.completed" && event.turnId === turnId);
      expect(done).toMatchObject({ ok: true });
    });
  });

});

describe("the opt-in pool on Windows", () => {
  it("MURAGE_ACP_POOL=1 on win32 stays per turn; other platforms honour it, and the default is off everywhere", () => {
    expect(acpPoolingEnabled({ MURAGE_ACP_POOL: "1" }, "win32")).toBe(false);
    expect(acpPoolingEnabled({ MURAGE_ACP_POOL: "1" }, "darwin")).toBe(true);
    expect(acpPoolingEnabled({ MURAGE_ACP_POOL: "1" }, "linux")).toBe(true);
    for (const platform of ["win32", "darwin", "linux"] as const) expect(acpPoolingEnabled({}, platform)).toBe(false);
  });
});

// Adapter turns in this suite use an isolated durable store.
useOutsideStoreFixture();
